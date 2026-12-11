const maxBodyBytes = 64 * 1024

export function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers })
  res.end(body)
}

export const json = (res, status, data, headers = {}) => send(res, status, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8', ...headers })
export const fail = (res, status, code, extra = {}) => json(res, status, { code, ...extra })
export const methodNotAllowed = (res, allow) => json(res, 405, { code: 'METHOD_NOT_ALLOWED' }, { Allow: allow })
export const pageCsp = formAction => `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; ${formAction}; frame-ancestors 'none'`

export const ifMatch = req => {
  const value = req.headers['if-match']
  const etag = typeof value === 'string' ? value.trim() : ''
  return etag && etag !== '*' ? etag : undefined
}

export async function readJson(req) {
  if (String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/json') throw Object.assign(new Error('type'), { status: 415, expose: true, code: 'UNSUPPORTED_MEDIA_TYPE' })
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBodyBytes) throw Object.assign(new Error('size'), { status: 413, expose: true, code: 'BODY_TOO_LARGE' })
    chunks.push(chunk)
  }
  let body
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('json'), { status: 400, expose: true, code: 'INVALID_JSON' })
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw Object.assign(new Error('json'), { status: 400, expose: true, code: 'INVALID_JSON' })
  return body
}

export function handleError(res, error) {
  if (error?.expose) return fail(res, error.status, error.code)
  if (error?.code === 'INVALID_APP' || error?.code === 'INVALID_API') return fail(res, 400, error.code, { field: error.field })
  if (error?.code === 'APP_EXISTS' || error?.code === 'API_EXISTS') return fail(res, 409, error.code)
  if (error?.code === 'MEMBER_MIGRATION_REQUIRED') return fail(res, 409, error.code, { field: 'members' })
  if (error?.code === 'RECORD_MODIFIED') return fail(res, 412, 'RECORD_MODIFIED')
  if (error?.code === 'REGISTRY_UNAVAILABLE') return fail(res, 503, 'REGISTRY_UNAVAILABLE')
  return fail(res, 500, 'INTERNAL')
}
