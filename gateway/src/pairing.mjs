import { pairConsentPage, pairErrorPage } from './pairing-page.mjs'
import { canDevelop } from './registry/registry.mjs'

const maxBodyBytes = 8 * 1024
const challengePattern = /^[A-Za-z0-9_-]{43}$/
const statePattern = /^[A-Za-z0-9_-]{16,128}$/
const portPattern = /^[0-9]{1,5}$/
const pageCsp = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', ...headers })
  res.end(body)
}

const json = (res, status, data) => send(res, status, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8' })
const notAllowed = (res, allow) => send(res, 405, JSON.stringify({ code: 'METHOD_NOT_ALLOWED' }), { 'Content-Type': 'application/json; charset=utf-8', Allow: allow })
const html = (res, status, body, csp = pageCsp) => send(res, status, body, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp })
const errorPage = (res, status, page) => html(res, status, pairErrorPage(page))

function portRange(ports) {
  const sorted = [...ports].sort((a, b) => a - b)
  return sorted.length ? sorted.length === 1 ? String(sorted[0]) : `${sorted[0]}–${sorted.at(-1)}` : '없음'
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBodyBytes) throw new Error('body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function handleToken(req, res, { devSessions, log }) {
  if (req.method !== 'POST') return notAllowed(res, 'POST')
  const failed = reason => {
    log(`Dev pairing failed: ${reason}`)
    return json(res, 400, { code: 'PAIRING_FAILED' })
  }
  let body
  try {
    if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return failed('unsupported content type')
    body = JSON.parse(await readBody(req))
  } catch {
    return failed('unreadable body')
  }
  if (body === null || typeof body !== 'object' || typeof body.code !== 'string' || typeof body.verifier !== 'string') return failed('malformed request')
  const result = devSessions.redeem(body.code, body.verifier)
  if (!result) return failed('code unknown, expired, replayed or verifier mismatch')
  const { credential, app, expiresAt } = result
  return json(res, 200, { credential, app, expiresAt })
}

async function readPairParams(req, query) {
  if (req.method !== 'POST') return query
  try {
    return new URLSearchParams(await readBody(req))
  } catch {
    return new URLSearchParams()
  }
}

async function handlePair(req, res, query, { caller, registry, devSessions, config }) {
  if (req.method !== 'GET' && req.method !== 'POST') return notAllowed(res, 'GET, POST')
  if (!caller) {
    if (req.method === 'POST') return json(res, 401, { code: 'AUTH_REQUIRED' })
    res.writeHead(302, { Location: `/auth/login?returnTo=${encodeURIComponent(req.url)}`, 'Cache-Control': 'no-store' })
    return res.end()
  }
  const params = await readPairParams(req, query)
  const name = params.get('app') ?? ''
  const port = params.get('port') ?? ''
  const challenge = params.get('challenge') ?? ''
  const state = params.get('state') ?? ''
  let app
  try {
    app = await registry.getApp(name)
  } catch (error) {
    if (error?.code === 'REGISTRY_UNAVAILABLE') {
      return errorPage(res, 503, { code: 'REGISTRY_UNAVAILABLE', heading: '잠시 후 다시 시도하세요', message: '게이트웨이가 앱 레지스트리를 읽지 못했습니다.', hint: '잠시 뒤 로컬 앱 주소를 새로고침해 연결을 다시 시작하세요.' })
    }
    throw error
  }
  if (!app || !app.enabled) {
    return errorPage(res, 404, { code: 'NOT_FOUND', heading: '앱을 찾을 수 없습니다', message: '등록되지 않았거나 비활성화된 앱입니다.', hint: '개발 서버 설정의 앱 ID가 게이트웨이에 등록된 앱 ID와 같은지 확인하세요.', details: [['앱 ID', name]] })
  }
  const { user, id: sessionId } = caller.session
  if (!canDevelop(app, user)) {
    return errorPage(res, 403, { code: 'DEV_ACCESS_DENIED', heading: '이 앱의 개발 권한이 없습니다', message: `${app.displayName} 앱의 멤버가 아니어서 로컬 개발 서버를 연결할 수 없습니다.`, hint: '앱 멤버(개발자 페이지 또는 관리자)에 내 계정을 추가해 달라고 요청한 뒤 다시 시도하세요.', details: [['앱 ID', app.app], ['계정', user.username ?? user.oid ?? '']] })
  }
  if (!portPattern.test(port) || !config.devPorts.has(Number(port))) {
    return errorPage(res, 400, { code: 'INVALID_PORT', heading: '허용되지 않은 포트입니다', message: `localhost:${port} 개발 서버는 게이트웨이에 연결할 수 없습니다.`, hint: '게이트웨이가 허용한 포트 범위 안에서 개발 서버를 실행하세요.', details: [['요청 포트', port], ['허용 포트', portRange(config.devPorts)]] })
  }
  if (!challengePattern.test(challenge) || !statePattern.test(state)) {
    return errorPage(res, 400, { code: 'INVALID_PAIRING_REQUEST', heading: '연결 요청이 올바르지 않습니다', message: '연결 주소가 손상되었거나 일부 값이 빠졌습니다.', hint: '로컬 앱 주소를 다시 열어 연결을 처음부터 시작하세요.' })
  }

  if (req.method === 'GET') {
    const page = pairConsentPage({ app, port, username: user.username ?? user.oid ?? '', hidden: { app: name, port, challenge, state } })
    return html(res, 200, page, "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' http://localhost:*; frame-ancestors 'none'")
  }

  const code = devSessions.issueCode({ sessionId, app: app.app, user, challenge, generation: app.generation })
  const target = new URL(`http://localhost:${port}/__gw/callback`)
  target.searchParams.set('code', code)
  target.searchParams.set('state', state)
  return send(res, 302, undefined, { Location: target.href })
}

export async function handlePairing(req, res, pathname, query, context) {
  if (pathname === '/dev/token') return handleToken(req, res, context)
  if (pathname === '/dev/pair') return handlePair(req, res, query, context)
  return json(res, 404, { code: 'NOT_FOUND' })
}
