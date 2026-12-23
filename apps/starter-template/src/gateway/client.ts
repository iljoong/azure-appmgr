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

function gatewayFetch({ fetchImpl, navigate, location }: Required<GatewayDeps>): typeof fetch {
  return async (input, init) => {
    const response = await fetchImpl(input, { ...init, credentials: 'same-origin', redirect: 'error' })
    if (response.status === 401) {
      const body = await readJson(response.clone())
      if (toApiError(401, body).code === 'AUTH_REQUIRED') {
        const loginUrl = (body as { loginUrl?: unknown }).loginUrl
        navigate(safeLoginUrl(loginUrl) ?? loginFallback(location))
      }
    }
    return response
  }
}

export function createGatewayTransport(api: string, deps?: GatewayDeps) {
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(api)) throw new TypeError('API 이름을 확인하세요.')
  const resolved = resolveDeps(deps)
  const base = new URL(`${appBase(resolved.location.pathname)}api/${api}`, window.location.origin)
  const send = gatewayFetch(resolved)
  const scopedFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), window.location.origin)
    if (url.origin !== base.origin || (url.pathname !== base.pathname && !url.pathname.startsWith(`${base.pathname}/`))) {
      throw new TypeError('지정한 게이트웨이 API 경로만 호출할 수 있습니다.')
    }
    return send(input instanceof Request ? input : url.href, init)
  }
  return { baseURL: base.href, fetch: scopedFetch }
}

export async function apiFetch<T>(
  path: string,
  init: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown; ifMatch?: string; signal?: AbortSignal } = {},
  deps?: GatewayDeps,
): Promise<T> {
  if (!path.startsWith('api/')) {
    throw new TypeError(`API 경로는 'api/'로 시작하는 상대 경로여야 합니다: ${path}`)
  }
  const resolved = resolveDeps(deps)
  const hasBody = init.body !== undefined
  // 클라이언트 라우트(/app/<app>/x/y)에서도 앱 base 기준으로 요청하도록 base를 붙인다.
  const base = appBase(resolved.location.pathname)
  const response = await gatewayFetch(resolved)(`${base}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      ...(hasBody && { 'Content-Type': 'application/json' }),
      ...(init.ifMatch !== undefined && { 'If-Match': init.ifMatch }),
    },
    body: hasBody ? JSON.stringify(init.body) : undefined,
    signal: init.signal,
  })
  if (response.status === 204) return undefined as T
  const body = await readJson(response)
  if (!response.ok) throw toApiError(response.status, body)
  if (body === undefined) throw new ApiError(502, { code: 'INVALID_RESPONSE' })
  return body as T
}

const CODE_COPY: Record<string, string> = {
  INVALID_RESPONSE: 'API 응답 형식을 확인하세요.',
  OPERATION_NOT_ALLOWED: '이 API에서 허용하지 않는 요청입니다. 메서드와 경로를 확인하세요.',
  UPSTREAM_AUTH_UNAVAILABLE: '게이트웨이가 API 인증을 완료하지 못했습니다. 관리자에게 문의하세요.',
  AUTH_REQUIRED: '로그인이 필요합니다. 로그인 화면으로 이동합니다.',
  CONSENT_REQUIRED: '이 API를 사용하려면 관리자 동의가 필요합니다. 게이트웨이 관리자에게 요청하세요.',
  API_NOT_ALLOWED: '이 앱에 허용되지 않은 API입니다. 레지스트리의 앱 apis 등록을 확인하세요.',
  APP_FORBIDDEN: '이 앱에 접근할 권한이 없습니다.',
  DEV_SESSION_NOT_ALLOWED: '개발 세션으로 호출할 수 없는 경로입니다.',
  UPSTREAM_UNAVAILABLE: '게이트웨이 또는 API에 연결하지 못했습니다. 잠시 후 다시 시도하세요.',
}

export function codeCopy(code: string) {
  return Object.hasOwn(CODE_COPY, code) ? CODE_COPY[code] : undefined
}

export function describeError(error: unknown): string {
  if (error instanceof DOMException && error.name === 'AbortError') return ''
  if (error instanceof ApiError) {
    const copy = error.code && codeCopy(error.code)
    if (copy) return copy
    if (error.status === 403) return '이 작업을 수행할 권한이 없습니다.'
    if (error.status === 409) return '현재 상태와 충돌합니다. 최신 내용을 확인하세요.'
    if (error.status === 412) return '데이터가 변경되었습니다. 다시 조회한 뒤 수정하세요.'
    if (error.status === 429) return '요청이 너무 많습니다. 잠시 후 다시 시도하세요.'
    if (error.status === 504) return '조회 시간이 초과되었습니다. 조건을 좁혀 다시 시도하세요.'
    if ((error.status === 400 || error.status === 422) && error.detail) {
      return `요청을 처리할 수 없습니다: ${error.detail}`
    }
    return `요청 실패 (${error.status}${error.code ? ' ' + error.code : ''})`
  }
  if (error instanceof TypeError) return '네트워크 오류로 요청하지 못했습니다.'
  return '알 수 없는 오류가 발생했습니다.'
}
