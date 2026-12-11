import { readFile } from 'node:fs/promises'
import { adminPage } from './admin-page.mjs'
import { fail, handleError, ifMatch, json, methodNotAllowed, pageCsp, readJson, send } from './http.mjs'
import { memberForUser, reconcileMembers } from './registry/members.mjs'
import { canDevelop, isAdmin, serializeApi, serializeApp, serializeStoredApp } from './registry/registry.mjs'

const adminScript = new URL('../public/admin.js', import.meta.url)
const apiPattern = /^\/gw\/api\/(apps|apis)(?:\/([^/]+))?(\/dev-sessions|\/promote)?$/

export async function handleAdmin(req, res, pathname, { caller, registry, devSessions, formAction, log }) {
  if (!isAdmin(caller.session.user)) return fail(res, 403, 'ADMIN_REQUIRED')
  const actor = caller.session.user.username
  const audit = (action, target) => log(JSON.stringify({ audit: 'registry', actor, action, target }))
  const membersFor = (input, existing) => {
    const self = memberForUser(caller.session.user)
    const known = self?.upn ? [...(registry.knownMembers ?? []), self] : registry.knownMembers
    return reconcileMembers(input, existing, known)
  }

  if (pathname === '/gw/admin' || pathname === '/gw/admin.js') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD')
    const page = pathname === '/gw/admin'
    const body = page ? adminPage(caller.session.user) : await readFile(adminScript)
    const headers = page
      ? { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': pageCsp(formAction), 'Referrer-Policy': 'no-referrer' }
      : { 'Content-Type': 'text/javascript; charset=utf-8' }
    return send(res, 200, req.method === 'HEAD' ? undefined : body, headers)
  }

  const match = apiPattern.exec(pathname)
  if (!match) return fail(res, 404, 'NOT_FOUND')
  const isApps = match[1] === 'apps'
  let name
  try {
    name = match[2] === undefined ? undefined : decodeURIComponent(match[2])
  } catch {
    return fail(res, 404, 'NOT_FOUND')
  }
  const serialize = isApps ? serializeApp : serializeApi

  try {
    if (match[3] === '/dev-sessions') {
      if (!isApps) return fail(res, 404, 'NOT_FOUND')
      if (req.method === 'GET') return json(res, 200, ((await devSessions?.list(name)) ?? []).map(({ username, createdAt, expiresAt }) => ({ username, createdAt, expiresAt })))
      if (req.method !== 'DELETE') return methodNotAllowed(res, 'GET, DELETE')
      await devSessions?.revokeApp(name)
      audit('revoke-dev-sessions', name)
      return send(res, 204)
    }

    if (match[3] === '/promote') {
      if (!isApps) return fail(res, 404, 'NOT_FOUND')
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
      const body = await readJson(req)
      const existing = await registry.getApp(name)
      if (!existing) return fail(res, 404, 'NOT_FOUND')
      if (existing.stage === 'live') return fail(res, 409, 'ALREADY_LIVE')
      const etag = ifMatch(req)
      if (!etag) return fail(res, 428, 'PRECONDITION_REQUIRED')
      if (etag !== existing.etag) return fail(res, 412, 'RECORD_MODIFIED')
      if (body.access === undefined) return fail(res, 400, 'INVALID_APP', { field: 'access' })
      const base = serializeStoredApp(existing)
      delete base.etag
      const members = membersFor(body.members, existing.members)
      const record = await registry.updateApp({ ...base, stage: 'live', access: body.access, members, enabled: body.enabled ?? true }, actor, etag)
      audit('promote-app', name)
      await devSessions?.revokeWhere(name, user => !canDevelop(record, user))
      return json(res, 200, serializeApp(record), { ETag: record.etag })
    }

    if (name === undefined) {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      return json(res, 200, (await (isApps ? registry.listApps() : registry.listApis())).map(serialize))
    }

    if (req.method === 'GET') {
      const record = await (isApps ? registry.getApp(name) : registry.getApi(name))
      return record ? json(res, 200, serialize(record), { ETag: record.etag }) : fail(res, 404, 'NOT_FOUND')
    }

    if (req.method === 'PUT') {
      const body = await readJson(req)
      const key = isApps ? 'app' : 'name'
      if (body[key] !== undefined && body[key] !== name) return fail(res, 400, 'NAME_MISMATCH', { field: key })
      const input = { ...body, [key]: name }
      const existing = await (isApps ? registry.getApp(name) : registry.getApi(name))
      const etag = ifMatch(req)
      if (!existing && etag) return fail(res, 412, 'RECORD_MODIFIED')
      if (existing && !etag) return fail(res, 428, 'PRECONDITION_REQUIRED')
      if (!isApps) {
        const record = await (existing ? registry.updateApi(input, etag) : registry.createApi(input))
        audit('put-api', name)
        return json(res, 200, serializeApi(record), { ETag: record.etag })
      }
      if (existing && etag !== existing.etag) return fail(res, 412, 'RECORD_MODIFIED')
      input.members = membersFor(body.members, existing?.members)
      const { icon = existing?.icon, iconColor = existing?.iconColor } = input
      input.icon = icon
      input.iconColor = iconColor
      input.stage = existing?.stage ?? 'live'
      const record = await (existing ? registry.updateApp(input, actor, etag) : registry.createApp(input, actor))
      audit('put-app', name)
      await devSessions?.revokeWhere(name, user => !canDevelop(record, user))
      return json(res, 200, serializeApp(record), { ETag: record.etag })
    }

    if (req.method === 'DELETE') {
      const etag = ifMatch(req)
      if (!etag) return fail(res, 428, 'PRECONDITION_REQUIRED')
      if (isApps) {
        await registry.deleteApp(name, etag)
        audit('delete-app', name)
        await devSessions?.revokeApp(name)
      } else {
        await registry.deleteApi(name, etag)
        audit('delete-api', name)
      }
      return send(res, 204)
    }
    return methodNotAllowed(res, 'GET, PUT, DELETE')
  } catch (error) {
    return handleError(res, error)
  }
}
