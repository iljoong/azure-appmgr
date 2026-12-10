import { readFile } from 'node:fs/promises'
import { developerPage } from './developer-page.mjs'
import { fail, handleError, ifMatch, json, methodNotAllowed, pageCsp, readJson, send } from './http.mjs'
import { canDevelop, canManageDevApp, isAdmin, isDeveloper, isMember, serializeApp } from './registry/registry.mjs'

const apiPattern = /^\/gw\/api\/dev\/(apps|apis)(?:\/([^/]+)(?:\/(dev-sessions|app\.config\.json))?)?$/
const forced = { stage: 'dev', enabled: true, access: 'members' }
const adminScript = new URL('../public/admin.js', import.meta.url)

// 관리 ID API는 게이트웨이 신원의 권한을 공유하므로 관리자만 앱에 새로 연결할 수 있다.
async function addsAdminOnlyApi(registry, user, apis, current = []) {
  if (isAdmin(user) || !Array.isArray(apis)) return false
  const added = apis.filter(api => typeof api === 'string' && !current.includes(api))
  if (added.length === 0) return false
  const adminOnly = new Set((await registry.listApis()).filter(api => api.auth === 'managed-identity').map(api => api.name))
  return added.some(api => adminOnly.has(api))
}

export async function handleDeveloper(req, res, pathname, { caller, registry, devSessions, config, formAction, log }) {
  const user = caller.session.user
  if (!isDeveloper(user)) return fail(res, 403, 'DEVELOPER_REQUIRED')
  const actor = user.username
  const audit = (action, target) => log(JSON.stringify({ audit: 'registry', actor, action, target }))

  if (pathname === '/gw/dev' || pathname === '/gw/dev.js') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD')
    const page = pathname === '/gw/dev'
    const body = page ? developerPage(user) : await readFile(adminScript)
    const headers = page
      ? { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': pageCsp(formAction), 'Referrer-Policy': 'no-referrer' }
      : { 'Content-Type': 'text/javascript; charset=utf-8' }
    return send(res, 200, req.method === 'HEAD' ? undefined : body, headers)
  }

  const match = apiPattern.exec(pathname)
  if (!match) return fail(res, 404, 'NOT_FOUND')
  let name
  try {
    name = match[2] === undefined ? undefined : decodeURIComponent(match[2])
  } catch {
    return fail(res, 404, 'NOT_FOUND')
  }

  try {
    if (match[1] === 'apis') {
      if (name !== undefined || match[3]) return fail(res, 404, 'NOT_FOUND')
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      return json(res, 200, (await registry.listApis()).map(api => ({ name: api.name })))
    }

    if (name === undefined) {
      if (req.method === 'GET') return json(res, 200, (await registry.listApps()).filter(app => canManageDevApp(app, user)).map(serializeApp))
      if (req.method !== 'POST') return methodNotAllowed(res, 'GET, POST')
      const body = await readJson(req)
      if (await addsAdminOnlyApi(registry, user, body.apis, [])) return fail(res, 403, 'API_REQUIRES_ADMIN', { field: 'apis' })
      const self = user.username ?? user.oid
      const members = body.members === undefined ? [] : body.members
      if (Array.isArray(members) && members.some(m => typeof m !== 'string')) return fail(res, 400, 'INVALID_APP', { field: 'members' })
      const withSelf = Array.isArray(members) && self && !isMember({ members }, user) ? [...members, self] : members
      const record = await registry.createApp({ ...body, ...forced, members: withSelf }, actor)
      audit('create-dev-app', record.app)
      return json(res, 201, serializeApp(record), { ETag: record.etag })
    }

    const existing = await registry.getApp(name)
    if (!existing || !canManageDevApp(existing, user)) return fail(res, 404, 'NOT_FOUND')

    if (match[3] === 'app.config.json') {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      const { app, displayName, description, apis, staticUpstream } = existing
      const file = {
        app, displayName, description, port: 5175, apis, gatewayUrl: config.publicOrigin.origin,
        deploy: { ...config.appDeploy, fqdn: staticUpstream?.protocol === 'https:' ? staticUpstream.hostname : '' },
      }
      return send(res, 200, `${JSON.stringify(file, null, 2)}\n`, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="app.config.json"',
      })
    }

    if (match[3] === 'dev-sessions') {
      if (req.method === 'GET') return json(res, 200, ((await devSessions?.list(name)) ?? []).map(({ username, createdAt, expiresAt }) => ({ username, createdAt, expiresAt })))
      if (req.method !== 'DELETE') return methodNotAllowed(res, 'GET, DELETE')
      await devSessions?.revokeApp(name)
      audit('revoke-dev-sessions', name)
      return send(res, 204)
    }

    if (req.method === 'GET') return json(res, 200, serializeApp(existing), { ETag: existing.etag })

    if (req.method === 'PUT') {
      const body = await readJson(req)
      if (body.app !== undefined && body.app !== name) return fail(res, 400, 'NAME_MISMATCH', { field: 'app' })
      const etag = ifMatch(req)
      if (!etag) return fail(res, 428, 'PRECONDITION_REQUIRED')
      const members = body.members ?? existing.members
      if (Array.isArray(members) && members.some(m => typeof m !== 'string')) return fail(res, 400, 'INVALID_APP', { field: 'members' })
      if (Array.isArray(members) && !isAdmin(user) && !isMember({ members }, user)) return fail(res, 400, 'MEMBER_REQUIRED')
      if (await addsAdminOnlyApi(registry, user, body.apis, existing.apis)) return fail(res, 403, 'API_REQUIRES_ADMIN', { field: 'apis' })
      const { icon = existing.icon, iconColor = existing.iconColor } = body
      const record = await registry.updateApp({ ...body, ...forced, app: name, members, icon, iconColor }, actor, etag)
      audit('put-dev-app', name)
      await devSessions?.revokeWhere(name, u => !canDevelop(record, u))
      return json(res, 200, serializeApp(record), { ETag: record.etag })
    }

    if (req.method === 'DELETE') {
      const etag = ifMatch(req)
      if (!etag) return fail(res, 428, 'PRECONDITION_REQUIRED')
      await registry.deleteApp(name, etag)
      audit('delete-dev-app', name)
      await devSessions?.revokeApp(name)
      return send(res, 204)
    }
    return methodNotAllowed(res, 'GET, PUT, DELETE')
  } catch (error) {
    return handleError(res, error)
  }
}
