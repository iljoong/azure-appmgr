import { createPairing } from './src/pairing.mjs'
import { proxyToGateway } from './src/proxy.mjs'

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

function parseGateway(gateway) {
  if (typeof gateway !== 'string' || !gateway) throw new Error('gatewayDev: the "gateway" option is required')
  let url
  try { url = new URL(gateway) } catch { throw new Error('gatewayDev: "gateway" must be a valid URL') }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopbackHosts.has(url.hostname))) {
    throw new Error('gatewayDev: "gateway" must use https (http is allowed only for loopback)')
  }
  return url
}

export default function gatewayDev({ gateway, app } = {}) {
  if (typeof app !== 'string' || !app) throw new Error('gatewayDev: the "app" option is required')
  const base = `/app/${app}/`
  const apiPrefix = `${base}api/`

  const returnToOrBase = value => (typeof value === 'string' && value.startsWith(base) ? value : base)
  const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS'])
  const sameOrigin = (req, port) => {
    const host = req.headers.host
    const allowed = [`localhost:${port}`, `127.0.0.1:${port}`]
    if (!allowed.includes(host)) return false
    const origin = req.headers.origin
    if (origin !== undefined) return origin === `http://${host}`
    return req.headers['sec-fetch-site'] === 'same-origin'
  }
  const forbidden = res => {
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ code: 'ORIGIN_NOT_ALLOWED' }))
  }
  const authRequired = (res, referer) => {
    let returnTo = base
    try {
      const url = new URL(referer)
      returnTo = returnToOrBase(url.pathname + url.search)
    } catch { /* no usable referer */ }
    res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ code: 'AUTH_REQUIRED', loginUrl: `/__gw/pair?returnTo=${encodeURIComponent(returnTo)}` }))
  }

  return {
    name: 'gateway-dev',
    config(config, { command }) {
      const result = { base }
      if (command === 'serve') {
        parseGateway(gateway)
        result.server = { host: 'localhost', strictPort: true }
      }
      return result
    },
    configureServer(server) {
      const gatewayOrigin = parseGateway(gateway)
      const pairing = createPairing({ gateway: gatewayOrigin, app, port: () => server.config.server.port })
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url, 'http://localhost')
        const { pathname } = url

        if (req.method === 'GET' && pathname === '/__gw/callback') {
          try {
            const returnTo = await pairing.complete(Object.fromEntries(url.searchParams))
            res.writeHead(302, { location: returnToOrBase(returnTo), 'cache-control': 'no-store' })
            res.end()
          } catch {
            res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
            res.end('페어링 실패. 앱을 다시 열어 연결해 주세요.')
          }
          return
        }
        if (req.method === 'GET' && (pathname === '/auth/login' || pathname === '/__gw/pair')) {
          res.writeHead(302, { location: pairing.start(returnToOrBase(url.searchParams.get('returnTo'))), 'cache-control': 'no-store' })
          res.end()
          return
        }
        if (req.method === 'POST' && pathname === '/auth/logout') {
          if (!sameOrigin(req, server.config.server.port)) return forbidden(res)
          pairing.clear()
          res.writeHead(303, { location: base, 'cache-control': 'no-store' })
          res.end()
          return
        }
        if (pathname.startsWith(apiPrefix) || (req.method === 'GET' && pathname === '/auth/me')) {
          if (!safeMethods.has(req.method) && !sameOrigin(req, server.config.server.port)) return forbidden(res)
          const credential = pairing.credential()
          if (!credential) return authRequired(res, req.headers.referer)
          proxyToGateway(req, res, {
            gateway: gatewayOrigin,
            credential,
            onInvalidSession: () => {
              pairing.clear()
              authRequired(res, req.headers.referer)
              return true
            },
          })
          return
        }
        if (req.method === 'GET' && pathname.startsWith(base) && String(req.headers.accept ?? '').includes('text/html') && !pairing.credential()) {
          res.writeHead(302, { location: pairing.start(req.url), 'cache-control': 'no-store' })
          res.end()
          return
        }
        next()
      })
    },
  }
}
