import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { loadConfig } from './config.mjs'
import { createDevSessionStore } from './dev-sessions.mjs'
import { createRegistry } from './registry/registry.mjs'
import { createGatewayServer } from './server.mjs'
import { createSessionStore } from './sessions.mjs'
import { createMemoryStore } from './test-store.mjs'

const origin = 'http://localhost:8080'
const verifier = 'x'.repeat(43)
const challenge = createHash('sha256').update(verifier).digest('base64url')
const state = 'state-0123456789abcdef'
const devUser = { name: 'Dev', username: 'dev@example.io', oid: 'oid-dev', roles: [] }
const outsider = { name: 'Out', username: 'out@example.io', oid: 'oid-out', roles: [] }
const admin = { name: 'Admin', username: 'admin@example.io', oid: 'oid-admin', roles: ['Gateway.Admin'] }

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

function upstream(calls, label) {
  return createServer((req, res) => {
    calls.push({ label, url: req.url, headers: req.headers })
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('upstream ok')
    })
  })
}

async function setup(t) {
  const calls = []
  const servers = [upstream(calls, 'static'), upstream(calls, 'api'), upstream(calls, 'dev-api')]
  const [staticUrl, apiUrl, devApiUrl] = await Promise.all(servers.map(listen))
  const data = {
    apps: [
      { app: 'todos', displayName: 'Todos <b>', description: 'Plan & <em>track</em> tasks', apis: ['todo'], staticUpstream: staticUrl, members: ['dev@example.io'], access: 'members' },
      { app: 'dashboard1', displayName: 'Dashboard', apis: ['pgapi'], members: ['dev@example.io'] },
    ],
    apis: [
      { name: 'todo', upstream: `${apiUrl}/base`, scopes: ['api://todo/x'] },
      { name: 'pgapi', upstream: apiUrl, devUpstream: `${devApiUrl}/dev`, scopes: ['api://pg/x'] },
    ],
  }
  const store = createMemoryStore(data)
  const registry = createRegistry({ store, ttlMs: 0 })
  const config = loadConfig({ GATEWAY_PUBLIC_ORIGIN: origin, ENTRA_TENANT_ID: 't1', ENTRA_CLIENT_ID: 'c1', ENTRA_CLIENT_AUTH_MODE: 'secret', ENTRA_CLIENT_SECRET: 's', REGISTRY_STORE: 'file', REGISTRY_FILE: 'r.json' })
  const auth = {
    user: devUser,
    tokenError: undefined,
    async beginLogin(returnTo) {
      return { url: 'https://login.microsoftonline.com/x?state=st', pending: { state: 'st', nonce: 'n', verifier: 'v', returnTo } }
    },
    async completeLogin() { return { client: {}, account: {}, user: auth.user } },
    async acquireToken() {
      if (auth.tokenError) throw Object.assign(new Error('x'), { code: auth.tokenError })
      return 'bearer-token'
    },
    logoutUrl: () => 'https://login.microsoftonline.com/logout',
  }
  const devSessions = createDevSessionStore()
  const sessions = createSessionStore({ onDestroy: id => devSessions.revokeSession(id) })
  const logs = []
  const server = createGatewayServer({ config, auth, sessions, devSessions, registry, releaseId: 'r', log: message => logs.push(message) })
  const base = await listen(server)
  t.after(() => {
    for (const s of [server, ...servers]) { s.closeAllConnections(); s.close() }
  })
  const get = (path, init = {}) => fetch(base + path, { redirect: 'manual', ...init })
  const login = async user => {
    auth.user = user
    const begin = await get('/auth/login')
    const bindingCookie = begin.headers.get('set-cookie').split(';')[0]
    const callback = await get('/auth/callback?state=st&code=c', { headers: { cookie: bindingCookie } })
    return callback.headers.get('set-cookie').split(';')[0]
  }
  const query = (over = {}) => new URLSearchParams({ app: 'todos', port: '5173', challenge, state, ...over })
  const post = (cookie, over = {}, headers = {}) => get('/dev/pair', {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: query(over).toString(),
  })
  const exchange = body => get('/dev/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const pairCredential = async (cookie, over = {}) => {
    const location = new URL((await post(cookie, over)).headers.get('location'))
    const token = await (await exchange({ code: location.searchParams.get('code'), verifier })).json()
    return token.credential
  }
  const reload = async () => { await registry.listApps(); await new Promise(resolve => setImmediate(resolve)) }
  return { get, login, auth, sessions, devSessions, data, reload, calls, logs, query, post, exchange, pairCredential }
}

test('pair requires login, membership and allowed port', async t => {
  const { get, login, query } = await setup(t)
  const anonymous = await get(`/dev/pair?${query()}`)
  assert.equal(anonymous.status, 302)
  assert.equal(anonymous.headers.get('location'), `/auth/login?returnTo=${encodeURIComponent(`/dev/pair?${query()}`)}`)

  const member = await login(devUser)
  const ok = await get(`/dev/pair?${query()}`, { headers: { cookie: member } })
  assert.equal(ok.status, 200)
  const page = await ok.text()
  assert.match(page, /localhost:5173/)
  assert.match(page, /Todos &lt;b&gt;/)
  assert.match(page, /Plan &amp; &lt;em&gt;track&lt;\/em&gt; tasks/)
  assert.doesNotMatch(page, /<script/i)
  assert.match(ok.headers.get('content-security-policy'), /form-action 'self' http:\/\/localhost:\*/)
  assert.match(page, /<form method="post" action="\/dev\/pair">/)
  const badPort = await get(`/dev/pair?${query({ port: '<b>' })}`, { headers: { cookie: member } })
  assert.equal(badPort.status, 400)
  assert.match(badPort.headers.get('content-type'), /^text\/html/)
  assert.doesNotMatch(badPort.headers.get('content-security-policy'), /form-action/)
  const badPortPage = await badPort.text()
  assert.match(badPortPage, /INVALID_PORT/)
  assert.match(badPortPage, /localhost:&lt;b&gt;/)
  assert.doesNotMatch(badPortPage, /<b>|<script/i)
  assert.equal((await get(`/dev/pair?${query({ port: '5180' })}`, { headers: { cookie: member } })).status, 400)
  assert.equal((await get(`/dev/pair?${query({ challenge: 'short' })}`, { headers: { cookie: member } })).status, 400)
  assert.equal((await get(`/dev/pair?${query({ state: 'short' })}`, { headers: { cookie: member } })).status, 400)
  assert.equal((await get(`/dev/pair?${query({ app: 'nope' })}`, { headers: { cookie: member } })).status, 404)

  const stranger = await login(outsider)
  const denied = await get(`/dev/pair?${query()}`, { headers: { cookie: stranger } })
  assert.equal(denied.status, 403)
  assert.match(await denied.text(), /DEV_ACCESS_DENIED/)
})

test('post pair redirects to localhost callback with state', async t => {
  const { login, post } = await setup(t)
  const response = await post(await login(devUser))
  assert.equal(response.status, 302)
  const location = new URL(response.headers.get('location'))
  assert.equal(`${location.origin}${location.pathname}`, 'http://localhost:5173/__gw/callback')
  assert.equal(location.searchParams.get('state'), state)
  assert.match(location.searchParams.get('code'), /^[A-Za-z0-9_-]{43}$/)
})

test('cross origin post pair is rejected', async t => {
  const { login, post } = await setup(t)
  const cookie = await login(devUser)
  assert.equal((await post(cookie, {}, { origin: 'https://evil.example' })).status, 403)
  assert.equal((await post(cookie, { port: '5180' })).status, 400)
})

test('post pair with Origin: null and Sec-Fetch-Site: same-origin succeeds', async t => {
  const { login, post } = await setup(t)
  const cookie = await login(devUser)
  const response = await post(cookie, {}, { origin: 'null', 'sec-fetch-site': 'same-origin' })
  assert.equal(response.status, 302)
  const location = new URL(response.headers.get('location'))
  assert.equal(`${location.origin}${location.pathname}`, 'http://localhost:5173/__gw/callback')
})

test('post pair with Origin: null and no Sec-Fetch-Site is rejected', async t => {
  const { login, post } = await setup(t)
  const cookie = await login(devUser)
  assert.equal((await post(cookie, {}, { origin: 'null' })).status, 403)
  assert.equal((await post(cookie, {}, { origin: 'null', 'sec-fetch-site': 'cross-site' })).status, 403)
})

test('token exchange failures are uniform', async t => {
  const { login, post, exchange } = await setup(t)
  const code = new URL((await post(await login(devUser))).headers.get('location')).searchParams.get('code')
  for (const body of [{ code, verifier: 'y'.repeat(43) }, { code, verifier }, { code: 1 }, {}]) {
    const response = await exchange(body)
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { code: 'PAIRING_FAILED' })
  }
})

test('dev credential calls api and auth me only', async t => {
  const { get, login, pairCredential, calls } = await setup(t)
  const cookie = await login(devUser)
  const credential = await pairCredential(cookie)
  const headers = { 'x-gateway-dev-session': credential, cookie }
  const api = await get('/app/todos/api/todo/x', { headers })
  assert.equal(api.status, 200)
  assert.equal(calls[0].headers.authorization, 'Bearer bearer-token')
  assert.equal(calls[0].headers.cookie, undefined)
  assert.equal(calls[0].headers['x-gateway-dev-session'], undefined)
  assert.equal(calls[0].url, '/base/x')
  const post = await get('/app/todos/api/todo/x', { method: 'POST', headers: { 'x-gateway-dev-session': credential }, body: '{}' })
  assert.equal(post.status, 200)
  const me = await get('/auth/me', { headers: { 'x-gateway-dev-session': credential } })
  assert.equal(me.status, 200)
  assert.equal((await me.json()).username, 'dev@example.io')
  for (const path of ['/app/todos/', '/gw/api/apps', '/app/dashboard1/api/pgapi/x', '/app/dashboard1/']) {
    const response = await get(path, { headers: { 'x-gateway-dev-session': credential } })
    assert.equal(response.status, 403, path)
    assert.equal((await response.json()).code, 'DEV_SESSION_NOT_ALLOWED', path)
  }
  assert.equal((await get('/app/todos/api/todo/x', { headers: { 'x-gateway-dev-session': 'bogus' } })).status, 401)
})

test('dev session uses devUpstream when set', async t => {
  const { get, login, pairCredential, calls } = await setup(t)
  const credential = await pairCredential(await login(devUser), { app: 'dashboard1' })
  const response = await get('/app/dashboard1/api/pgapi/x', { headers: { 'x-gateway-dev-session': credential } })
  assert.equal(response.status, 200)
  assert.equal(calls[0].label, 'dev-api')
  assert.equal(calls[0].url, '/dev/x')
})

test('dev token errors map to DEV_SESSION_INVALID', async t => {
  const { get, login, pairCredential, auth } = await setup(t)
  const credential = await pairCredential(await login(devUser))
  auth.tokenError = 'AUTH_REQUIRED'
  const response = await get('/app/todos/api/todo/x', { headers: { 'x-gateway-dev-session': credential } })
  assert.equal(response.status, 401)
  assert.deepEqual(await response.json(), { code: 'DEV_SESSION_INVALID' })
})

test('member removal invalidates dev session immediately', async t => {
  const { get, login, pairCredential } = await setup(t)
  const credential = await pairCredential(await login(devUser))
  const headers = { 'x-gateway-dev-session': credential }
  assert.equal((await get('/app/todos/api/todo/x', { headers })).status, 200)
  const adminCookie = await login(admin)
  const etag = (await get('/gw/api/apps/todos', { headers: { cookie: adminCookie } })).headers.get('etag')
  const put = await get('/gw/api/apps/todos', {
    method: 'PUT',
    headers: { cookie: adminCookie, origin, 'content-type': 'application/json', 'if-match': etag },
    body: JSON.stringify({ displayName: 'Todos', apis: ['todo'], members: [], access: 'members' }),
  })
  assert.equal(put.status, 200)
  const after = await get('/app/todos/api/todo/x', { headers })
  assert.equal(after.status, 401)
  assert.deepEqual(await after.json(), { code: 'DEV_SESSION_INVALID' })
})

test('disabling app and parent logout invalidate dev session', async t => {
  const { get, login, pairCredential, data, devSessions, reload } = await setup(t)
  const cookie = await login(devUser)
  const first = await pairCredential(cookie)
  data.apps = data.apps.map(app => (app.app === 'todos' ? { ...app, enabled: false } : app))
  await reload()
  const response = await get('/app/todos/api/todo/x', { headers: { 'x-gateway-dev-session': first } })
  assert.equal(response.status, 401)
  assert.equal(devSessions.list('todos').length, 0)

  data.apps = data.apps.map(app => (app.app === 'todos' ? { ...app, enabled: true } : app))
  await reload()
  const second = await pairCredential(cookie)
  assert.equal((await get('/app/todos/api/todo/x', { headers: { 'x-gateway-dev-session': second } })).status, 200)
  assert.equal((await get('/auth/logout', { method: 'POST', headers: { cookie, origin } })).status, 303)
  assert.equal((await get('/app/todos/api/todo/x', { headers: { 'x-gateway-dev-session': second } })).status, 401)
})

test('parent session expiry revokes dev sessions', async t => {
  const { get, login, pairCredential, sessions } = await setup(t)
  const cookie = await login(devUser)
  const credential = await pairCredential(cookie)
  sessions.destroy(cookie.split('=')[1])
  assert.equal((await get('/auth/me', { headers: { 'x-gateway-dev-session': credential } })).status, 401)
})

test('errors never echo credential', async t => {
  const { get, login, exchange, post, logs } = await setup(t)
  const cookie = await login(devUser)
  const code = new URL((await post(cookie)).headers.get('location')).searchParams.get('code')
  const bad = await exchange({ code, verifier: 'z'.repeat(43) })
  const replay = await exchange({ code, verifier })
  const forged = 'forged-credential-value'
  const invalid = await get('/app/todos/api/todo/x', { headers: { 'x-gateway-dev-session': forged } })
  const text = [await bad.text(), await replay.text(), await invalid.text(), ...logs].join('\n')
  assert.ok(!text.includes(code) && !text.includes(forged) && !text.includes('z'.repeat(43)))
})

test('promote keeps developer pairing and existing dev sessions', async t => {
  const { get, login, pairCredential, data, post } = await setup(t)
  data.apps.push({ app: 'beta', displayName: 'Beta', apis: ['todo'], members: ['dev@example.io'], stage: 'dev', access: 'members' })
  const cookie = await login(devUser)
  const credential = await pairCredential(cookie, { app: 'beta' })
  const adminCookie = await login(admin)
  const etag = (await get('/gw/api/apps/beta', { headers: { cookie: adminCookie } })).headers.get('etag')
  const promoted = await get('/gw/api/apps/beta/promote', {
    method: 'POST',
    headers: { cookie: adminCookie, origin, 'content-type': 'application/json', 'if-match': etag },
    body: JSON.stringify({ access: 'all' }),
  })
  assert.equal(promoted.status, 200)
  assert.equal((await promoted.json()).stage, 'live')
  assert.equal((await get('/app/beta/api/todo/x', { headers: { 'x-gateway-dev-session': credential } })).status, 200)
  assert.equal((await post(cookie, { app: 'beta' })).status, 302)
})