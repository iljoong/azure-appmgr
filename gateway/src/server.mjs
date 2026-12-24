import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { handleAdmin } from './admin.mjs'
import { handleMemberDirectory } from './member-directory.mjs'
import { developerRoute, handleDeveloper } from './developer.mjs'
import { permitsDelegated } from './management-policy.mjs'
import { safeReturnTo } from './auth.mjs'
import { handlePairing } from './pairing.mjs'
import { isAssetRequest, parseAppPath, proxyRequest } from './proxy.mjs'
import { canAccess, canDevelop, canManageDevApp, isManagedApp, projectDevelopment } from './registry/registry.mjs'
import { isRegistryName } from './registry/validate.mjs'
import { clearCookie, cookieName, loginBindingCookie, readCookie, sessionCookie } from './sessions.mjs'
import { homePage } from './ui.mjs'

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS'])

function revisionRoute(app, preview, suffix, assets = false) {
  const release = app.release
  const routing = release?.routing
  if (routing === undefined) return
  if (!routing || !Number.isSafeInteger(routing.version) || routing.version < 1 ||
      !release.generation || routing.generation !== release.generation) return null
  const revision = preview ? release.stageRevision : release.prodRevision
  if (!['legacy', 'revision'].includes(routing.mode) || typeof revision !== 'string' ||
      !revision.startsWith(`${app.app}--`) || !/^[a-z0-9-]+$/.test(revision) || revision.length > 64) return null
  const route = { revision, mode: routing.mode, generation: routing.generation, version: routing.version }
  const host = app.staticUpstream?.hostname
  const domain = host?.slice(host.indexOf('.'))
  if (!suffix || !domain?.startsWith('.internal.') ||
      !host.endsWith(`.${suffix.replace(/^\./, '')}`) ||
      !(host === app.app + domain || (preview && host === `${app.app}---stage${domain}`)))
    return routing.mode === 'legacy' ? route : null
  if (routing.mode === 'revision') route.target = new URL(`https://${revision}${domain}`)
  const history = release.assetHistory?.[preview ? 'stage' : 'prod']
  if (assets && Array.isArray(history) && history.length <= 8) {
    const now = Date.now()
    const candidates = new Map()
    for (const entry of history) {
      const name = entry?.revision
      if (typeof name !== 'string' || !name.startsWith(`${app.app}--`) || name.length > 64 ||
          !/^[a-z0-9][a-z0-9-]*$/.test(name.slice(app.app.length + 2)) || name === revision ||
          !Number.isSafeInteger(entry.expiresAt) || entry.expiresAt <= now || entry.expiresAt > now + 600_000) continue
      candidates.set(name, { target: new URL(`https://${name}${domain}`), expiresAt: entry.expiresAt })
    }
    route.assetRevisions = [...candidates.keys()]
    route.assetTargets = [...candidates.values()]
  }
  return route
}
const uiAssets = new Map([
  ['/member-picker.js', { file: new URL('../public/member-picker.js', import.meta.url), type: 'text/javascript' }],
  ['/member-directory.js', { file: new URL('../public/member-directory.js', import.meta.url), type: 'text/javascript' }],
  ['/gateway.css', { file: new URL('../public/gateway.css', import.meta.url), type: 'text/css' }],
  ['/gateway.js', { file: new URL('../public/gateway.js', import.meta.url), type: 'text/javascript' }],
])

function json(res, status, data, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(JSON.stringify(data))
}

function redirect(res, status, location, headers = {}) {
  res.writeHead(status, { Location: location, 'Cache-Control': 'no-store', ...headers })
  res.end()
}

function isNavigation(req) {
  if (req.headers['sec-fetch-mode'] === 'navigate') return true
  return req.method === 'GET' && String(req.headers.accept ?? '').includes('text/html')
}

const bindingPattern = /^[A-Za-z0-9_-]{43}$/

function sameBinding(expected, actual) {
  return typeof actual === 'string' && actual.length === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
}

function sameOrigin(req, publicOrigin) {
  const origin = req.headers.origin
  // A browser serializes Origin as the literal string "null" for non-CORS POSTs
  // from pages sent with Referrer-Policy: no-referrer (e.g. our own HTML forms).
  // Treat that as "no usable origin" and fall back to Sec-Fetch-Site instead of
  // rejecting legitimate same-origin form submissions.
  if (origin && origin !== 'null') return origin === publicOrigin.origin
  return req.headers['sec-fetch-site'] === 'same-origin'
}

const devHeader = 'x-gateway-dev-session'
const interactionGraceMs = 2 * 60 * 1000
const maxApiBodyBytes = 1_048_576

export function resolveCaller(req, { sessions, devSessions, cookieName }) {
  const devToken = req.headers[devHeader]
  if (devToken !== undefined) {
    const dev = devSessions?.get(String(devToken))
    const session = dev && sessions.get(dev.sessionId)
    return session ? { kind: 'dev', dev, session } : undefined
  }
  const session = sessions.get(readCookie(req.headers.cookie, cookieName))
  return session ? { kind: 'cookie', session } : undefined
}

export function createGatewayServer({ config, auth, sessions, devSessions, registry, deployments, releaseId, verifyManagementToken, lookupMember, now = Date.now, log = message => console.warn(message) }) {
  const cookie = cookieName(config.secureCookies)
  // Browsers apply form-action to redirects after a form POST, so the logout
  // form must be allowed to follow /auth/logout's 303 to the Entra sign-out page.
  const formAction = `form-action 'self' ${new URL(auth.logoutUrl()).origin}`
  // Ties each login state to the browser that started it, so a callback URL cannot be replayed in another browser (login CSRF).
  const loginCookie = `${cookie}-login`

  const caller = req => resolveCaller(req, { sessions, devSessions, cookieName: cookie })

  async function readApp(name) {
    if (deployments?.policySource === 'registry' || deployments?.autoPrepare || deployments?.managedApps?.has(name) ||
        (name.endsWith('-stage') && deployments?.managedApps?.has(name.slice(0, -6)))) {
      return registry.authoritative.getApp(name)
    }
    const app = await registry.getApp(name)
    return app?.release ? registry.authoritative.getApp(name) : app
  }

  async function readDevelopment(name) {
    const app = await readApp(name)
    if (!isManagedApp(app, deployments)) return app
    // A delete reservation may still be rejected. Deny access without treating it as a missing app.
    const dev = projectDevelopment(app)
    const stage = dev && { ...dev, managed: true, generation: app.release?.generation ?? app.etag,
      release: app.release, staticUpstream: app.release?.stageUpstream ? new URL(app.release.stageUpstream) : null }
    const route = stage && revisionRoute(stage, true, config.staticUpstreamSuffix)
    if (route === null || await deployments?.blocked?.(name, route)) return null
    return stage
  }

  // Dev sessions are re-checked on every request so registry changes take effect immediately.
  const stillDeveloping = (who, app) => {
    if (app === null) return false
    if (app && app.generation !== who.dev.generation) return false
    if (app?.enabled && canDevelop(app, who.dev.user)) return true
    if (app?.enabled) devSessions.revokeWhere(app.app, user => !canDevelop(app, user))
    else devSessions.revokeApp(who.dev.app)
    return false
  }

  // API requests return to the app root, not to a raw API URL.
  const loginResponse = (req, res, rawPath, returnTo = rawPath) => {
    const loginUrl = `/auth/login?returnTo=${encodeURIComponent(returnTo)}`
    if (isNavigation(req)) return redirect(res, 302, loginUrl)
    return json(res, 401, { code: 'AUTH_REQUIRED', loginUrl })
  }

  async function handleApp(req, res, pathname, search, retries = 2) {
    const match = parseAppPath(pathname)
    if (!match) return json(res, 404, { code: 'NOT_FOUND' })
    if (match.redirect) return redirect(res, 301, match.redirect + search)
    // Resolve the caller before any registry lookup so unknown and known apps look the same to anonymous users.
    const who = caller(req)
    if (req.headers[devHeader] !== undefined) {
      if (!who) return json(res, 401, { code: 'DEV_SESSION_INVALID' })
      if (match.kind !== 'api' || match.app !== who.dev.app) return json(res, 403, { code: 'DEV_SESSION_NOT_ALLOWED' })
    }
    if (!who) return loginResponse(req, res, pathname + search, match.kind === 'api' ? `/app/${match.app}/` : undefined)
    const { session } = who
    let app
    let preview = false
    try {
      app = who.kind === 'dev' ? await readDevelopment(match.app) : await readApp(match.app)
      if (!app && match.app.endsWith('-stage') && who.kind !== 'dev') {
        const name = match.app.slice(0, -6)
        if (isRegistryName(name) && !name.endsWith('-stage')) {
          const row = await registry.authoritative.getApp(name)
          const dev = projectDevelopment(row)
          if (dev && row.release?.stageUpstream) {
            preview = true
            app = { ...dev, release: row.release, staticUpstream: new URL(row.release.stageUpstream) }
          }
        }
      }
    } catch (error) {
      if (error?.code === 'REGISTRY_UNAVAILABLE') return json(res, 503, { code: 'REGISTRY_UNAVAILABLE' })
      throw error
    }
    const route = app && revisionRoute(app, preview || who.kind === 'dev', config.staticUpstreamSuffix,
      !!deployments?.enter && match.kind === 'static' && isAssetRequest(req, match.rest))
    if (app && (preview || isManagedApp(app, deployments)) && await deployments?.blocked?.(app.app, route))
      return json(res, 503, { code: 'DEPLOYMENT_ACTIVE' })
    if (who.kind === 'dev') {
      if (!stillDeveloping(who, app)) return json(res, 401, { code: 'DEV_SESSION_INVALID' })
    } else {
      if (!app || !app.enabled) return json(res, 404, { code: 'NOT_FOUND' })
      if (!preview && app.stage === 'dev' && isManagedApp(app, deployments)) return json(res, 404, { code: 'NOT_FOUND' })
      if (!(preview ? canManageDevApp : canAccess)(app, session.user)) return json(res, 403, { code: 'APP_FORBIDDEN' })
      if (!safeMethods.has(req.method) && !sameOrigin(req, config.publicOrigin)) return json(res, 403, { code: 'ORIGIN_NOT_ALLOWED' })
    }

    if (route === null) return json(res, 503, { code: 'ROUTING_UNAVAILABLE' })
    const forward = async options => {
      if (!deployments?.enter || !(preview || app.managed || isManagedApp(app, deployments))) return proxyRequest(req, res, options)
      const leave = await deployments.enter(app.app, () => res.destroy(), route)
      if (!leave) return json(res, 503, { code: 'DEPLOYMENT_ACTIVE' })
      try {
        const current = await registry.authoritative.getApp(app.app)
        if (!leave.valid() || !current || !app.etag) return json(res, 503, { code: 'DEPLOYMENT_ACTIVE' })
        if (current.etag !== app.etag) {
          if (retries && (route || current.release?.routing)) return handleApp(req, res, pathname, search, retries - 1)
          return json(res, 503, { code: 'DEPLOYMENT_ACTIVE' })
        }
        if (!res.destroyed) await proxyRequest(req, res, { ...options, assetTargets: route?.assetTargets })
      } finally {
        await leave().catch(() => log('deployment: request drain cleanup failed'))
      }
    }

    if (match.kind === 'static') {
      if (!app.staticUpstream) return json(res, 503, { code: 'APP_NOT_DEPLOYED' })
      return forward({
        target: route?.target ?? app.staticUpstream,
        previewApp: preview ? app.app : undefined,
        rest: match.rest,
        search,
        forwarded: { prefix: `/app/${match.app}`, publicOrigin: config.publicOrigin },
      })
    }

    if (!app.apis.includes(match.api)) return json(res, 403, { code: 'API_NOT_ALLOWED' })
    let api
    try {
      api = await registry.getApi(match.api)
    } catch (error) {
      if (error?.code === 'REGISTRY_UNAVAILABLE') return json(res, 503, { code: 'REGISTRY_UNAVAILABLE' })
      throw error
    }
    if (!api) return json(res, 404, { code: 'NOT_FOUND' })
    if (api.operations && !api.operations.includes(`${req.method} ${match.rest}`)) return json(res, 403, { code: 'OPERATION_NOT_ALLOWED' })
    let token
    if (api.auth === 'managed-identity') {
      try {
        token = await auth.acquireAppToken(api.scopes)
      } catch (error) {
        log(`api ${api.name}: UPSTREAM_AUTH_UNAVAILABLE (${error?.reason ?? 'unknown'})`)
        return json(res, 502, { code: 'UPSTREAM_AUTH_UNAVAILABLE' })
      }
    } else {
      try {
        token = await auth.acquireToken(session, api.scopes)
      } catch (error) {
        if (error?.code === 'CONSENT_REQUIRED') return json(res, 403, { code: 'CONSENT_REQUIRED' })
        if (error?.code === 'AUTH_REQUIRED') {
          if (who.kind === 'dev') return json(res, 401, { code: 'DEV_SESSION_INVALID' })
          if (now() - session.loginAt < interactionGraceMs) return json(res, 403, { code: 'AUTH_INTERACTION_REQUIRED' })
          return loginResponse(req, res, pathname + search, `/app/${match.app}/`)
        }
        return json(res, 502, { code: 'TOKEN_UNAVAILABLE' })
      }
    }
    return forward({
      target: who.kind === 'dev' || preview ? api.devUpstream ?? api.upstream : api.upstream,
      rest: match.rest,
      search,
      token,
      maxBodyBytes: maxApiBodyBytes,
      rewriteBase: `/app/${match.app}/api/${match.api}`,
    })
  }

  async function handleGw(req, res, pathname, search) {
    if (req.headers[devHeader] !== undefined) return json(res, 403, { code: 'DEV_SESSION_NOT_ALLOWED' })
    const route = developerRoute(req.method, pathname)
    if (req.headers.authorization !== undefined) {
      const unauthorized = () => json(res, 401, { code: 'INVALID_TOKEN' }, { 'WWW-Authenticate': 'Bearer' })
      if (!config.management?.enabled || readCookie(req.headers.cookie, cookie) !== undefined ||
          req.headersDistinct.authorization.length !== 1) return unauthorized()
      const match = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization)
      if (!match) return unauthorized()
      let principal
      try { principal = await verifyManagementToken(match[1]) } catch { return unauthorized() }
      const audit = { audit: 'registry', actor: principal.oid, clientId: principal.clientId, action: route?.id ?? 'unlisted' }
      const setTarget = name => { if (isRegistryName(name)) audit.target = name }
      setTarget(route?.name)
      res.once('finish', () => log(JSON.stringify({ ...audit, result: res.statusCode })))
      if (!permitsDelegated(principal, route?.id)) return json(res, 403, { code: 'MANAGEMENT_FORBIDDEN' })
      return handleDeveloper(req, res, route, { caller: { kind: 'bearer', principal }, registry, deployments, devSessions, config, setTarget })
    }
    const who = caller(req)
    if (!who) return route?.deployment ? json(res, 401, { code: 'AUTH_REQUIRED' }) : loginResponse(req, res, pathname + search)
    if (!safeMethods.has(req.method) && !sameOrigin(req, config.publicOrigin)) return json(res, 403, { code: 'ORIGIN_NOT_ALLOWED' })
    const context = { caller: who, registry, deployments, devSessions, config, formAction, log, lookupMember }
    if (pathname === '/gw/api/member-directory' || pathname.startsWith('/gw/api/member-directory/')) {
      return handleMemberDirectory(req, res, pathname, context)
    }
    return route ? handleDeveloper(req, res, route, context) : handleAdmin(req, res, pathname, context)
  }

  async function handleDev(req, res, pathname, search) {
    if (!devSessions) return json(res, 404, { code: 'NOT_FOUND' })
    const context = { registry: { getApp: readDevelopment }, devSessions, config, log }
    if (pathname === '/dev/pair') {
      if (req.headers[devHeader] !== undefined) return json(res, 403, { code: 'DEV_SESSION_NOT_ALLOWED' })
      if (req.method === 'POST' && !sameOrigin(req, config.publicOrigin)) return json(res, 403, { code: 'ORIGIN_NOT_ALLOWED' })
      return handlePairing(req, res, pathname, new URLSearchParams(search), { ...context, caller: caller(req) })
    }
    return handlePairing(req, res, pathname, new URLSearchParams(search), context)
  }

  async function homeApps(session) {
    if (!session) return { apps: [] }
    try {
      return { apps: (await registry.listApps()).filter(app => app.stage === 'live' && canAccess(app, session.user)) }
    } catch {
      return { apps: [], listError: true }
    }
  }

  async function handleAuth(req, res, pathname, query) {
    if (pathname === '/auth/login') {
      if (req.method !== 'GET') return json(res, 405, { code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET' })
      const existing = readCookie(req.headers.cookie, loginCookie)
      const binding = bindingPattern.test(existing ?? '') ? existing : randomBytes(32).toString('base64url')
      const returnTo = safeReturnTo(query.get('returnTo') ?? '/')
      const { url, pending } = await auth.beginLogin(returnTo)
      sessions.putPending({ ...pending, binding })
      return redirect(res, 302, url, { 'Set-Cookie': loginBindingCookie(loginCookie, binding, config.secureCookies) })
    }
    if (pathname === '/auth/callback') {
      if (req.method !== 'GET') return json(res, 405, { code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET' })
      const pending = sessions.takePending(query.get('state') ?? undefined)
      const loginFailed = reason => {
        log(`Login failed: ${reason}`)
        return json(res, 400, { code: 'LOGIN_FAILED' })
      }
      if (!pending) return loginFailed('unknown or expired state (login older than 10 minutes, gateway restarted, or callback replayed).')
      if (!sameBinding(pending.binding, readCookie(req.headers.cookie, loginCookie))) {
        return loginFailed(`login cookie missing or mismatched; open the gateway at GATEWAY_PUBLIC_ORIGIN (${config.publicOrigin.origin}) in the same browser.`)
      }
      let result
      try { result = await auth.completeLogin(query, pending) } catch (error) { return loginFailed(error?.reason ?? 'unexpected error') }
      sessions.destroy(readCookie(req.headers.cookie, cookie))
      const session = sessions.create(result)
      return redirect(res, 302, pending.returnTo, { 'Set-Cookie': sessionCookie(cookie, session.id, config.secureCookies) })
    }
    if (pathname === '/auth/logout') {
      if (req.method !== 'POST') return json(res, 405, { code: 'METHOD_NOT_ALLOWED' }, { Allow: 'POST' })
      if (!sameOrigin(req, config.publicOrigin)) return json(res, 403, { code: 'ORIGIN_NOT_ALLOWED' })
      const sessionId = readCookie(req.headers.cookie, cookie)
      sessions.destroy(sessionId)
      devSessions?.revokeSession(sessionId)
      return redirect(res, 303, auth.logoutUrl(), { 'Set-Cookie': clearCookie(cookie, config.secureCookies) })
    }
    if (pathname === '/auth/me') {
      if (req.method !== 'GET') return json(res, 405, { code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET' })
      const who = caller(req)
      if (!who) return json(res, 401, { code: req.headers[devHeader] === undefined ? 'AUTH_REQUIRED' : 'DEV_SESSION_INVALID' })
      if (who.kind === 'dev') {
        let app
        try {
          app = await readDevelopment(who.dev.app)
        } catch (error) {
          if (error?.code === 'REGISTRY_UNAVAILABLE') return json(res, 503, { code: 'REGISTRY_UNAVAILABLE' })
          throw error
        }
        if (!stillDeveloping(who, app)) return json(res, 401, { code: 'DEV_SESSION_INVALID' })
      }
      const { name, username, roles } = who.session.user
      return json(res, 200, { name, username, roles })
    }
    return json(res, 404, { code: 'NOT_FOUND' })
  }

  // Probe the registry without letting a slow store hold up the readiness probe.
  async function registryHealth() {
    const timeout = new Promise(resolve => { setTimeout(resolve, 2000).unref() })
    await Promise.race([registry.listApps().catch(() => {}), timeout])
    return registry.lastError() ? 'unavailable' : 'ok'
  }

  return createServer(async (req, res) => {
    try {
      const raw = req.url ?? ''
      if (!raw.startsWith('/')) return json(res, 400, { code: 'INVALID_PATH' })
      const queryIndex = raw.indexOf('?')
      const pathname = queryIndex === -1 ? raw : raw.slice(0, queryIndex)
      const search = queryIndex === -1 ? '' : raw.slice(queryIndex)
      if (pathname === '/app' || pathname.startsWith('/app/')) return await handleApp(req, res, pathname, search)
      const query = new URLSearchParams(search)
      if (pathname.startsWith('/auth/')) return await handleAuth(req, res, pathname, query)
      if (pathname.startsWith('/gw/')) return await handleGw(req, res, pathname, search)
      if (pathname.startsWith('/dev/')) return await handleDev(req, res, pathname, search)
      if (pathname === '/healthz') return json(res, 200, { status: 'ok', release: releaseId, registry: await registryHealth() })
      const asset = uiAssets.get(pathname)
      if (asset) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, HEAD' })
        const body = req.method === 'HEAD' ? undefined : await readFile(asset.file)
        res.writeHead(200, {
          'Content-Type': `${asset.type}; charset=utf-8`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        })
        return res.end(body)
      }
      if (pathname === '/') {
        if (!['GET', 'HEAD'].includes(req.method)) return json(res, 405, { code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, HEAD' })
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; ${formAction}; frame-ancestors 'none'`,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'same-origin',
        })
        const session = sessions.get(readCookie(req.headers.cookie, cookie))
        const { apps, listError } = await homeApps(session)
        return res.end(req.method === 'HEAD' ? undefined : homePage(session, apps, listError))
      }
      return json(res, 404, { code: 'NOT_FOUND' })
    } catch {
      if (!res.headersSent && !res.destroyed) json(res, 500, { code: 'INTERNAL_ERROR' })
      else res.destroy()
    }
  })
}
