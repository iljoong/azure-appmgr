export const guid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
export class CliError extends Error {}

export function validateConfig(value) {
  const { gatewayOrigin, tenantId, apiClientId, cliClientId, allowApply = false } = value ?? {}
  let url
  try { url = new URL(gatewayOrigin) } catch { /* rejected below */ }
  if (url?.protocol !== 'https:' || ![url.origin, `${url.origin}/`].includes(gatewayOrigin)
    || ![tenantId, apiClientId, cliClientId].every(v => typeof v === 'string' && guid.test(v))
    || apiClientId.toLowerCase() === cliClientId.toLowerCase() || typeof allowApply !== 'boolean') {
    throw new CliError('설정 파일의 HTTPS origin, GUID 및 allowApply 값을 확인하세요.')
  }
  return { gatewayOrigin: url.origin, tenantId: tenantId.toLowerCase(), apiClientId: apiClientId.toLowerCase(), cliClientId: cliClientId.toLowerCase(), allowApply }
}

export function checkApp(app) {
  if (typeof app !== 'string' || !/^[a-z0-9][a-z0-9-]{1,30}$/.test(app)
    || ['auth', 'dev', 'gw', 'api', 'app', 'healthz'].includes(app)) throw new CliError('유효하지 않은 앱 ID입니다.')
  return app
}

const problems = {
  400: '요청 필드와 카탈로그 연결을 확인하세요.', 401: '로그인 및 Gateway Bearer 설정을 확인하세요.',
  403: '위임 scope와 사용자 역할을 확인하세요.', 404: '앱이 없거나 접근할 수 없습니다.',
  409: '같은 ID가 이미 있습니다. 변경을 다시 비교하세요.', 412: '버전이 변경되었습니다. 다시 비교하고 승인하세요.',
  428: '구체적인 ETag가 필요합니다.',
}

export function createClient(settings, login, fetcher = fetch) {
  const { gatewayOrigin, tenantId } = validateConfig(settings)
  let account
  async function request(method, path, body, etag) {
    const auth = await login(method === 'GET' ? 'Read' : 'Write')
    account = auth.oid
    const headers = { Authorization: `Bearer ${auth.token}`, Accept: 'application/json' }
    if (etag !== undefined) headers['If-Match'] = etag
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    let response
    try {
      response = await fetcher(`${gatewayOrigin}/gw/api/dev/apps${path}`, {
        method, headers, body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(30_000),
      })
    } catch { throw new CliError('Gateway에 연결할 수 없습니다.') }
    if (!response.ok) {
      let problem = problems[response.status] ?? '요청이 거부되었습니다.'
      if (response.status === 403 && (await response.json().catch(() => null))?.code === 'API_REQUIRES_ADMIN') {
        problem = 'API_REQUIRES_ADMIN: 관리 ID API의 개발 앱 연결이 허용되지 않았습니다. Gateway 관리자에게 /gw/admin의 API 카탈로그에서 개발 앱 연결을 허용해 달라고 요청하세요.'
      }
      throw Object.assign(new CliError(`Gateway HTTP ${response.status}: ${problem}`), { status: response.status })
    }
    return { data: await response.json(), etag: response.headers.get('etag') }
  }
  return {
    get target() { return { gatewayOrigin, tenantId, account } },
    read: async (app, configFile = false) => request('GET', app === undefined ? '' : `/${checkApp(app)}${configFile ? '/app.config.json' : ''}`),
    create: body => request('POST', '', body),
    patch: (app, body, etag) => request('PATCH', `/${checkApp(app)}`, body, etag),
  }
}
