import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import gatewayDev from '../index.mjs'

const credential = 'dev-credential-secret'

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

async function setup({ gatewayHandler } = {}) {
  const seen = []
  const gateway = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers })
    if (req.url === '/dev/token') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ credential, app: 'todos', expiresAt: 1 }))
      return
    }
    if (gatewayHandler) return gatewayHandler(req, res)
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'gw=1', connection: 'close' })
    res.end(JSON.stringify({ ok: true }))
  })
  const gatewayPort = await listen(gateway)
  const plugin = gatewayDev({ gateway: `http://127.0.0.1:${gatewayPort}`, app: 'todos' })
  let middleware
  const fallthrough = (req, res) => { res.writeHead(200); res.end('vite') }
  const serverConfig = { port: 5173 }
  plugin.configureServer({
    config: { server: serverConfig },
    middlewares: { use: fn => { middleware = fn } },
  })
  const dev = createServer((req, res) => middleware(req, res, () => fallthrough(req, res)))
  const devPort = await listen(dev)
  serverConfig.port = devPort
  const origin = `http://127.0.0.1:${devPort}`
  const get = (path, options = {}) => fetch(`http://127.0.0.1:${devPort}${path}`, { redirect: 'manual', ...options })
  const pair = async () => {
    const location = (await get('/__gw/pair?returnTo=/app/todos/page')).headers.get('location')
    const state = new URL(location).searchParams.get('state')
    return get(`/__gw/callback?code=abc&state=${state}`)
  }
  const close = () => { gateway.close(); dev.close(); gateway.closeAllConnections(); dev.closeAllConnections() }
  return { seen, get, pair, close, origin }
}

test('config sets base and serve-only server options', () => {
  const plugin = gatewayDev({ gateway: 'https://gw.example.com', app: 'todos' })
  assert.deepEqual(plugin.config({}, { command: 'serve' }), { base: '/app/todos/', server: { host: 'localhost', strictPort: true } })
  assert.deepEqual(plugin.config({}, { command: 'build' }), { base: '/app/todos/' })
  assert.throws(() => gatewayDev({ app: 'todos' }).config({}, { command: 'serve' }), /gateway/)
  assert.throws(() => gatewayDev({ gateway: 'http://gw.example.com', app: 'todos' }).config({}, { command: 'serve' }), /https/)
  assert.doesNotThrow(() => gatewayDev({ gateway: 'http://localhost:8080', app: 'todos' }).config({}, { command: 'serve' }))
})

test('api proxy adds dev header and strips cookies', async () => {
  const t = await setup()
  try {
    assert.equal((await t.pair()).status, 302)
    const res = await t.get('/app/todos/api/items?x=1', { headers: { cookie: 'a=b', authorization: 'Bearer x', origin: 'http://localhost:5173', referer: 'http://localhost:5173/', accept: 'application/json' } })
    assert.equal(res.status, 200)
    const upstream = t.seen.at(-1)
    assert.equal(upstream.url, '/app/todos/api/items?x=1')
    assert.equal(upstream.headers['x-gateway-dev-session'], credential)
    for (const name of ['cookie', 'authorization', 'origin', 'referer']) assert.equal(upstream.headers[name], undefined)
    assert.notEqual(upstream.headers.host, 'localhost:5173')
    assert.equal(res.headers.get('set-cookie'), null)
    assert.equal([...res.headers].join().includes(credential), false)
    assert.equal((await res.text()).includes(credential), false)
    assert.equal((await t.get('/auth/me')).status, 200)
    assert.equal(t.seen.at(-1).url, '/auth/me')
  } finally { t.close() }
})

test('unsafe methods require same-origin', async () => {
  const t = await setup()
  try {
    await t.pair()
    const apiCalls = () => t.seen.filter(s => s.url.startsWith('/app/')).length
    const cross = await t.get('/app/todos/api/items', { method: 'POST', headers: { origin: 'https://evil.example' } })
    assert.equal(cross.status, 403)
    assert.deepEqual(await cross.json(), { code: 'ORIGIN_NOT_ALLOWED' })
    const noOrigin = await t.get('/app/todos/api/items', { method: 'DELETE' })
    assert.equal(noOrigin.status, 403)
    const crossSite = await t.get('/app/todos/api/items', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })
    assert.equal(crossSite.status, 403)
    const logout = await t.get('/auth/logout', { method: 'POST', headers: { origin: 'https://evil.example' } })
    assert.equal(logout.status, 403)
    assert.equal(apiCalls(), 0)

    const same = await t.get('/app/todos/api/items', { method: 'POST', headers: { origin: t.origin } })
    assert.equal(same.status, 200)
    assert.equal(t.seen.at(-1).headers['x-gateway-dev-session'], credential)
    const fetchSite = await t.get('/app/todos/api/items', { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } })
    assert.equal(fetchSite.status, 200)
    assert.equal((await t.get('/app/todos/api/items')).status, 200)
    assert.equal(apiCalls(), 3)
  } finally { t.close() }
})

test('unpaired api returns auth required with local loginUrl', async () => {
  const t = await setup()
  try {
    const res = await t.get('/app/todos/api/items', { headers: { referer: 'http://localhost:5173/app/todos/page?q=1' } })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await res.json(), { code: 'AUTH_REQUIRED', loginUrl: `/__gw/pair?returnTo=${encodeURIComponent('/app/todos/page?q=1')}` })
    const me = await t.get('/auth/me')
    assert.deepEqual(await me.json(), { code: 'AUTH_REQUIRED', loginUrl: `/__gw/pair?returnTo=${encodeURIComponent('/app/todos/')}` })
    assert.equal(t.seen.length, 0)
  } finally { t.close() }
})

test('dev session invalid clears credential', async () => {
  const t = await setup({
    gatewayHandler: (req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 'DEV_SESSION_INVALID' }))
    },
  })
  try {
    await t.pair()
    const res = await t.get('/app/todos/api/items')
    assert.equal(res.status, 401)
    assert.equal((await res.json()).code, 'AUTH_REQUIRED')
    const next = await t.get('/app/todos/api/items')
    assert.equal(next.status, 401)
    assert.equal(t.seen.filter(s => s.url.startsWith('/app/')).length, 1)
  } finally { t.close() }
})

test('other gateway errors pass through without clearing', async () => {
  const t = await setup({
    gatewayHandler: (req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 'DEV_SESSION_NOT_ALLOWED' }))
    },
  })
  try {
    await t.pair()
    const res = await t.get('/app/todos/api/items')
    assert.equal(res.status, 403)
    assert.equal((await res.json()).code, 'DEV_SESSION_NOT_ALLOWED')
    assert.equal(t.seen.filter(s => s.url.startsWith('/app/')).length, 1)
    await t.get('/app/todos/api/items')
    assert.equal(t.seen.filter(s => s.url.startsWith('/app/')).length, 2)
  } finally { t.close() }
})

test('logout clears credential', async () => {
  const t = await setup()
  try {
    await t.pair()
    const out = await t.get('/auth/logout', { method: 'POST', headers: { origin: t.origin } })
    assert.equal(out.status, 303)
    assert.equal(out.headers.get('location'), '/app/todos/')
    assert.equal((await t.get('/app/todos/api/items')).status, 401)
  } finally { t.close() }
})

test('html navigation redirects straight to the gateway and preserves the deep link', async () => {
  const t = await setup()
  try {
    const res = await t.get('/app/todos/page?q=1', { headers: { accept: 'text/html,application/xhtml+xml' } })
    assert.equal(res.status, 302)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal(t.seen.length, 0)
    const url = new URL(res.headers.get('location'), t.origin)
    assert.equal(url.pathname, '/dev/pair')
    assert.notEqual(url.origin, t.origin)
    assert.equal(url.searchParams.get('app'), 'todos')
    assert.equal(url.searchParams.get('port'), new URL(t.origin).port)
    const callback = await t.get(`/__gw/callback?code=abc&state=${url.searchParams.get('state')}`)
    assert.equal(callback.headers.get('location'), '/app/todos/page?q=1')
    assert.equal(await (await t.get('/app/todos/page', { headers: { accept: 'text/html' } })).text(), 'vite')
    const asset = await t.get('/app/todos/src/main.js', { headers: { accept: '*/*' } })
    assert.equal(await asset.text(), 'vite')
  } finally { t.close() }
})

test('login and pairing endpoints redirect straight to the gateway and sanitize returnTo', async () => {
  const t = await setup()
  try {
    for (const path of ['/auth/login', '/__gw/pair']) {
      const login = await t.get(`${path}?returnTo=//evil.example`)
      assert.equal(login.status, 302)
      assert.equal(login.headers.get('cache-control'), 'no-store')
      const url = new URL(login.headers.get('location'), t.origin)
      assert.equal(url.pathname, '/dev/pair')
      assert.notEqual(url.origin, t.origin)
      const ok = await t.get(`/__gw/callback?code=abc&state=${url.searchParams.get('state')}`)
      assert.equal(ok.headers.get('location'), '/app/todos/')
    }
  } finally { t.close() }
})

test('bad callback returns a plain error without reflecting callback parameters', async () => {
  const t = await setup()
  try {
    const bad = await t.get('/__gw/callback?code=abc&state=nope')
    assert.equal(bad.status, 400)
    assert.match(bad.headers.get('content-type'), /text\/plain/)
    assert.equal(bad.headers.get('cache-control'), 'no-store')
    const text = await bad.text()
    assert.match(text, /페어링 실패/)
    assert.equal(text.includes('code=abc'), false)
    assert.equal(text.includes('state=nope'), false)
    assert.equal((await t.get('/auth/me')).status, 401)
  } finally { t.close() }
})
