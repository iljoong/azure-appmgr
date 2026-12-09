import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { pipeline } from 'node:stream'
import { gatewayUrl } from './pairing.mjs'

const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
const stripped = new Set(['cookie', 'authorization', 'origin', 'referer', 'host', 'x-gateway-dev-session', 'forwarded'])

const connectionTokens = headers => new Set(String(headers.connection ?? '').toLowerCase().split(',').map(token => token.trim()).filter(Boolean))

function requestHeaders(req, credential) {
  const drop = connectionTokens(req.headers)
  const headers = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (hopByHop.has(name) || drop.has(name) || stripped.has(name) || name.startsWith('x-forwarded-')) continue
    headers[name] = value
  }
  headers['x-gateway-dev-session'] = credential
  return headers
}

function responseHeaders(upstream) {
  const drop = connectionTokens(upstream.headers)
  const headers = {}
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (hopByHop.has(name) || drop.has(name) || name === 'set-cookie') continue
    headers[name] = value
  }
  headers['cache-control'] ??= 'private, no-store'
  return headers
}

function fail(res) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ code: 'UPSTREAM_UNAVAILABLE' }))
}

// Streams the request to the Gateway; a 401 is buffered so DEV_SESSION_INVALID can be detected.
export function proxyToGateway(req, res, { gateway, credential, onInvalidSession, timeoutMs = 30_000 }) {
  const url = gatewayUrl(gateway, new URL(req.url, 'http://localhost').pathname)
  url.search = new URL(req.url, 'http://localhost').search
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest
  const upstream = send(url, { method: req.method, headers: requestHeaders(req, credential) })
  const timer = setTimeout(() => upstream.destroy(new Error('upstream timeout')), timeoutMs)
  let settled = false

  upstream.on('error', () => {
    clearTimeout(timer)
    if (!settled) {
      settled = true
      fail(res)
    }
  })
  upstream.on('response', response => {
    clearTimeout(timer)
    settled = true
    if (response.statusCode !== 401) {
      res.writeHead(response.statusCode ?? 502, responseHeaders(response))
      pipeline(response, res, () => {})
      return
    }
    const chunks = []
    response.on('data', chunk => chunks.push(chunk))
    response.on('error', () => fail(res))
    response.on('end', () => {
      const body = Buffer.concat(chunks)
      let code
      try { code = JSON.parse(body.toString('utf8'))?.code } catch { /* not JSON */ }
      if (code === 'DEV_SESSION_INVALID' && onInvalidSession()) return
      res.writeHead(401, responseHeaders(response))
      res.end(body)
    })
  })
  res.on('close', () => {
    clearTimeout(timer)
    if (!res.writableFinished) upstream.destroy()
  })
  pipeline(req, upstream, () => {})
}
