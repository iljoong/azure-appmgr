export const guid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
export class CliError extends Error {}

function conflictMessage(activity, app) {
  const messages = new Map([
    ['routing', '라우팅 전환 검증 중입니다. 운영자에게 전환 확정을 요청하세요.'],
    ['maintenance', '유지보수 중입니다. 운영자에게 진행 상태를 확인하세요.'],
    ['needsOperator', '운영자 확인이 필요한 작업입니다. 재요청하지 말고 운영자에게 문의하세요.'],
    ['promote', '승인 작업이 진행 중입니다.'], ['rollback', '롤백이 진행 중입니다.'],
    ['settings', '앱 설정을 저장 중입니다.'], ['delete', '앱을 삭제 중입니다.'],
    ['cleanup', '리비전 자동 정리 중입니다.'], ['deactivate', '리비전 비활성화 중입니다.'],
    ['refresh', '리비전 정보를 갱신 중입니다.'],
  ])
  let text = messages.get(activity?.kind) ?? '이 앱에 다른 활성 배포가 있습니다.'
  if (typeof activity?.startedAt === 'string' && Number.isFinite(Date.parse(activity.startedAt)))
    text += ` 시작: ${new Date(activity.startedAt).toISOString()}`
  if (activity?.longRunning === true) text += ' 30분 이상 경과했습니다. 운영자에게 확인하세요.'
  if (activity?.deploymentId) {
    try { text += ` 상태 조회: gwctl deployments status ${checkDeploymentId(activity.deploymentId, app)}` }
    catch { /* Do not echo an untrusted or unrelated ID. */ }
  }
  return text
}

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
  410: '업로드가 만료되었습니다. 새 배포를 시작하세요.', 413: '소스 크기 한도를 초과했습니다.',
  428: '구체적인 ETag가 필요합니다.',
}

export function checkDeploymentId(id, app) {
  const parts = typeof id === 'string' ? id.split('.') : []
  if (parts.length !== 2 || !guid.test(parts[1]) || (app && parts[0] !== app)) throw new CliError('배포 ID가 올바르지 않습니다.')
  checkApp(parts[0])
  return id
}

export function createClient(settings, login, fetcher = fetch) {
  const { gatewayOrigin, tenantId } = validateConfig(settings)
  let account
  async function request(method, path, body, etag, expectedStatus) {
    const auth = await login(method === 'GET' ? 'Read' : 'Write')
    if (account && account !== auth.oid) throw new CliError('조회 시점과 로그인 계정이 다릅니다. 명령을 다시 실행하세요.')
    account = auth.oid
    const headers = { Authorization: `Bearer ${auth.token}`, Accept: 'application/json' }
    if (etag !== undefined) headers['If-Match'] = etag
    const binary = Buffer.isBuffer(body)
    if (body !== undefined) headers['Content-Type'] = binary ? 'application/gzip' : 'application/json'
    let response
    try {
      response = await fetcher(`${gatewayOrigin}/gw/api/dev${path}`, {
        method, headers, body: binary ? body : JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(binary ? 600_000 : 30_000),
      })
    } catch { throw new CliError('Gateway에 연결할 수 없습니다.') }
    if (!response.ok || (expectedStatus && response.status !== expectedStatus)) {
      let problem = problems[response.status] ?? '요청이 거부되었습니다.'
      if (response.status === 404 && method === 'POST' && /^\/apps\/[^/]+\/deployments$/.test(path)) {
        problem = '배포가 접수되지 않았습니다. Gateway의 배포 API 활성화 여부와 개발 앱 접근 권한을 확인하세요.'
      }
      if ([409, 503].includes(response.status) && method === 'POST' && /^\/apps\/[^/]+\/deployments$/.test(path)) {
        const detail = await response.json().catch(() => null)
        const code = detail?.code
        if (response.status === 503 && code === 'ACA_PRECONDITIONS_UNVERIFIED') {
          problem = 'ACA 사전 검증이 완료되지 않았습니다. 운영자에게 내부 레이블과 조건부 변경 검증을 요청하세요.'
        } else if (response.status === 409) {
          if (code === 'APP_NOT_AUTHORIZED') problem = '운영자에게 고정 ACA 준비와 배포 허용 목록 등록을 요청하세요.'
          else if (code === 'APP_MIGRATION_REQUIRED') problem = '운영자에게 기존 앱 이관 및 STAGE 경로 충돌 확인을 요청하세요.'
          else if (code === 'DEPLOYMENT_ACTIVE') problem = conflictMessage(detail.activity, path.split('/')[2])
        }
      } else if (response.status === 409 && path.includes('/deployments')) problem = '이 앱에 다른 활성 배포가 있습니다.'
      if (response.status === 409 && binary) problem = '이미 업로드했거나 중계할 수 없는 배포입니다.'
      if (response.status === 403 && (await response.json().catch(() => null))?.code === 'API_REQUIRES_ADMIN') {
        problem = 'API_REQUIRES_ADMIN: 관리 ID API의 개발 앱 연결이 허용되지 않았습니다. Gateway 관리자에게 /gw/admin의 API 카탈로그에서 개발 앱 연결을 허용해 달라고 요청하세요.'
      }
      throw Object.assign(new CliError(`Gateway HTTP ${response.status}: ${problem}`), { status: response.status })
    }
    return { data: await response.json(), etag: response.headers.get('etag') }
  }
  return {
    get target() { return { profile: settings.profile, gatewayOrigin, tenantId, account } },
    read: async (app, configFile = false) => request('GET', app === undefined ? '/apps' : `/apps/${checkApp(app)}${configFile ? '/app.config.json' : ''}`),
    create: body => request('POST', '/apps', body),
    patch: (app, body, etag) => request('PATCH', `/apps/${checkApp(app)}`, body, etag),
    startDeployment: (app, commit, mode, etag) => request('POST', `/apps/${checkApp(app)}/deployments`, { commit, ...(mode === 'gateway' && { uploadMode: mode }) }, etag, 201),
    uploadSource: (app, id, bytes) => request('PUT', `/apps/${checkApp(app)}/deployments/${checkDeploymentId(id, app)}/source`, bytes, undefined, 201),
    completeDeployment: (app, id) => request('POST', `/apps/${checkApp(app)}/deployments/${checkDeploymentId(id, app)}/complete`, {}, undefined, 202),
    deployment: id => request('GET', `/deployments/${checkDeploymentId(id)}`),
    deploymentLogs: (id, cursor) => request('GET', `/deployments/${checkDeploymentId(id)}/logs${cursor === undefined ? '' : `?${new URLSearchParams({ cursor })}`}`),
  }
}
