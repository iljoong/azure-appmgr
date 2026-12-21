export class ApiError extends Error {
  status: number
  code?: string
  detail?: string

  constructor(status: number, info: { code?: string; detail?: string } = {}) {
    super(info.detail ?? info.code ?? `HTTP ${status}`)
    this.name = 'ApiError'
    this.status = status
    this.code = info.code
    this.detail = info.detail
  }
}

export type Navigate = (url: string) => void
export type GatewayDeps = {
  fetchImpl?: typeof fetch
  navigate?: Navigate
  location?: { pathname: string; search: string }
}

export function safeLoginUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return undefined
  if (/[\s\\]/.test(value)) return undefined
  return value
}

export function loginFallback(location: { pathname: string; search: string }): string {
  return `/auth/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`
}

export function resolveDeps(deps: GatewayDeps = {}): Required<GatewayDeps> {
  return {
    fetchImpl: deps.fetchImpl ?? ((...args) => fetch(...args)),
    navigate: deps.navigate ?? ((url) => window.location.assign(url)),
    location: deps.location ?? window.location,
  }
}

export function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => undefined)
}

export function toApiError(status: number, body: unknown): ApiError {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  return new ApiError(status, {
    code: typeof record.code === 'string' ? record.code : undefined,
    detail: typeof record.error === 'string' ? record.error : undefined,
  })
}

export function appBase(pathname: string) {
  const base = import.meta.env.BASE_URL.replace(/\/?$/, '/')
  const stage = `${base.slice(0, -1)}-stage/`
  return pathname.startsWith(stage) ? stage : base
}

export async function apiFetch<T>(
  path: string,
  init: { method?: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal } = {},
  deps?: GatewayDeps,
): Promise<T> {
  if (!path.startsWith('api/')) {
    throw new TypeError(`API 경로는 'api/'로 시작하는 상대 경로여야 합니다: ${path}`)
  }
  const { fetchImpl, navigate, location } = resolveDeps(deps)
  const hasBody = init.body !== undefined
  // 클라이언트 라우트(/app/<app>/x/y)에서도 앱 base 기준으로 요청하도록 base를 붙인다.
  const base = appBase(location.pathname)
  const response = await fetchImpl(`${base}${path}`, {
    method: init.method ?? 'GET',
    headers: hasBody ? { 'Content-Type': 'application/json' } : {},
    body: hasBody ? JSON.stringify(init.body) : undefined,
    signal: init.signal,
    credentials: 'same-origin',
  })
  const body = await readJson(response)
  if (!response.ok) {
    const error = toApiError(response.status, body)
    if (response.status === 401 && error.code === 'AUTH_REQUIRED') {
      const loginUrl = (body as { loginUrl?: unknown }).loginUrl
      navigate(safeLoginUrl(loginUrl) ?? loginFallback(location))
    }
    throw error
  }
  return body as T
}

const CODE_COPY: Record<string, string> = {
  AUTH_REQUIRED: '로그인이 필요합니다. 로그인 화면으로 이동합니다.',
  CONSENT_REQUIRED: '이 API를 사용하려면 관리자 동의가 필요합니다. 게이트웨이 관리자에게 요청하세요.',
  API_NOT_ALLOWED: '이 앱에 허용되지 않은 API입니다. 레지스트리의 앱 apis 등록을 확인하세요.',
  APP_FORBIDDEN: '이 앱에 접근할 권한이 없습니다.',
  DEV_SESSION_NOT_ALLOWED: '개발 세션으로 호출할 수 없는 경로입니다.',
  UPSTREAM_UNAVAILABLE: '게이트웨이 또는 API에 연결하지 못했습니다. 잠시 후 다시 시도하세요.',
  OPERATION_NOT_ALLOWED: '이 API에서 허용되지 않은 작업입니다. 레지스트리의 API operations 설정을 확인하세요.',
  UPSTREAM_AUTH_UNAVAILABLE: '게이트웨이가 API 호출용 토큰을 받지 못했습니다. 게이트웨이 관리자에게 문의하세요.',
}

export function codeCopy(code: string): string | undefined {
  return Object.hasOwn(CODE_COPY, code) ? CODE_COPY[code] : undefined
}

export function describeError(error: unknown): string {
  if (error instanceof DOMException && error.name === 'AbortError') return ''
  if (error instanceof ApiError) {
    if (error.code && CODE_COPY[error.code]) return CODE_COPY[error.code]
    if (error.status === 504) return '조회 시간이 초과되었습니다. 조건을 좁혀 다시 시도하세요.'
    if ((error.status === 400 || error.status === 422) && error.detail) {
      return `요청을 처리할 수 없습니다: ${error.detail}`
    }
    return `요청 실패 (${error.status}${error.code ? ' ' + error.code : ''})`
  }
  if (error instanceof TypeError) return '네트워크 오류로 요청하지 못했습니다.'
  return '알 수 없는 오류가 발생했습니다.'
}
