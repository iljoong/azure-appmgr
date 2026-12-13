import { readFile } from 'node:fs/promises'
import { developerPage } from './developer-page.mjs'
import { deploymentRoute, handleDeployment } from './deployment-api.mjs'
import { fail, handleError, ifMatch, json, methodNotAllowed, pageCsp, readJson, send } from './http.mjs'
import { developerPolicy } from './management-policy.mjs'
import { memberForUser } from './registry/members.mjs'
import { canDevelop, isAdmin, isDeveloper, isMember, serializeApp, serializeStoredApp } from './registry/registry.mjs'

const apiPattern = /^\/gw\/api\/dev\/(apps|apis)(?:\/([^/]+)(?:\/(dev-sessions|app\.config\.json))?)?$/
const forced = { stage: 'dev', enabled: true, access: 'members' }
const adminScript = new URL('../public/admin.js', import.meta.url)
const operations = {
  apps: { GET: 'list-apps', POST: 'create-dev-app' },
  app: { GET: 'get-app', PUT: 'put-dev-app', PATCH: 'patch-dev-app', DELETE: 'delete-dev-app' },
  apis: { GET: 'list-apis' },
  'app.config.json': { GET: 'get-config' },
  'dev-sessions': { GET: 'list-dev-sessions', DELETE: 'revoke-dev-sessions' },
}

export function developerRoute(method, pathname) {
  if (pathname === '/gw/dev' || pathname === '/gw/dev.js') {
    return { id: ['GET', 'HEAD'].includes(method) ? (pathname === '/gw/dev' ? 'page' : 'script') : 'method-not-allowed', allow: 'GET, HEAD' }
  }
  if (!pathname.startsWith('/gw/api/dev/')) return undefined
  const deployment = deploymentRoute(method, pathname)
  if (deployment) return deployment
  const match = apiPattern.exec(pathname)
  if (!match || (match[1] === 'apis' && match[2])) return { id: 'not-found' }
  let name
  try { if (match[2]) name = decodeURIComponent(match[2]) } catch { return { id: 'not-found' } }
  const methods = operations[match[3] ?? (name ? 'app' : match[1])]
  return { id: methods[method] ?? 'method-not-allowed', name, allow: Object.keys(methods).join(', ') }
}

const changeFields = new Set(['displayName', 'description', 'icon', 'iconColor', 'members', 'apis', 'staticUpstream'])
function validateChanges(body, creating) {
  const keys = Object.keys(body)
  const invalid = keys.find(key => !(changeFields.has(key) || (creating && key === 'app')))
  if (!keys.length || invalid !== undefined) throw Object.assign(new Error('Invalid fields'), { code: 'INVALID_APP' })
  for (const field of ['displayName', 'description', 'icon', 'iconColor']) {
    if (Object.hasOwn(body, field) && typeof body[field] !== 'string') throw Object.assign(new Error('Invalid field'), { code: 'INVALID_APP', field })
  }
}

// Check newly attached APIs only; legacy associations may be retained or removed.
async function checkApiAdditions(registry, apis, current, { attachManaged }, requireKnown) {
  if (!Array.isArray(apis)) return
  const added = apis.filter(api => typeof api === 'string' && !current.includes(api))
  if (!added.length || (attachManaged && !requireKnown)) return
  const catalog = new Map((await registry.listApis()).map(api => [api.name, api]))
  if (added.some(name => !catalog.has(name))) throw Object.assign(new Error('Unknown API'), { code: 'INVALID_APP', field: 'apis' })
  if (!attachManaged && added.some(name => {
    const api = catalog.get(name)
    return api.auth === 'managed-identity' && !api.allowDevAttach
  })) {
    throw Object.assign(new Error('Admin required'), { code: 'API_REQUIRES_ADMIN' })
  }
}

export async function handleDeveloper(req, res, route, { caller, registry, devSessions, config, formAction, log, setTarget, deployments }) {
  const { id, name, allow } = route
  const policy = developerPolicy(caller)
  const { actor, user, delegated } = policy
  const reads = delegated ? registry.authoritative : registry
  const self = memberForUser(user)
  if (!delegated && !isDeveloper(user)) return fail(res, 403, 'DEVELOPER_REQUIRED')
  if (route.deployment) return handleDeployment(req, res, route, { user, registry, deployments })
  const audit = target => {
    if (!delegated) log(JSON.stringify({ audit: 'registry', actor, action: id, target }))
  }
  if (id === 'page' || id === 'script') {
    const page = id === 'page'
    const body = page ? developerPage(user) : await readFile(adminScript)
    const headers = page
      ? { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': pageCsp(formAction), 'Referrer-Policy': 'no-referrer' }
      : { 'Content-Type': 'text/javascript; charset=utf-8' }
    return send(res, 200, req.method === 'HEAD' ? undefined : body, headers)
  }
  if (id === 'not-found') return fail(res, 404, 'NOT_FOUND')

  try {
    if (id === 'list-apis') return json(res, 200, (await registry.listApis()).map(api => ({ name: api.name })))
    if (id === 'list-apps') return json(res, 200, (await reads.listApps()).filter(policy.canManage).map(serializeApp))
    if (id === 'create-dev-app') {
      const body = await readJson(req)
      if (delegated) {
        validateChanges(body, true)
        setTarget(body.app)
      }
      await checkApiAdditions(registry.authoritative, body.apis, [], policy, delegated)
      if (!self) return fail(res, 400, 'MEMBER_REQUIRED')
      const members = await registry.reconcileMembers(body.members, [], user)
      if (!isMember({ members }, user)) members.push(self)
      const record = await registry.createApp({ ...body, ...forced, members }, actor)
      audit(record.app)
      return json(res, 201, serializeApp(record), { ETag: record.etag })
    }

    const existing = name && await reads.getApp(name)
    if (name && (!existing || !policy.canManage(existing))) return fail(res, 404, 'NOT_FOUND')
    if (id === 'method-not-allowed') return methodNotAllowed(res, allow)
    if (id === 'get-config') {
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
    if (id === 'list-dev-sessions') return json(res, 200, ((await devSessions?.list(name)) ?? []).map(({ username, createdAt, expiresAt }) => ({ username, createdAt, expiresAt })))
    if (id === 'revoke-dev-sessions') {
      await devSessions?.revokeApp(name)
      audit(name)
      return send(res, 204)
    }
    if (id === 'get-app') return json(res, 200, serializeApp(existing), { ETag: existing.etag })

    if (id === 'patch-dev-app') {
      const etag = ifMatch(req)
      if (!etag) return fail(res, 428, 'PRECONDITION_REQUIRED')
      if (etag !== existing.etag) return fail(res, 412, 'RECORD_MODIFIED')
      const body = await readJson(req)
      validateChanges(body, false)
      const members = await registry.reconcileMembers(body.members, existing.members, user)
      if (!policy.canManage({ ...existing, members })) return fail(res, 400, 'MEMBER_REQUIRED')
      // The app ETag protects membership and stage, not a separate catalog row changed after this read.
      await checkApiAdditions(registry.authoritative, body.apis, existing.apis, policy, true)
      const record = await registry.updateApp({ ...serializeStoredApp(existing), ...body, members }, actor, existing.etag)
      audit(name)
      if (Object.hasOwn(body, 'members')) await devSessions?.revokeWhere(name, u => !canDevelop(record, u))
      return json(res, 200, serializeApp(record), { ETag: record.etag })
    }
    if (id === 'put-dev-app') {
      const body = await readJson(req)
      if (body.app !== undefined && body.app !== name) return fail(res, 400, 'NAME_MISMATCH', { field: 'app' })
      const etag = ifMatch(req)
      if (!etag) return fail(res, 428, 'PRECONDITION_REQUIRED')
      if (etag !== existing.etag) return fail(res, 412, 'RECORD_MODIFIED')
      const members = await registry.reconcileMembers(body.members, existing.members, user)
      if (!isAdmin(user) && !isMember({ members }, user)) return fail(res, 400, 'MEMBER_REQUIRED')
      await checkApiAdditions(registry.authoritative, body.apis, existing.apis, policy, false)
      const { icon = existing.icon, iconColor = existing.iconColor } = body
      const record = await registry.updateApp({ ...body, ...forced, app: name, members, icon, iconColor }, actor, etag)
      audit(name)
      await devSessions?.revokeWhere(name, u => !canDevelop(record, u))
      return json(res, 200, serializeApp(record), { ETag: record.etag })
    }
    if (id === 'delete-dev-app') {
      const etag = ifMatch(req)
      if (!etag) return fail(res, 428, 'PRECONDITION_REQUIRED')
      await registry.deleteApp(name, etag)
      audit(name)
      await devSessions?.revokeApp(name)
      return send(res, 204)
    }
    return fail(res, 404, 'NOT_FOUND')
  } catch (error) {
    if (error?.code === 'API_REQUIRES_ADMIN') return fail(res, 403, error.code, { field: 'apis' })
    return handleError(res, error)
  }
}
