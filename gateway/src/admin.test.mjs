import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { loadConfig } from './config.mjs'
import { createRegistry } from './registry/registry.mjs'
import { createGatewayServer } from './server.mjs'
import { cookieName, createSessionStore } from './sessions.mjs'
import { createMemoryStore } from './test-store.mjs'

const secret = 'client-secret-value'
const origin = 'http://localhost:8080'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

async function setup(t, { devSessions, seed = {}, knownMembers = [] } = {}) {
  const upstream = createServer((req, res) => {
    req.resume()
    res.end('upstream ok')
  })
  const upstreamUrl = await listen(upstream)
  const store = createMemoryStore({ apps: seed.apps ?? [], apis: seed.apis ?? [] })
  const registry = createRegistry({ store, knownMembers })
  const config = loadConfig({
    GATEWAY_PUBLIC_ORIGIN: origin,
    ENTRA_TENANT_ID: 't1',
    ENTRA_CLIENT_ID: 'c1',
    ENTRA_CLIENT_AUTH_MODE: 'secret', ENTRA_CLIENT_SECRET: secret,
    REGISTRY_STORE: 'file',
    REGISTRY_FILE: 'registry.json',
  })
  const sessions = createSessionStore({})
  const logs = []
  const server = createGatewayServer({
    config,
    auth: { logoutUrl: () => 'https://login.microsoftonline.com/t1/oauth2/v2.0/logout' },
    sessions,
    devSessions,
    registry,
    releaseId: 'r1',
    log: message => logs.push(message),
  })
  const base = await listen(server)
  t.after(() => {
    server.closeAllConnections()
    upstream.closeAllConnections()
    server.close()
    upstream.close()
  })
  const cookieFor = roles => {
    const session = sessions.create({ client: {}, account: {}, user: { name: 'Ann', username: 'ann@example.io', oid: 'oid-1', roles } })
    return `${cookieName(config.secureCookies)}=${session.id}`
  }
  const admin = cookieFor(['Gateway.Admin'])
  const call = (path, { cookie = admin, method = 'GET', body, headers = {} } = {}) => fetch(base + path, {
    method,
    redirect: 'manual',
    headers: { cookie, ...(method === 'GET' ? {} : { origin }), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const etagFor = async path => (await call(path)).headers.get('etag')
  return { call, cookieFor, admin, logs, upstreamUrl, base, etagFor, store }
}

test('non admin gets 403 and dev header gets 403', async t => {
  const { call, cookieFor, base } = await setup(t)
  const plain = await call('/gw/api/apps', { cookie: cookieFor([]) })
  assert.equal(plain.status, 403)
  assert.equal((await plain.json()).code, 'ADMIN_REQUIRED')
  const dev = await call('/gw/api/apps', { headers: { 'x-gateway-dev-session': 'abc' } })
  assert.equal(dev.status, 403)
  assert.equal((await dev.json()).code, 'DEV_SESSION_NOT_ALLOWED')
  const anonymous = await fetch(`${base}/gw/api/apps`, { headers: { accept: 'application/json' } })
  assert.equal(anonymous.status, 401)
})

test('put then get app round trips', async t => {
  const { call, upstreamUrl, admin, etagFor } = await setup(t)
  const put = await call('/gw/api/apps/todos', { method: 'PUT', body: { app: 'todos', displayName: 'Todos', description: 'Manage team tasks', staticUpstream: upstreamUrl } })
  assert.equal(put.status, 200)
  const got = await (await call('/gw/api/apps/todos')).json()
  assert.equal(got.description, 'Manage team tasks')
  assert.equal(typeof got.staticUpstream, 'string')
  assert.equal(got.updatedBy, 'ann@example.io')
  const apps = await (await call('/gw/api/apps')).json()
  assert.equal(apps.length, 1)
  assert.equal(apps[0].description, 'Manage team tasks')
  const proxied = await call('/app/todos/', { cookie: admin })
  assert.equal(await proxied.text(), 'upstream ok')
  const api = await call('/gw/api/apis/todo', { method: 'PUT', body: { name: 'todo', upstream: `${upstreamUrl}/base`, scopes: ['api://todo/x'] } })
  assert.equal(typeof (await api.json()).upstream, 'string')
  const ai = await call('/gw/api/apis/openai', { method: 'PUT', body: { name: 'openai', upstream: `${upstreamUrl}/openai/v1`, scopes: ['https://ai.azure.com/.default'], auth: 'managed-identity', operations: ['POST /responses'] } })
  assert.equal(ai.status, 200)
  const savedAi = await (await call('/gw/api/apis/openai')).json()
  assert.equal(savedAi.auth, 'managed-identity')
  assert.deepEqual(savedAi.operations, ['POST /responses'])
  assert.equal((await call('/gw/api/apps/todos', { method: 'DELETE', headers: { 'if-match': await etagFor('/gw/api/apps/todos') } })).status, 204)
  assert.equal((await call('/gw/api/apps/todos')).status, 404)
})

test('home uses saved icon and color overrides independently of the app ID defaults', async t => {
  const { call, etagFor } = await setup(t, { seed: { apps: [{ app: 'todos' }, { app: 'custom' }] } })
  const card = async app => (await (await call('/')).text()).split(`href="/app/${app}/"`)[1].split('</li>')[0]
  assert.match(await card('todos'), /app-icon icon-todos icon-color-green/)
  assert.match(await card('custom'), /app-icon icon-grid icon-color-purple/)

  const path = '/gw/api/apps/todos'
  const save = async body => call(path, { method: 'PUT', body, headers: { 'if-match': await etagFor(path) } })
  assert.equal((await save({ icon: 'database', iconColor: 'rose' })).status, 200)
  const { icon, iconColor } = await (await call(path)).json()
  assert.deepEqual({ icon, iconColor }, { icon: 'database', iconColor: 'rose' })
  assert.match(await card('todos'), /app-icon icon-database icon-color-rose"><svg[^>]+><ellipse/)

  assert.equal((await save({ icon: 'auto' })).status, 200)
  assert.match(await card('todos'), /app-icon icon-todos icon-color-rose/)
  assert.equal((await save({ icon: 'folder', iconColor: 'auto' })).status, 200)
  assert.match(await card('todos'), /app-icon icon-folder icon-color-green/)
})

test('rejects reserved name and bad upstream with field', async t => {
  const { call } = await setup(t)
  const reserved = await call('/gw/api/apps/gw', { method: 'PUT', body: { app: 'gw', displayName: 'x' } })
  assert.equal(reserved.status, 400)
  assert.deepEqual(await reserved.json(), { code: 'INVALID_APP', field: 'app' })
  const bad = await call('/gw/api/apps/todos', { method: 'PUT', body: { app: 'todos', displayName: 'x', staticUpstream: 'ftp://nope' } })
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).field, 'staticUpstream')
  const mismatch = await call('/gw/api/apps/todos', { method: 'PUT', body: { app: 'other', displayName: 'x' } })
  assert.equal(mismatch.status, 400)
  assert.equal((await mismatch.json()).code, 'NAME_MISMATCH')
  const text = await call('/gw/api/apps/todos', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: {} })
  assert.equal(text.status, 415)
  const big = await call('/gw/api/apps/todos', { method: 'PUT', body: { app: 'todos', displayName: 'x'.repeat(70_000) } })
  assert.equal(big.status, 413)
})

test('cross origin put is rejected', async t => {
  const { call } = await setup(t)
  const response = await call('/gw/api/apps/todos', { method: 'PUT', body: { app: 'todos', displayName: 'x' }, headers: { origin: 'https://evil.example' } })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).code, 'ORIGIN_NOT_ALLOWED')
  assert.equal((await (await call('/gw/api/apps')).json()).length, 0)
})

test('audit log has actor and no secrets', async t => {
  const { call, admin, logs, etagFor } = await setup(t)
  await call('/gw/api/apps/todos', { method: 'PUT', body: { app: 'todos', displayName: 'Todos' } })
  await call('/gw/api/apps/todos', { method: 'DELETE', headers: { 'if-match': await etagFor('/gw/api/apps/todos') } })
  await call('/gw/api/apps/todos/dev-sessions', { method: 'DELETE' })
  const audits = logs.map(line => JSON.parse(line))
  assert.deepEqual(audits.map(a => a.action), ['put-app', 'delete-app', 'revoke-dev-sessions'])
  assert.ok(audits.every(a => a.audit === 'registry' && a.actor === 'ann@example.io' && a.target === 'todos'))
  const joined = logs.join('\n')
  assert.ok(!joined.includes(admin.split('=')[1]))
  assert.ok(!joined.includes(secret))
  assert.ok(!joined.includes('Bearer'))
})

test('dev sessions endpoints are empty without a dev session store', async t => {
  const { call } = await setup(t)
  const list = await call('/gw/api/apps/todos/dev-sessions')
  assert.deepEqual(await list.json(), [])
  assert.equal((await call('/gw/api/apps/todos/dev-sessions', { method: 'DELETE' })).status, 204)
})

test('dev session list exposes only username and timestamps', async t => {
  const devSessions = { list: () => [{ id: 'sid-secret', token: 'tok', username: 'u', createdAt: 1, expiresAt: 2 }] }
  const { call } = await setup(t, { devSessions })
  const body = await (await call('/gw/api/apps/todos/dev-sessions')).json()
  assert.deepEqual(body, [{ username: 'u', createdAt: 1, expiresAt: 2 }])
})

test('cross origin delete is rejected', async t => {
  const { call } = await setup(t)
  const response = await call('/gw/api/apps/todos', { method: 'DELETE', headers: { origin: 'https://evil.example' } })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).code, 'ORIGIN_NOT_ALLOWED')
})

test('app update revokes dev sessions that lost access', async t => {
  const oid = '11111111-1111-1111-1111-111111111111'
  const calls = []
  const devSessions = {
    revokeWhere: (app, predicate) => calls.push({ app, lost: predicate({ username: 'm@example.io', oid: 'o', roles: [] }), kept: predicate({ username: 'renamed@example.io', oid, roles: [] }) }),
    revokeApp: app => calls.push({ revoked: app }),
  }
  const { call, etagFor } = await setup(t, { devSessions, knownMembers: [{ oid, upn: 'm@example.io' }] })
  await call('/gw/api/apps/todos', { method: 'PUT', body: { app: 'todos', displayName: 'T', members: ['m@example.io'] } })
  await call('/gw/api/apps/todos', { method: 'DELETE', headers: { 'if-match': await etagFor('/gw/api/apps/todos') } })
  assert.deepEqual(calls, [{ app: 'todos', lost: true, kept: false }, { revoked: 'todos' }])
})

test('admin page sets csp and contains no inline script', async t => {
  const { call } = await setup(t)
  const response = await call('/gw/admin', { headers: { accept: 'text/html' } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self' https://login.microsoftonline.com; frame-ancestors 'none'")
  const page = await response.text()
  assert.match(page, /aria-label="Ann 프로필"/)
  assert.doesNotMatch(page, /id="dev-sessions"/)
  assert.deepEqual(page.match(/<script[^>]*>[^<]*<\/script>/g), [
    '<script src="/gateway.js" defer></script>', '<script src="/member-picker.js" defer></script>',
    '<script src="/member-directory.js" defer></script>', '<script src="/gw/admin.js" defer></script>',
  ])
  assert.ok(!/\son\w+=/.test(page))
  const script = await call('/gw/admin.js')
  assert.equal(script.status, 200)
  assert.match(await script.text(), /fetch\(/)
})

test('admin starts with the apps table and a closed field editor instead of JSON', async t => {
  const { call } = await setup(t)
  const page = await (await call('/gw/admin')).text()
  assert.match(page, /<table id="apps">[\s\S]*표시 이름[\s\S]*설명/)
  assert.match(page, /<section[^>]*id="editor-panel"[^>]*hidden/)
  assert.match(page, /<textarea[^>]*name="description"/)
  assert.match(page, /<select[^>]*name="access"/)
  assert.match(page, /<textarea[^>]*name="scopes"/)
  assert.match(page, /<select[^>]*name="auth"[\s\S]*value="user"[\s\S]*value="managed-identity"/)
  assert.match(page, /<textarea[^>]*name="operations"/)
  assert.match(page, /<table id="apis">[\s\S]*인증 방식/)
  assert.doesNotMatch(page, /aria-label="JSON"/)
})

const devApp = { app: 'beta', displayName: 'B', stage: 'dev', members: ['dev@example.io'], access: 'members', enabled: true }
const apiBody = { name: 'todo', upstream: 'http://127.0.0.1:9/base', scopes: ['api://todo/x'] }

test('admin edits and promotion preserve opaque members and reject untrusted additions', async t => {
  const hidden = '11111111-1111-1111-1111-111111111111'
  const pair = { oid: '22222222-2222-2222-2222-222222222222', upn: 'new@example.io' }
  const { call, store, etagFor } = await setup(t, { seed: { apps: [{ ...devApp, members: [hidden] }] }, knownMembers: [pair] })
  const path = '/gw/api/apps/beta'
  const headers = () => etagFor(path).then(tag => ({ 'if-match': tag }))
  for (const members of [[pair], ['unknown@example.io'], [pair.oid]]) {
    for (const [target, method] of [[path, 'PUT'], [`${path}/promote`, 'POST']]) {
      const res = await call(target, { method, headers: await headers(), body: { members, access: 'members' } })
      assert.equal(res.status, 400)
      assert.equal((await res.json()).field, 'members')
    }
  }
  const updated = await call(path, { method: 'PUT', headers: await headers(), body: { members: [pair.upn] } })
  assert.equal(updated.status, 200)
  assert.deepEqual((await updated.json()).members, [pair.upn])
  const promoted = await call(`${path}/promote`, { method: 'POST', headers: await headers(), body: { access: 'members' } })
  assert.equal(promoted.status, 200)
  assert.deepEqual((await promoted.json()).members, [pair.upn])
  assert.deepEqual(new Set(store.data.apps[0].members), new Set([hidden, pair]))
})

test('single and list responses carry etag', async t => {
  const { call } = await setup(t, { seed: { apps: [devApp] } })
  const single = await call('/gw/api/apps/beta')
  const body = await single.json()
  assert.ok(body.etag)
  assert.equal(single.headers.get('etag'), body.etag)
  assert.equal((await (await call('/gw/api/apps')).json())[0].etag, body.etag)
})

test('put existing app requires a current If-Match', async t => {
  const { call, etagFor } = await setup(t, { seed: { apps: [{ app: 'alpha', displayName: 'A' }] } })
  const path = '/gw/api/apps/alpha'
  const old = await etagFor(path)
  const missing = await call(path, { method: 'PUT', body: { displayName: 'B' } })
  assert.equal(missing.status, 428)
  assert.equal((await missing.json()).code, 'PRECONDITION_REQUIRED')
  const ok = await call(path, { method: 'PUT', body: { displayName: 'B' }, headers: { 'if-match': old } })
  assert.equal(ok.status, 200)
  assert.notEqual(ok.headers.get('etag'), old)
  assert.equal((await ok.json()).displayName, 'B')
  const stale = await call(path, { method: 'PUT', body: { displayName: 'C' }, headers: { 'if-match': old } })
  assert.equal(stale.status, 412)
  assert.equal((await stale.json()).code, 'RECORD_MODIFIED')
  assert.equal((await (await call(path)).json()).displayName, 'B')
})

test('two concurrent puts for a new app yield one 200 and one 409', async t => {
  const { call, store } = await setup(t)
  // Hold the first create until the second request has also passed the cache check, so both really race.
  const create = store.createApp
  let arrived = 0
  let release
  const bothArrived = new Promise(resolve => { release = resolve })
  store.createApp = async record => {
    arrived += 1
    if (arrived === 2) release()
    await bothArrived
    return create(record)
  }
  const put = displayName => call('/gw/api/apps/gamma', { method: 'PUT', body: { displayName } })
  const responses = await Promise.all([put('first'), put('second')])
  const statuses = responses.map(r => r.status).sort()
  assert.deepEqual(statuses, [200, 409])
  const winner = responses.find(r => r.status === 200)
  const loser = responses.find(r => r.status === 409)
  assert.equal((await loser.json()).code, 'APP_EXISTS')
  const won = await winner.json()
  const stored = await (await call('/gw/api/apps/gamma')).json()
  assert.equal(stored.displayName, won.displayName)
  assert.equal(stored.etag, won.etag)
})

test('put new app creates as live and rejects a conditional create', async t => {
  const { call } = await setup(t)
  const created = await call('/gw/api/apps/epsilon', { method: 'PUT', body: { displayName: 'E' } })
  assert.equal(created.status, 200)
  assert.equal((await created.json()).stage, 'live')
  const conditional = await call('/gw/api/apps/delta', { method: 'PUT', body: { displayName: 'D' }, headers: { 'if-match': '"x"' } })
  assert.equal(conditional.status, 412)
})

test('admin put keeps dev stage', async t => {
  const { call, etagFor } = await setup(t, { seed: { apps: [devApp] } })
  const put = await call('/gw/api/apps/beta', { method: 'PUT', body: { displayName: 'B', stage: 'live' }, headers: { 'if-match': await etagFor('/gw/api/apps/beta') } })
  assert.equal(put.status, 200)
  assert.equal((await put.json()).stage, 'dev')
})

test('delete app requires a current If-Match', async t => {
  const { call, etagFor } = await setup(t, { seed: { apps: [{ app: 'alpha', displayName: 'A' }] } })
  const path = '/gw/api/apps/alpha'
  assert.equal((await call(path, { method: 'DELETE' })).status, 428)
  assert.equal((await call(path, { method: 'DELETE', headers: { 'if-match': '"old"' } })).status, 412)
  assert.equal((await call(path)).status, 200)
  assert.equal((await call(path, { method: 'DELETE', headers: { 'if-match': await etagFor(path) } })).status, 204)
})

test('api put and delete follow the same If-Match rules', async t => {
  const { call, etagFor } = await setup(t)
  const path = '/gw/api/apis/todo'
  const created = await call(path, { method: 'PUT', body: apiBody })
  assert.equal(created.status, 200)
  assert.ok(created.headers.get('etag'))
  assert.equal((await call(path, { method: 'PUT', body: apiBody })).status, 428)
  assert.equal((await call(path, { method: 'PUT', body: apiBody, headers: { 'if-match': '"old"' } })).status, 412)
  assert.equal((await call(path, { method: 'PUT', body: apiBody, headers: { 'if-match': await etagFor(path) } })).status, 200)
  assert.equal((await call(path, { method: 'DELETE' })).status, 428)
  assert.equal((await call(path, { method: 'DELETE', headers: { 'if-match': '"old"' } })).status, 412)
  assert.equal((await call(path, { method: 'DELETE', headers: { 'if-match': await etagFor(path) } })).status, 204)
})

test('promote makes a dev app live', async t => {
  const { call, etagFor, logs } = await setup(t, { seed: { apps: [devApp] } })
  const path = '/gw/api/apps/beta/promote'
  const response = await call(path, { method: 'POST', body: { access: 'all' }, headers: { 'if-match': await etagFor('/gw/api/apps/beta') } })
  assert.equal(response.status, 200)
  assert.ok(response.headers.get('etag'))
  const body = await response.json()
  assert.equal(body.stage, 'live')
  assert.equal(body.access, 'all')
  assert.equal(body.enabled, true)
  assert.ok(logs.some(line => JSON.parse(line).action === 'promote-app'))
  const again = await call(path, { method: 'POST', body: { access: 'all' }, headers: { 'if-match': await etagFor('/gw/api/apps/beta') } })
  assert.equal(again.status, 409)
  assert.equal((await again.json()).code, 'ALREADY_LIVE')
})

test('promote validates the request', async t => {
  const { call, etagFor, cookieFor } = await setup(t, { seed: { apps: [devApp] } })
  const path = '/gw/api/apps/beta/promote'
  const headers = async () => ({ 'if-match': await etagFor('/gw/api/apps/beta') })
  assert.equal((await call('/gw/api/apps/nope/promote', { method: 'POST', body: {}, headers: { 'if-match': '"x"' } })).status, 404)
  const developer = await call(path, { method: 'POST', body: {}, cookie: cookieFor(['Gateway.Developer']), headers: await headers() })
  assert.equal(developer.status, 403)
  assert.equal((await developer.json()).code, 'ADMIN_REQUIRED')
  const get = await call(path)
  assert.equal(get.status, 405)
  assert.equal(get.headers.get('allow'), 'POST')
  const bad = await call(path, { method: 'POST', body: { access: 'x' }, headers: await headers() })
  assert.equal(bad.status, 400)
  assert.deepEqual(await bad.json(), { code: 'INVALID_APP', field: 'access' })
  const missing = await call(path, { method: 'POST', body: {} })
  assert.equal(missing.status, 428)
  assert.equal((await (await call('/gw/api/apps/beta')).json()).stage, 'dev')
})

test('wildcard If-Match is not a precondition', async t => {
  const { call } = await setup(t)
  const path = '/gw/api/apps/todos'
  await call(path, { method: 'PUT', body: { app: 'todos', displayName: 'Todos' } })
  const put = await call(path, { method: 'PUT', body: { app: 'todos', displayName: 'Changed' }, headers: { 'if-match': '*' } })
  assert.equal(put.status, 428)
  assert.equal((await call(path, { method: 'DELETE', headers: { 'if-match': '*' } })).status, 428)
  assert.equal((await (await call(path)).json()).displayName, 'Todos')
})

test('promote requires access in the body', async t => {
  const { call, etagFor } = await setup(t, { seed: { apps: [devApp] } })
  const response = await call('/gw/api/apps/beta/promote', { method: 'POST', body: { enabled: true }, headers: { 'if-match': await etagFor('/gw/api/apps/beta') } })
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { code: 'INVALID_APP', field: 'access' })
  assert.equal((await (await call('/gw/api/apps/beta')).json()).stage, 'dev')
})

test('promote with narrowed members revokes sessions of users who lose access', async t => {
  const calls = []
  const devSessions = { revokeWhere: (app, predicate) => calls.push({ app, lost: predicate({ username: 'x@example.io', oid: 'o', roles: [] }), kept: predicate({ username: 'dev@example.io', oid: 'o2', roles: [] }) }) }
  const { call, etagFor } = await setup(t, { devSessions, seed: { apps: [{ ...devApp, members: ['dev@example.io', 'x@example.io'] }] } })
  const response = await call('/gw/api/apps/beta/promote', { method: 'POST', body: { access: 'members', members: ['dev@example.io'] }, headers: { 'if-match': await etagFor('/gw/api/apps/beta') } })
  assert.equal(response.status, 200)
  assert.deepEqual(calls, [{ app: 'beta', lost: true, kept: false }])
})
