import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { test } from 'node:test'
import { parseAppPath, proxyRequest } from './proxy.mjs'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

const publicOrigin = new URL('https://gw.example.io')

// The front server dispatches like the gateway: parseAppPath, then static or api proxying.
async function withServers(upstreamHandler, run, { timeoutMs, maxBodyBytes, basePath = '', previewApp, assetTargets } = {}) {
  const upstream = createServer(upstreamHandler)
  const upstreamUrl = await listen(upstream)
  const target = new URL(upstreamUrl + basePath)
  const front = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://front')
    const parsed = parseAppPath(url.pathname)
    if (parsed.kind === 'api') {
      await proxyRequest(req, res, { target, rest: parsed.rest, search: url.search, token: 'tok', maxBodyBytes, timeoutMs, rewriteBase: `/app/${parsed.app}/api/${parsed.api}` })
    } else {
      await proxyRequest(req, res, { target, rest: parsed.rest, search: url.search, forwarded: { prefix: `/app/${parsed.app}`, publicOrigin }, maxBodyBytes, timeoutMs, previewApp, assetTargets })
    }
  })
  const frontUrl = await listen(front)
  try {
    await run(frontUrl)
  } finally {
    front.closeAllConnections()
    upstream.closeAllConnections()
    front.close()
    upstream.close()
  }
}

test('only a missing hashed GET asset can use the previous bundle, never an API or POST', async () => {
  const paths = []
  const old = createServer((req, res) => { paths.push(req.url); res.writeHead(200, { 'content-type': 'text/javascript' }); res.end('bundle') })
  const assetTarget = new URL(await listen(old))
  try {
    await withServers((req, res) => { res.writeHead(404); res.end() }, async front => {
      const path = '/app/demo/assets/index-A1234bcD.js'
      assert.equal(await (await fetch(front + path)).text(), 'bundle')
      for (const [url, method] of [[path, 'POST'], ['/app/demo/main.js', 'GET'], ['/app/demo/api/a/assets/index-A1234bcD.js', 'GET']])
        assert.equal((await fetch(front + url, { method })).status, 404)
      assert.deepEqual(paths, [path])
    }, { assetTargets: [{ target: assetTarget, expiresAt: Date.now() + 60_000 }] })
  } finally { old.close() }
})

test('asset search skips HTML and failed candidates, preserving the current response on exhaustion', async t => {
  const paths = []
  const servers = [
    createServer((req, res) => res.destroy()),
    createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('old page') }),
    createServer((req, res) => {
      paths.push(req.url)
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
      res.end('old css')
    }),
  ]
  t.after(() => servers.forEach(server => server.close()))
  const assetTargets = await Promise.all(servers.map(async server => ({ target: new URL(await listen(server)), expiresAt: Date.now() + 60_000 })))
  await withServers((req, res) => { res.writeHead(404); res.end('missing') }, async front => {
    const base = '/app/demo-stage/assets/app-12345678'
    assert.equal(await (await fetch(front + base + '.css?v=1')).text(), 'old css')
    const miss = await fetch(front + base + '.js')
    assert.equal(miss.status, 404)
    assert.equal(await miss.text(), 'missing')
    assetTargets.at(-1).expiresAt = Date.now()
    assert.equal((await fetch(front + base + '.css')).status, 404)
    assert.deepEqual(paths, [base + '.css?v=1', base + '.js'])
  }, { assetTargets })
})

test('a cold eighth candidate wins concurrently and cancels stalled lookups', async t => {
  let stalled = 0
  const slow = createServer((req, res) => { stalled++; res.on('close', () => stalled--) })
  const old = createServer((req, res) => setTimeout(() => {
    res.writeHead(200, { 'content-type': 'text/javascript' })
    res.end('cold bundle')
  }, 650))
  t.after(() => { slow.closeAllConnections(); slow.close(); old.close() })
  const expiresAt = Date.now() + 60_000
  const assetTargets = Array(7).fill({ target: new URL(await listen(slow)), expiresAt })
  assetTargets.push({ target: new URL(await listen(old)), expiresAt })
  await withServers((req, res) => { res.writeHead(404); res.end('primary') }, async front => {
    const response = await fetch(front + '/app/demo/assets/main-12345678.js')
    assert.equal(await response.text(), 'cold bundle')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(stalled, 0)
  }, { assetTargets, timeoutMs: 1600 })
})

test('client disconnect cancels all outstanding asset requests', { timeout: 3000 }, async t => {
  const closed = []
  const started = Promise.withResolvers()
  const old = createServer((req, res) => {
    closed.push(once(res, 'close'))
    if (closed.length === 2) started.resolve()
  })
  t.after(() => { old.closeAllConnections(); old.close() })
  const candidate = { target: new URL(await listen(old)), expiresAt: Date.now() + 60_000 }
  await withServers((req, res) => { res.writeHead(404); res.end('missing') }, async front => {
    const client = request(front + '/app/demo/assets/main-12345678.js')
    client.on('error', () => {}).end()
    await started.promise
    client.destroy()
    await Promise.all(closed)
  }, { assetTargets: [candidate, candidate] })
})

test('a stalled fallback cannot replace or indefinitely delay the primary miss', async t => {
  let attempts = 0
  const stale = createServer(() => { attempts++ })
  const target = new URL(await listen(stale))
  t.after(() => { stale.closeAllConnections(); stale.close() })
  await withServers((req, res) => { res.writeHead(404); res.end('primary') }, async front => {
    const response = await fetch(front + '/app/demo/assets/main-12345678.js', { signal: AbortSignal.timeout(3000) })
    assert.equal(response.status, 404)
    assert.equal(await response.text(), 'primary')
    assert.equal(attempts, 1)
  }, { assetTargets: [{ target, expiresAt: Date.now() + 60_000 }], timeoutMs: 150 })
})

test('parses app paths', () => {
  assert.deepEqual(parseAppPath('/app/todos'), { app: 'todos', redirect: '/app/todos/' })
  assert.deepEqual(parseAppPath('/app/todos/api/todo/api/todos'), { app: 'todos', kind: 'api', api: 'todo', rest: '/api/todos' })
  assert.deepEqual(parseAppPath('/app/todos/api/todo'), { app: 'todos', kind: 'api', api: 'todo', rest: '/' })
  assert.deepEqual(parseAppPath('/app/todos/api/todo/'), { app: 'todos', kind: 'api', api: 'todo', rest: '/' })
  assert.equal(parseAppPath('/app/todos/api/'), undefined)
  assert.equal(parseAppPath('/app/todos/api'), undefined)
  assert.deepEqual(parseAppPath('/app/todos/x.js'), { app: 'todos', kind: 'static', rest: '/app/todos/x.js' })
  assert.deepEqual(parseAppPath('/app/todos/'), { app: 'todos', kind: 'static', rest: '/app/todos/' })
  assert.deepEqual(parseAppPath('/app/todos/apix/y'), { app: 'todos', kind: 'static', rest: '/app/todos/apix/y' })
  for (const path of ['/app/', '/other', '/app//x']) assert.equal(parseAppPath(path), undefined, path)
})

test('rejects encoded traversal in api and static paths', () => {
  for (const path of ['/app/todos/api/todo/..%2F..%2Fgw', '/app/todos/%2e%2e/', '/app/todos/api/todo/a%5Cb', '/app/todos/api/%2e%2e/x',
    '/app/todos/../admin', '/app/todos/./x', '/app/todos/%zz', '/app/todos/a%2Fb', '/app/todos/api/todo/./x']) {
    assert.equal(parseAppPath(path), undefined, path)
  }
})

test('static proxy strips credentials', async () => {
  let seen
  await withServers((req, res) => {
    seen = { url: req.url, headers: req.headers }
    res.setHeader('set-cookie', 'upstream=1')
    res.setHeader('connection', 'x-secret')
    res.setHeader('x-secret', 'v')
    res.end('ok')
  }, async front => {
    const response = await fetch(`${front}/app/todos/index.html?x=1`, {
      headers: { authorization: 'Bearer forged', cookie: 'gw=abc', 'x-gateway-dev-session': 'sess', 'x-forwarded-host': 'evil.example' },
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.equal(response.headers.get('x-secret'), null)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
  })
  assert.equal(seen.url, '/app/todos/index.html?x=1')
  assert.equal(seen.headers.authorization, undefined)
  assert.equal(seen.headers.cookie, undefined)
  assert.equal(seen.headers['x-gateway-dev-session'], undefined)
  assert.equal(seen.headers['x-forwarded-prefix'], '/app/todos')
  assert.equal(seen.headers['x-forwarded-host'], 'gw.example.io')
  assert.equal(seen.headers['x-forwarded-proto'], 'https')
})

test('api proxy injects bearer only', async () => {
  let seen
  await withServers(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    seen = { url: req.url, method: req.method, headers: req.headers, body }
    res.end('{}')
  }, async front => {
    const response = await fetch(`${front}/app/todos/api/todo/api/todos?x=1`, {
      method: 'POST',
      headers: { authorization: 'Bearer forged', 'api-key': 'client-key', cookie: 'gw=abc', 'x-gateway-dev-session': 'sess', 'x-forwarded-host': 'evil.example', 'content-type': 'application/json' },
      body: '{"a":1}',
    })
    assert.equal(response.status, 200)
  }, { basePath: '/base' })
  assert.equal(seen.url, '/base/api/todos?x=1')
  assert.equal(seen.method, 'POST')
  assert.equal(seen.body, '{"a":1}')
  assert.equal(seen.headers.authorization, 'Bearer tok')
  assert.equal(seen.headers['api-key'], undefined)
  assert.equal(seen.headers.cookie, undefined)
  assert.equal(seen.headers['x-gateway-dev-session'], undefined)
  for (const name of Object.keys(seen.headers)) assert.ok(!name.startsWith('x-forwarded-'), name)
})

test('flushes event-stream headers before the first event', async () => {
  let finish
  await withServers((req, res) => {
    req.resume()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders()
    finish = () => res.end('event: response.completed\ndata: {}\n\n')
  }, async front => {
    // Headers must arrive while the upstream is still silent; without a flush this fetch times out.
    const response = await fetch(`${front}/app/chat/api/openai/responses`, { method: 'POST', body: '{}', signal: AbortSignal.timeout(2_000) })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'text/event-stream')
    finish()
    assert.equal(await response.text(), 'event: response.completed\ndata: {}\n\n')
  })
})

test('enforces body limit by content-length and by chunked bytes', async () => {
  let upstreamRequests = 0
  await withServers((req, res) => {
    upstreamRequests++
    req.resume()
    req.on('end', () => res.end('ok'))
  }, async front => {
    const declared = await fetch(`${front}/app/todos/api/todo/x`, { method: 'POST', body: '12345678901' })
    assert.equal(declared.status, 413)
    assert.deepEqual(await declared.json(), { code: 'REQUEST_TOO_LARGE' })
    assert.equal(upstreamRequests, 0)

    const chunked = await new Promise((resolve, reject) => {
      const client = request(`${front}/app/todos/api/todo/x`, { method: 'POST' }, res => {
        let body = ''
        res.on('data', chunk => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode, body }))
      })
      client.on('error', reject)
      client.write('123456')
      setTimeout(() => client.end('789012'), 30)
    })
    assert.equal(chunked.status, 413)
    assert.deepEqual(JSON.parse(chunked.body), { code: 'REQUEST_TOO_LARGE' })

    const ok = await fetch(`${front}/app/todos/api/todo/x`, { method: 'POST', body: '1234567890' })
    assert.equal(ok.status, 200)
  }, { maxBodyBytes: 10 })
})

test('rewrites static redirects only for same-origin absolute urls', async () => {
  await withServers((req, res) => {
    const locations = { '/app/todos/a': '/app/todos/next?q=1', '/app/todos/b': 'https://other.example/', '/app/todos/c': `http://${req.headers.host}/app/todos/abs?z=1#h` }
    res.writeHead(302, { location: locations[req.url], 'cache-control': 'no-cache' })
    res.end()
  }, async front => {
    const get = path => fetch(`${front}/app/todos${path}`, { redirect: 'manual' })
    const a = await get('/a')
    assert.equal(a.headers.get('location'), '/app/todos/next?q=1')
    assert.equal(a.headers.get('cache-control'), 'no-cache')
    assert.equal((await get('/b')).headers.get('location'), null)
    assert.equal((await get('/c')).headers.get('location'), '/app/todos/abs?z=1#h')
  })
})

test('STAGE retains its alias on static requests and redirects, including relative locations', async () => {
  await withServers((req, res) => {
    const locations = {
      '/app/orders-stage/path/one': '/app/orders/next?q=1#part',
      '/app/orders-stage/path/two': '/app/orders-stage/next',
      '/app/orders-stage/path/three': 'next',
    }
    res.writeHead(302, { location: locations[req.url] ?? '/missing' })
    res.end()
  }, async front => {
    const get = async name => (await fetch(`${front}/app/orders-stage/path/${name}`, { redirect: 'manual' })).headers.get('location')
    assert.equal(await get('one'), '/app/orders-stage/next?q=1#part')
    assert.equal(await get('two'), '/app/orders-stage/next')
    assert.equal(await get('three'), '/app/orders-stage/path/next')
  }, { previewApp: 'orders' })
})

test('maps api redirects from the upstream path into the api prefix', async () => {
  await withServers((req, res) => {
    const locations = { '/base/a': '/base/next?q=1', '/base/b': 'https://other.example/', '/base/c': `http://${req.headers.host}/base/abs`, '/base/d': '//evil.example/x' }
    res.writeHead(302, { location: locations[req.url] })
    res.end()
  }, async front => {
    const get = path => fetch(`${front}/app/todos/api/todo${path}`, { redirect: 'manual' })
    assert.equal((await get('/a')).headers.get('location'), '/app/todos/api/todo/next?q=1')
    assert.equal((await get('/b')).headers.get('location'), null)
    assert.equal((await get('/c')).headers.get('location'), '/app/todos/api/todo/abs')
    assert.equal((await get('/d')).headers.get('location'), null)
  }, { basePath: '/base' })
})

test('returns 502 when the upstream refuses connections', async () => {
  const dead = createServer()
  const deadUrl = await listen(dead)
  dead.close()
  const front = createServer((req, res) => {
    proxyRequest(req, res, { target: new URL(deadUrl), rest: '/', search: '', token: 't' })
  })
  const frontUrl = await listen(front)
  try {
    const response = await fetch(`${frontUrl}/app/todos/api/todo/`)
    assert.equal(response.status, 502)
    assert.deepEqual(await response.json(), { code: 'UPSTREAM_UNAVAILABLE' })
  } finally {
    front.close()
  }
})

test('returns 502 when the upstream is slower than timeoutMs', async () => {
  await withServers(() => {}, async front => {
    const response = await fetch(`${front}/app/todos/slow`)
    assert.equal(response.status, 502)
    assert.deepEqual(await response.json(), { code: 'UPSTREAM_UNAVAILABLE' })
  }, { timeoutMs: 50 })
})

test('aborts the upstream request when the client disconnects', async () => {
  let upstreamClosed
  const closed = new Promise(resolve => { upstreamClosed = resolve })
  await withServers((req, res) => {
    res.on('close', upstreamClosed)
  }, async front => {
    const client = request(`${front}/app/todos/hang`)
    client.on('error', () => {})
    client.end()
    setTimeout(() => client.destroy(), 50)
    await closed
  })
})
