import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { loadConfig } from './config.mjs'
import { createRegistry } from './registry/registry.mjs'
import { createGatewayServer, resolveCaller } from './server.mjs'
import { createSessionStore } from './sessions.mjs'

const secret = 'super-secret-value'
const token = 'tok-123'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

function fakeAuth() {
  let counter = 0
  const auth = {
    tokenError: undefined,
    completed: 0,
    scopes: [],
    user: { name: '<script>alert(1)</script>', username: 'u@example.io', oid: 'oid-1', roles: [] },
    async beginLogin(returnTo) {
      const state = `state-${++counter}`
      const query = new URLSearchParams({ state })
      return { url: `https://login.microsoftonline.com/t1/oauth2/v2.0/authorize?${query}`, pending: { state, nonce: 'n', verifier: 'v', returnTo } }
    },
    async completeLogin(query, pending) {
      if (query.get('state') !== pending.state || !query.get('code')) throw Object.assign(new Error('LOGIN_FAILED'), { code: 'LOGIN_FAILED', reason: 'fake reason' })
      auth.completed++
      return { client: {}, account: { username: auth.user.username }, user: auth.user }
    },
    async acquireToken(session, scopes) {
      auth.scopes.push(scopes)
      if (auth.tokenError) throw Object.assign(new Error(auth.tokenError), { code: auth.tokenError })
      return token
    },
    appScopes: [],
    appTokenError: undefined,
    async acquireAppToken(scopes) {
      auth.appScopes.push(scopes)
      if (auth.appTokenError) throw Object.assign(new Error(auth.appTokenError), { code: auth.appTokenError, reason: 'CredentialUnavailableError' })
      return 'tok-mi'
    },
    logoutUrl: () => 'https://login.microsoftonline.com/t1/oauth2/v2.0/logout?post_logout_redirect_uri=x',
  }
  return auth
}

function memoryStore(apps, apis) {
  const store = { apps, apis }
  return {
    listApps: async () => store.apps,
    listApis: async () => store.apis,
    putApp: async app => { store.apps = [...store.apps.filter(a => a.app !== app.app), app] },
    deleteApp: async () => {},
    putApi: async api => { store.apis = [...store.apis.filter(a => a.name !== api.name), api] },
    deleteApi: async name => { store.apis = store.apis.filter(a => a.name !== name) },
  }
}

function recordingUpstream(calls) {
  return createServer((req, res) => {
    calls.push({ url: req.url, method: req.method, authorization: req.headers.authorization, cookie: req.headers.cookie })
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('upstream ok')
    })
  })
}

async function setup(t, { devSessions } = {}) {
  const staticCalls = []
  const apiCalls = []
  const staticServer = recordingUpstream(staticCalls)
  const apiServer = recordingUpstream(apiCalls)
  const staticUrl = await listen(staticServer)
  const apiUrl = await listen(apiServer)
  const store = memoryStore(
    [
      { app: 'todos', displayName: 'Todos', apis: ['todo', 'openai'],       staticUpstream: staticUrl },
      { app: 'dashboard1', displayName: 'Dash <b>board</b>', description: 'Sales & <em>pipeline</em>', apis: ['pgapi'], staticUpstream: null },
      { app: 'off', displayName: 'Off', enabled: false, apis: [], staticUpstream: null },
      { app: 'secret', displayName: 'Secret', access: 'members', members: ['someone-else'], apis: [], staticUpstream: null },
    ],
    [
      { name: 'todo', upstream: `${apiUrl}/base`, scopes: ['api://todo/Todos.ReadWrite'] },
      { name: 'pgapi', upstream: apiUrl, scopes: ['api://pg/.default'] },
      { name: 'openai', upstream: `${apiUrl}/openai/v1`, scopes: ['https://ai.azure.com/.default'], auth: 'managed-identity', operations: ['POST /responses'] },
    ],
  )
  const clock = { time: 1_000_000 }
  const now = () => clock.time
  const registry = createRegistry({ store, now })
  const config = loadConfig({
    GATEWAY_PUBLIC_ORIGIN: 'http://localhost:8080',
    ENTRA_TENANT_ID: 't1',
    ENTRA_CLIENT_ID: 'c1',
    ENTRA_CLIENT_AUTH_MODE: 'secret', ENTRA_CLIENT_SECRET: secret,
    REGISTRY_STORE: 'file',
    REGISTRY_FILE: 'registry.json',
  })
  const auth = fakeAuth()
  const sessions = createSessionStore({ now })
  const logs = []
  const server = createGatewayServer({ config, auth, sessions, devSessions, registry, now, releaseId: 'r1', log: message => logs.push(message) })
  const base = await listen(server)
  t.after(() => {
    server.closeAllConnections()
    staticServer.closeAllConnections()
    apiServer.closeAllConnections()
    server.close()
    staticServer.close()
    apiServer.close()
  })
  const get = (path, init = {}) => fetch(base + path, { redirect: 'manual', ...init })
  const login = async (cookie, returnTo = '/app/todos/') => {
    const begin = await get(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`)
    const state = new URL(begin.headers.get('location')).searchParams.get('state')
    const loginCookie = begin.headers.get('set-cookie')?.split(';')[0]
    const callback = await get(`/auth/callback?state=${state}&code=c`, { headers: { cookie: [cookie, loginCookie].filter(Boolean).join('; ') } })
    return { begin, callback, state, loginCookie, cookie: callback.headers.get('set-cookie')?.split(';')[0] }
  }
  return { base, get, login, auth, sessions, registry, clock, staticCalls, apiCalls, staticUrl, logs }
}

const html = { accept: 'text/html' }
const xhr = { accept: 'application/json' }

test('unauthenticated unknown app looks like known app', async t => {
  const { get, staticCalls } = await setup(t)
  const known = await get('/app/todos/', { headers: html })
  const unknown = await get('/app/nope/', { headers: html })
  assert.equal(known.status, 302)
  assert.equal(unknown.status, 302)
  assert.equal(known.headers.get('location'), '/auth/login?returnTo=%2Fapp%2Ftodos%2F')
  assert.equal(unknown.headers.get('location'), '/auth/login?returnTo=%2Fapp%2Fnope%2F')
  const knownApi = await get('/app/todos/', { headers: xhr })
  const unknownApi = await get('/app/nope/', { headers: xhr })
  assert.equal(knownApi.status, 401)
  assert.equal(unknownApi.status, 401)
  assert.equal((await unknownApi.json()).code, 'AUTH_REQUIRED')
  assert.equal(staticCalls.length, 0)
})

test('anonymous XHR gets 401 with loginUrl', async t => {
  const { get, apiCalls } = await setup(t)
  const api = await get('/app/todos/api/todo/x?a=1', { headers: xhr })
  assert.equal(api.status, 401)
  assert.deepEqual(await api.json(), { code: 'AUTH_REQUIRED', loginUrl: '/auth/login?returnTo=%2Fapp%2Ftodos%2F' })
  assert.equal(apiCalls.length, 0)
})

test('static request has no authorization and keeps prefix', async t => {
  const { get, login, staticCalls, auth } = await setup(t)
  const { cookie, callback } = await login()
  assert.equal(callback.headers.get('location'), '/app/todos/')
  const response = await get('/app/todos/', { headers: { cookie } })
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'upstream ok')
  assert.deepEqual(staticCalls.at(-1), { url: '/app/todos/', method: 'GET', authorization: undefined, cookie: undefined })
  assert.equal(auth.scopes.length, 0)
})

test('api request gets catalog token', async t => {
  const { get, login, apiCalls, auth } = await setup(t)
  const { cookie } = await login()
  const response = await get('/app/todos/api/todo/api/todos?x=1', { headers: { cookie } })
  assert.equal(response.status, 200)
  assert.deepEqual(apiCalls.at(-1), { url: '/base/api/todos?x=1', method: 'GET', authorization: `Bearer ${token}`, cookie: undefined })
  assert.deepEqual(auth.scopes.at(-1), ['api://todo/Todos.ReadWrite'])
})

test('managed identity api uses the gateway token and only allowed operations', async t => {
  const { get, login, apiCalls, auth, logs } = await setup(t)
  const { cookie } = await login()
  const post = path => get(path, { method: 'POST', headers: { cookie, origin: 'http://localhost:8080', 'content-type': 'application/json' }, body: '{}' })
  const ok = await post('/app/todos/api/openai/responses')
  assert.equal(ok.status, 200)
  assert.deepEqual(apiCalls.at(-1), { url: '/openai/v1/responses', method: 'POST', authorization: 'Bearer tok-mi', cookie: undefined })
  assert.deepEqual(auth.appScopes.at(-1), ['https://ai.azure.com/.default'])
  assert.equal(auth.scopes.length, 0)

  const calls = apiCalls.length
  for (const [method, path] of [['GET', '/app/todos/api/openai/responses'], ['POST', '/app/todos/api/openai/files'], ['POST', '/app/todos/api/openai/responses/x']]) {
    const denied = await get(path, { method, headers: { cookie, origin: 'http://localhost:8080' }, body: method === 'POST' ? '{}' : undefined })
    assert.equal(denied.status, 403, `${method} ${path}`)
    assert.deepEqual(await denied.json(), { code: 'OPERATION_NOT_ALLOWED' })
  }
  assert.equal(apiCalls.length, calls)
  assert.equal(auth.appScopes.length, 1)

  auth.appTokenError = 'UPSTREAM_AUTH_UNAVAILABLE'
  const failed = await post('/app/todos/api/openai/responses')
  assert.equal(failed.status, 502)
  assert.deepEqual(await failed.json(), { code: 'UPSTREAM_AUTH_UNAVAILABLE' })
  assert.equal(apiCalls.length, calls)
  assert.ok(logs.some(line => line.includes('openai') && line.includes('UPSTREAM_AUTH_UNAVAILABLE')))
  assert.equal((await get('/app/todos/api/todo/x', { headers: { cookie } })).status, 200)
})

test('undeclared api and other app are rejected', async t => {
  const { get, login, apiCalls } = await setup(t)
  const { cookie } = await login()
  const undeclared = await get('/app/todos/api/pgapi/x', { headers: { cookie } })
  assert.equal(undeclared.status, 403)
  assert.deepEqual(await undeclared.json(), { code: 'API_NOT_ALLOWED' })
  assert.equal((await get('/app/nope/api/todo/x', { headers: { cookie } })).status, 404)
  assert.equal(apiCalls.length, 0)
})

test('declared api missing from the catalog is 404', async t => {
  const { get, login, registry, apiCalls } = await setup(t)
  const { cookie } = await login()
  assert.equal((await get('/app/todos/api/todo/x', { headers: { cookie } })).status, 200)
  await registry.deleteApi('todo')
  apiCalls.length = 0
  const response = await get('/app/todos/api/todo/x', { headers: { cookie } })
  assert.equal(response.status, 404)
  assert.equal(apiCalls.length, 0)
})

test('disabled app is 404 and members-only app is 403 for non-member', async t => {
  const { get, login, auth } = await setup(t)
  const { cookie } = await login()
  assert.equal((await get('/app/off/', { headers: { cookie } })).status, 404)
  const forbidden = await get('/app/secret/', { headers: { cookie } })
  assert.equal(forbidden.status, 403)
  assert.deepEqual(await forbidden.json(), { code: 'APP_FORBIDDEN' })
  auth.user = { ...auth.user, roles: ['Gateway.Admin'] }
  const admin = await login()
  const allowed = await get('/app/secret/', { headers: { cookie: admin.cookie } })
  assert.deepEqual(await allowed.json(), { code: 'APP_NOT_DEPLOYED' })
})

test('app without static upstream is 503 APP_NOT_DEPLOYED', async t => {
  const { get, login } = await setup(t)
  const { cookie } = await login()
  const response = await get('/app/dashboard1/', { headers: { cookie } })
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { code: 'APP_NOT_DEPLOYED' })
})

test('dev stage apps are hidden from home and limited to members', async t => {
  const { get, login, registry, auth, staticUrl } = await setup(t)
  const { cookie } = await login()
  await registry.putApp({ app: 'abc', stage: 'dev', members: ['oid-1'], staticUpstream: staticUrl }, 'admin')
  await registry.putApp({ app: 'xyz', stage: 'dev', members: ['someone-else'], staticUpstream: staticUrl }, 'admin')
  const home = await get('/', { headers: { ...html, cookie } })
  const body = await home.text()
  assert.ok(!body.includes('/app/abc/'))
  assert.ok(!body.includes('/app/xyz/'))
  assert.equal((await get('/app/xyz/', { headers: { cookie } })).status, 403)
  auth.user = { ...auth.user, roles: ['Gateway.Developer'] }
  const member = await login()
  assert.equal((await get('/app/abc/', { headers: { cookie: member.cookie } })).status, 200)
})

test('app added to registry works without restart', async t => {
  const { get, login, registry, staticCalls, staticUrl } = await setup(t)
  const { cookie } = await login()
  assert.equal((await get('/app/fresh/', { headers: { cookie } })).status, 404)
  await registry.putApp({ app: 'fresh', staticUpstream: staticUrl }, 'admin')
  assert.equal((await get('/app/fresh/', { headers: { cookie } })).status, 200)
  assert.equal(staticCalls.at(-1).url, '/app/fresh/')
})

test('healthz reports registry status', async t => {
  const config = loadConfig({
    GATEWAY_PUBLIC_ORIGIN: 'http://localhost:8080',
    ENTRA_TENANT_ID: 't1',
    ENTRA_CLIENT_ID: 'c1',
    ENTRA_CLIENT_AUTH_MODE: 'secret', ENTRA_CLIENT_SECRET: secret,
    REGISTRY_STORE: 'file',
    REGISTRY_FILE: 'registry.json',
  })
  const failing = async () => { throw new Error('store down') }
  const registry = createRegistry({ store: { listApps: failing, listApis: failing }, log: () => {} })
  const server = createGatewayServer({ config, auth: fakeAuth(), sessions: createSessionStore(), registry, releaseId: 'r1' })
  const base = await listen(server)
  t.after(() => { server.closeAllConnections(); server.close() })
  const health = await fetch(`${base}/healthz`)
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { status: 'ok', release: 'r1', registry: 'unavailable' })
})

test('registry unavailable without cache is 503', async t => {
  const { get, login, registry } = await setup(t)
  const { cookie } = await login()
  registry.getApp = async () => { throw Object.assign(new Error('registry unavailable'), { code: 'REGISTRY_UNAVAILABLE' }) }
  const response = await get('/app/todos/', { headers: { cookie } })
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { code: 'REGISTRY_UNAVAILABLE' })
})

test('consent required keeps session', async t => {
  const { get, login, auth } = await setup(t)
  const { cookie } = await login()
  auth.tokenError = 'CONSENT_REQUIRED'
  const response = await get('/app/todos/api/todo/x', { headers: { ...xhr, cookie } })
  assert.equal(response.status, 403)
  assert.deepEqual(await response.json(), { code: 'CONSENT_REQUIRED' })
  assert.equal((await get('/auth/me', { headers: { cookie } })).status, 200)
})

test('interaction required right after login is 403 not loop', async t => {
  const { get, login, auth, clock, apiCalls } = await setup(t)
  const { cookie } = await login()
  auth.tokenError = 'AUTH_REQUIRED'
  const early = await get('/app/todos/api/todo/x', { headers: { ...xhr, cookie } })
  assert.equal(early.status, 403)
  assert.deepEqual(await early.json(), { code: 'AUTH_INTERACTION_REQUIRED' })
  clock.time += 2 * 60 * 1000
  const late = await get('/app/todos/api/todo/x', { headers: { ...xhr, cookie } })
  assert.equal(late.status, 401)
  assert.deepEqual(await late.json(), { code: 'AUTH_REQUIRED', loginUrl: '/auth/login?returnTo=%2Fapp%2Ftodos%2F' })
  const nav = await get('/app/todos/api/todo/x', { headers: { ...html, cookie } })
  assert.equal(nav.status, 302)
  assert.equal((await get('/auth/me', { headers: { cookie } })).status, 200)
  assert.equal(apiCalls.length, 0)
})

test('TOKEN_UNAVAILABLE returns 502 and keeps the session', async t => {
  const { get, login, auth } = await setup(t)
  const { cookie } = await login()
  auth.tokenError = 'TOKEN_UNAVAILABLE'
  const api = await get('/app/todos/api/todo/x', { headers: { ...xhr, cookie } })
  assert.equal(api.status, 502)
  assert.deepEqual(await api.json(), { code: 'TOKEN_UNAVAILABLE' })
  assert.equal((await get('/auth/me', { headers: { cookie } })).status, 200)
})

test('non-safe cookie request needs same origin', async t => {
  const { get, login, apiCalls } = await setup(t)
  const { cookie } = await login()
  const post = origin => get('/app/todos/api/todo/rows', { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: '{}' })
  const evil = await post('https://evil.example')
  assert.equal(evil.status, 403)
  assert.deepEqual(await evil.json(), { code: 'ORIGIN_NOT_ALLOWED' })
  assert.equal(apiCalls.length, 0)
  assert.equal((await post('http://localhost:8080')).status, 200)
  assert.equal(apiCalls.at(-1).method, 'POST')
})

test('api request bodies over 1 MiB are rejected', async t => {
  const { get, login, apiCalls } = await setup(t)
  const { cookie } = await login()
  const response = await get('/app/todos/api/todo/rows', {
    method: 'POST',
    headers: { cookie, origin: 'http://localhost:8080', 'content-type': 'application/octet-stream' },
    body: new Uint8Array(1_048_577),
  })
  assert.equal(response.status, 413)
  assert.equal(apiCalls.length, 0)
})

test('resolveCaller prefers a valid dev session and falls back to the cookie', () => {
  const sessions = { get: id => (id === 'sid' || id === 'parent' ? { id } : undefined) }
  const devSessions = { get: token => (token === 'good' ? { sessionId: 'parent', app: 'todos' } : token === 'orphan' ? { sessionId: 'gone', app: 'todos' } : undefined) }
  const cookie = { cookie: '__Host-gw=sid' }
  const options = { sessions, devSessions, cookieName: '__Host-gw' }
  assert.deepEqual(resolveCaller({ headers: cookie }, options), { kind: 'cookie', session: { id: 'sid' } })
  assert.equal(resolveCaller({ headers: { cookie: 'gw=sid' } }, options), undefined)
  const caller = resolveCaller({ headers: { 'x-gateway-dev-session': 'good' } }, options)
  assert.equal(caller.kind, 'dev')
  assert.equal(caller.dev.app, 'todos')
  assert.equal(caller.session.id, 'parent')
  assert.equal(resolveCaller({ headers: { 'x-gateway-dev-session': 'bad', ...cookie } }, options), undefined)
  assert.equal(resolveCaller({ headers: { 'x-gateway-dev-session': 'orphan' } }, options), undefined)
  assert.equal(resolveCaller({ headers: { 'x-gateway-dev-session': 'good' } }, { sessions, cookieName: '__Host-gw' }), undefined)
})
test('login flow sets a session cookie and rejects replay', async t => {
  const { get, login } = await setup(t)
  const { begin, callback, state } = await login()
  assert.equal(begin.status, 302)
  assert.equal(new URL(begin.headers.get('location')).host, 'login.microsoftonline.com')
  assert.equal(callback.status, 302)
  assert.match(callback.headers.get('set-cookie'), /^gw=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax$/)
  const replay = await get(`/auth/callback?state=${state}&code=c`)
  assert.equal(replay.status, 400)
  assert.deepEqual(await replay.json(), { code: 'LOGIN_FAILED' })
})

test('login rejects unsafe returnTo values', async t => {
  const { get } = await setup(t)
  const begin = await get('/auth/login?returnTo=%2F%2Fevil.com')
  const state = new URL(begin.headers.get('location')).searchParams.get('state')
  const cookie = begin.headers.get('set-cookie').split(';')[0]
  const callback = await get(`/auth/callback?state=${state}&code=c`, { headers: { cookie } })
  assert.equal(callback.headers.get('location'), '/')
})

test('login sets a short-lived browser binding cookie', async t => {
  const { get } = await setup(t)
  const begin = await get('/auth/login')
  assert.match(begin.headers.get('set-cookie'), /^gw-login=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600$/)
})

test('callback rejects a state started in another browser (login CSRF)', async t => {
  const { get, auth } = await setup(t)
  const attacker = await get('/auth/login?returnTo=%2Fapp%2Ftodos%2F')
  const state = new URL(attacker.headers.get('location')).searchParams.get('state')
  const victim = await get('/auth/login')
  const victimCookie = victim.headers.get('set-cookie').split(';')[0]
  const forged = await get(`/auth/callback?state=${state}&code=c`, { headers: { cookie: victimCookie } })
  assert.equal(forged.status, 400)
  assert.deepEqual(await forged.json(), { code: 'LOGIN_FAILED' })
  assert.equal(forged.headers.get('set-cookie'), null)
  const noCookie = await get(`/auth/callback?state=${new URL(victim.headers.get('location')).searchParams.get('state')}&code=c`)
  assert.equal(noCookie.status, 400)
  assert.equal(auth.completed, 0)
})

test('two logins started in the same browser both complete', async t => {
  const { get } = await setup(t)
  const first = await get('/auth/login')
  const cookie = first.headers.get('set-cookie').split(';')[0]
  const second = await get('/auth/login', { headers: { cookie } })
  assert.equal(second.headers.get('set-cookie').split(';')[0], cookie)
  for (const begin of [first, second]) {
    const state = new URL(begin.headers.get('location')).searchParams.get('state')
    assert.equal((await get(`/auth/callback?state=${state}&code=c`, { headers: { cookie } })).status, 302)
  }
})

test('logging in again rotates the session ID', async t => {
  const { get, login } = await setup(t)
  const first = await login()
  const second = await login(first.cookie)
  assert.notEqual(first.cookie, second.cookie)
  assert.equal((await get('/auth/me', { headers: { cookie: first.cookie } })).status, 401)
  assert.equal((await get('/auth/me', { headers: { cookie: second.cookie } })).status, 200)
})

test('routing handles trailing slash redirects, unknown routes, and traversal', async t => {
  const { get, login } = await setup(t)
  const { cookie } = await login()
  const bare = await get('/app/todos?a=1', { headers: { cookie } })
  assert.equal(bare.status, 301)
  assert.equal(bare.headers.get('location'), '/app/todos/?a=1')
  for (const path of ['/app/unknown/', '/app/todos/a%5Cb', '/nope']) {
    assert.equal((await get(path, { headers: { cookie } })).status, 404, path)
  }
})

test('logout requires same origin, clears the session, and redirects to Entra', async t => {
  const { get, login } = await setup(t)
  const { cookie } = await login()
  assert.equal((await get('/auth/logout', { headers: { cookie } })).status, 405)
  assert.equal((await get('/auth/logout', { method: 'POST', headers: { cookie, origin: 'https://evil.example' } })).status, 403)
  const out = await get('/auth/logout', { method: 'POST', headers: { cookie, origin: 'http://localhost:8080' } })
  assert.equal(out.status, 303)
  assert.match(out.headers.get('location'), /^https:\/\/login\.microsoftonline\.com\/t1\/oauth2\/v2\.0\/logout/)
  assert.match(out.headers.get('set-cookie'), /^gw=; .*Max-Age=0$/)
  assert.equal((await get('/auth/me', { headers: { cookie } })).status, 401)
})

test('logout accepts Origin: null when Sec-Fetch-Site is same-origin, but not otherwise', async t => {
  const { get, login } = await setup(t)
  const { cookie } = await login()
  const nullOriginNoHeader = await get('/auth/logout', { method: 'POST', headers: { cookie, origin: 'null' } })
  assert.equal(nullOriginNoHeader.status, 403)
  assert.deepEqual(await nullOriginNoHeader.json(), { code: 'ORIGIN_NOT_ALLOWED' })
  const nullOriginCrossSite = await get('/auth/logout', {
    method: 'POST',
    headers: { cookie, origin: 'null', 'sec-fetch-site': 'cross-site' },
  })
  assert.equal(nullOriginCrossSite.status, 403)
  assert.deepEqual(await nullOriginCrossSite.json(), { code: 'ORIGIN_NOT_ALLOWED' })
  const { cookie: cookie2 } = await login()
  const out = await get('/auth/logout', {
    method: 'POST',
    headers: { cookie: cookie2, origin: 'null', 'sec-fetch-site': 'same-origin' },
  })
  assert.equal(out.status, 303)
})

test('auth/me returns roles', async t => {
  const { get, login, auth } = await setup(t)
  auth.user = { name: 'Ada', username: 'ada@example.io', oid: 'o', roles: ['Gateway.Admin'] }
  const { cookie } = await login()
  const me = await get('/auth/me', { headers: { cookie } })
  assert.deepEqual(await me.json(), { name: 'Ada', username: 'ada@example.io', roles: ['Gateway.Admin'] })
})

test('home lists only accessible enabled apps and admin link for admins', async t => {
  const { get, login, auth } = await setup(t)
  const health = await get('/healthz')
  assert.deepEqual(await health.json(), { status: 'ok', release: 'r1', registry: 'ok' })
  const anonymous = await (await get('/')).text()
  assert.match(anonymous, /href="\/auth\/login"/)
  assert.doesNotMatch(anonymous, /data-app-card|프로필/)
  const { cookie } = await login()
  const home = await get('/', { headers: { cookie } })
  assert.match(home.headers.get('content-security-policy'), /default-src 'none'/)
  // The logout form's 303 to Entra is blocked unless form-action allows the authority origin.
  assert.match(home.headers.get('content-security-policy'), /form-action 'self' https:\/\/login\.microsoftonline\.com;/)
  const body = await home.text()
  assert.ok(body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(!body.includes('<script>'))
  assert.match(body, /<li data-app-card[^>]*>[\s\S]*href="\/app\/todos\/"[\s\S]*class="app-icon[\s\S]*<strong>Todos<\/strong>/)
  assert.match(body, /<strong>Dash &lt;b&gt;board&lt;\/b&gt;<\/strong>[\s\S]*Sales &amp; &lt;em&gt;pipeline&lt;\/em&gt;/)
  assert.match(body, /<input[^>]*type="search"/)
  assert.ok(!body.includes('/app/off/'))
  assert.ok(!body.includes('/app/secret/'))
  assert.ok(!body.includes('/gw/admin'))
  assert.match(body, /action="\/auth\/logout"/)
  auth.user = { ...auth.user, name: 'Microsoft Admin', roles: ['Gateway.User', 'Gateway.Admin', 'Gateway.Developer', 'Other.Role'] }
  const admin = await login()
  const adminBody = await (await get('/', { headers: { cookie: admin.cookie } })).text()
  assert.match(adminBody, /href="\/gw\/admin"/)
  assert.match(adminBody, /<summary[^>]*aria-label="Microsoft Admin 프로필"[^>]*>MA<\/summary>/)
  assert.match(adminBody, /<strong>Microsoft Admin<\/strong>[\s\S]*u@example\.io/)
  assert.deepEqual([...adminBody.matchAll(/<span class="badge role"[^>]*>([^<]+)<\/span>/g)].map(m => m[1]), ['Admin', 'Dev', 'User'])
  assert.ok(!/class="badge role"/.test(body))
  assert.match(adminBody, /href="\/app\/secret\/"/)
  for (const text of [anonymous, body, adminBody]) {
    assert.ok(!text.includes(token) && !text.includes(secret))
  }
})

test('home references the shared gateway assets and serves them before login', async t => {
  const { get } = await setup(t)
  const response = await get('/')
  const page = await response.text()
  assert.match(page, /rel="stylesheet" href="\/gateway\.css"/)
  assert.match(page, /<script src="\/gateway\.js" defer><\/script>/)
  assert.match(response.headers.get('content-security-policy'), /script-src 'self'/)
  for (const [path, type] of [['/gateway.css', 'text/css'], ['/gateway.js', 'text/javascript']]) {
    const asset = await get(path)
    assert.equal(asset.status, 200)
    assert.match(asset.headers.get('content-type'), new RegExp(`^${type}`))
  }
})

test('callback failures are logged with a reason but the browser only sees LOGIN_FAILED', async t => {
  const { get, logs } = await setup(t)
  const begin = await get('/auth/login')
  const state = new URL(begin.headers.get('location')).searchParams.get('state')
  const cookie = begin.headers.get('set-cookie').split(';')[0]
  await get(`/auth/callback?state=${state}&code=c`)
  await get(`/auth/callback?state=${state}&code=c`, { headers: { cookie } })
  const again = await get('/auth/login', { headers: { cookie } })
  const state2 = new URL(again.headers.get('location')).searchParams.get('state')
  const failed = await get(`/auth/callback?state=${state2}`, { headers: { cookie } })
  assert.deepEqual(await failed.json(), { code: 'LOGIN_FAILED' })
  assert.deepEqual(logs, [
    'Login failed: login cookie missing or mismatched; open the gateway at GATEWAY_PUBLIC_ORIGIN (http://localhost:8080) in the same browser.',
    'Login failed: unknown or expired state (login older than 10 minutes, gateway restarted, or callback replayed).',
    'Login failed: fake reason',
  ])
})
