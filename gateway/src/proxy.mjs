import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Transform, pipeline } from 'node:stream'

const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

function safePath(path) {
  return path.split('/').every(segment => {
    let decoded
    try { decoded = decodeURIComponent(segment) } catch { return false }
    return decoded !== '.' && decoded !== '..' && !decoded.includes('\\') && !decoded.includes('/')
  })
}

export function parseAppPath(pathname) {
  const match = /^\/app\/([^/]+)(\/.*)?$/.exec(pathname)
  if (!match || !safePath(match[1])) return undefined
  const app = match[1]
  const rest = match[2]
  if (rest === undefined) return { app, redirect: `/app/${app}/` }
  if (!safePath(rest)) return undefined
  const api = /^\/api(?:\/([^/]*)(\/.*)?)?$/.exec(rest)
  if (!api) return { app, kind: 'static', rest: pathname }
  if (!api[1]) return undefined
  return { app, kind: 'api', api: decodeURIComponent(api[1]), rest: api[2] ?? '/' }
}
function connectionTokens(headers) {
  return new Set(String(headers.connection ?? '').toLowerCase().split(',').map(token => token.trim()).filter(Boolean))
}



function requestHeaders(req, { token, forwarded }) {
  const drop = connectionTokens(req.headers)
  const headers = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (hopByHop.has(name) || drop.has(name) || name === 'cookie' || name === 'authorization' || name === 'api-key' || name === 'host'
      || name === 'x-gateway-dev-session' || name === 'forwarded' || name.startsWith('x-forwarded-')) continue
    headers[name] = value
  }
  if (token) headers.authorization = `Bearer ${token}`
  if (forwarded) {
    headers['x-forwarded-prefix'] = forwarded.prefix
    headers['x-forwarded-host'] = forwarded.publicOrigin.host
    headers['x-forwarded-proto'] = forwarded.publicOrigin.protocol.slice(0, -1)
  }
  return headers
}

function rewriteLocation(location, target, rewriteBase, previewApp) {
  if (!previewApp && rewriteBase === undefined && location.startsWith('/') && !location.startsWith('//')) return location
  let url
  try { url = new URL(location, target) } catch { return undefined }
  if (url.origin !== target.origin) return undefined
  if (previewApp) {
    const prefix = `/app/${previewApp}`
    const path = url.pathname.replace(new RegExp(`^${prefix}(?:-stage)?(?=/|$)`), '')
    return `${prefix}-stage${path || '/'}${url.search}${url.hash}`
  }
  if (rewriteBase === undefined) return url.pathname + url.search + url.hash
  const base = target.pathname.replace(/\/$/, '')
  const path = base && url.pathname.startsWith(`${base}/`) ? url.pathname.slice(base.length) : url.pathname
  return rewriteBase + path + url.search + url.hash
}

function responseHeaders(upstream, target, rewriteBase, previewApp) {
  const drop = connectionTokens(upstream.headers)
  const headers = {}
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (hopByHop.has(name) || drop.has(name) || name === 'set-cookie') continue
    headers[name] = value
  }
  if (headers.location !== undefined) {
    const location = rewriteLocation(String(headers.location), target, rewriteBase, previewApp)
    if (location === undefined) delete headers.location
    else headers.location = location
  }
  if (previewApp || !headers['cache-control']) headers['cache-control'] = 'private, no-store'
  return headers
}

function errorResponse(res, status, code) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
  res.end(JSON.stringify({ code }))
}

function limitBytes(maxBodyBytes) {
  let total = 0
  return new Transform({
    transform(chunk, encoding, callback) {
      total += chunk.length
      if (total > maxBodyBytes) callback(Object.assign(new Error('request body too large'), { code: 'REQUEST_TOO_LARGE' }))
      else callback(null, chunk)
    },
  })
}

export function isAssetRequest(req, rest) {
  return req.method === 'GET' && !req.headers['transfer-encoding'] &&
    (req.headers['content-length'] === undefined || req.headers['content-length'] === '0') &&
    /^\/app\/[a-z0-9-]+\/assets\/[\w.-]+-[\w-]{8,}\.(js|css)$/.test(rest)
}

function findAsset(res, url, options, candidates, deadline) {
  if (res.destroyed || Date.now() >= deadline) return
  const mime = url.pathname.endsWith('.css') ? /^text\/css(?:\s*;|$)/i : /^(?:application|text)\/(?:javascript|ecmascript)(?:\s*;|$)/i
  return new Promise(resolve => {
    const pending = new Set()
    const finish = result => {
      clearTimeout(timer)
      res.off('close', finish)
      for (const request of pending) request.destroy()
      pending.clear()
      resolve(result)
    }
    const timer = setTimeout(finish, deadline - Date.now())
    res.once('close', finish)
    // The history window admits at most eight revisions. Give each the remaining primary budget.
    for (const { target, expiresAt } of candidates.slice(0, 8)) {
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) continue
      let request
      try {
        const candidate = new URL(url.pathname + url.search, target)
        const send = candidate.protocol === 'https:' ? httpsRequest : httpRequest
        request = send(candidate, options)
      } catch { continue }
      pending.add(request)
      const miss = () => {
        if (pending.delete(request) && !pending.size) finish()
      }
      request.on('error', miss).once('close', miss).once('response', response => {
        response.on('error', () => response.destroy())
        if (pending.has(request) && response.statusCode === 200 && mime.test(response.headers['content-type'])) {
          pending.delete(request)
          finish(response)
        } else {
          response.destroy()
          miss()
        }
      }).end()
    }
    if (!pending.size) finish()
  })
}

export function proxyRequest(req, res, { target, rest, search, token, forwarded, maxBodyBytes, timeoutMs = 30_000, rewriteBase, previewApp, assetTargets }) {
  return new Promise(resolve => {
    if (maxBodyBytes !== undefined && Number(req.headers['content-length']) > maxBodyBytes) {
      errorResponse(res, 413, 'REQUEST_TOO_LARGE')
      resolve()
      return
    }
    const url = new URL(target)
    url.pathname = target.pathname.replace(/\/$/, '') + rest
    url.search = search
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    let settled = false
    const options = { method: req.method, headers: requestHeaders(req, { token, forwarded }) }
    const deadline = Date.now() + timeoutMs
    const upstream = send(url, options)
    const timer = setTimeout(() => upstream.destroy(new Error('upstream timeout')), timeoutMs)

    const fail = error => {
      clearTimeout(timer)
      if (settled || res.destroyed) return
      settled = true
      if (error?.code === 'REQUEST_TOO_LARGE') errorResponse(res, 413, 'REQUEST_TOO_LARGE')
      else errorResponse(res, 502, 'UPSTREAM_UNAVAILABLE')
    }

    const respond = response => {
      clearTimeout(timer)
      if (settled || res.destroyed) {
        response.destroy()
        return
      }
      settled = true
      res.writeHead(response.statusCode ?? 502, responseHeaders(response, previewApp ? url : target, rewriteBase, previewApp))
      // SSE upstreams may send headers long before the first event; pass them on immediately.
      if (String(response.headers['content-type'] ?? '').toLowerCase().startsWith('text/event-stream')) res.flushHeaders()
      pipeline(response, res, () => {})
    }
    upstream.on('error', fail)
    upstream.on('response', async response => {
      if (!settled && !token && rewriteBase === undefined && assetTargets?.length && isAssetRequest(req, rest) &&
          (response.statusCode === 404 || (response.statusCode === 200 && /^text\/html/i.test(response.headers['content-type'])))) {
        clearTimeout(timer)
        // Keep the original response paused so failed lookups cannot replace it.
        response.on('error', fail)
        const asset = await findAsset(res, url, options, assetTargets, deadline)
        if (asset) {
          response.destroy()
          return respond(asset)
        }
      }
      respond(response)
    })
    res.on('close', () => {
      clearTimeout(timer)
      if (!res.writableFinished) upstream.destroy()
      resolve()
    })
    const body = maxBodyBytes === undefined ? [req, upstream] : [req, limitBytes(maxBodyBytes), upstream]
    pipeline(...body, error => { if (error) fail(error) })
  })
}
