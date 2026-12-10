import OpenAI, { APIConnectionError, APIError, APIUserAbortError } from 'openai'
import { ApiError, codeCopy, describeError, loginFallback, readJson, resolveDeps, safeLoginUrl, type GatewayDeps } from './client'

// 게이트웨이가 사용자 세션을 확인하고 관리 ID 토큰으로 바꿔 전달하므로 브라우저에는 비밀 값이 없다.
// SDK가 요구하는 apiKey 자리 값은 게이트웨이와 gateway-dev가 업스트림 전달 전에 제거한다.
const PLACEHOLDER_KEY = 'gateway-managed'

export function createOpenAIClient(deps: GatewayDeps & { origin?: string } = {}): OpenAI {
  const { fetchImpl, navigate, location } = resolveDeps(deps)
  const base = import.meta.env.BASE_URL.endsWith('/') ? import.meta.env.BASE_URL : `${import.meta.env.BASE_URL}/`
  const origin = deps.origin ?? window.location.origin

  const gatewayFetch: typeof fetch = async (input, init) => {
    const response = await fetchImpl(input, { ...init, credentials: 'same-origin' })
    if (response.status === 401) {
      const body = await readJson(response.clone())
      const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      if (record.code === 'AUTH_REQUIRED') navigate(safeLoginUrl(record.loginUrl) ?? loginFallback(location))
    }
    return response
  }

  return new OpenAI({
    baseURL: new URL(`${base}api/openai`, origin).href,
    apiKey: PLACEHOLDER_KEY,
    dangerouslyAllowBrowser: true,
    maxRetries: 0,
    fetch: gatewayFetch,
  })
}

export function isAbort(error: unknown): boolean {
  return error instanceof APIUserAbortError || (error instanceof DOMException && error.name === 'AbortError')
}

export function describeChatError(error: unknown): string {
  if (isAbort(error)) return ''
  if (error instanceof APIConnectionError) return '네트워크 오류로 요청하지 못했습니다.'
  if (error instanceof APIError) {
    const code = typeof error.code === 'string' ? error.code : undefined
    const copy = code ? codeCopy(code) : undefined
    if (copy) return copy
    switch (error.status) {
      case undefined: return '응답 스트림 처리 중 오류가 발생했습니다. 다시 시도하세요.'
      case 401: return '로그인이 필요합니다. 로그인 화면으로 이동합니다.'
      case 403: return '모델을 호출할 권한이 없습니다. 게이트웨이 관리 ID의 Foundry 역할을 확인하세요.'
      case 404: return '모델 배포를 찾을 수 없습니다. 모델 배포 이름을 확인하세요.'
      case 429: return '요청이 많아 잠시 제한되었습니다. 잠시 후 다시 시도하세요.'
    }
    if (error.status >= 500) return 'OpenAI 서비스가 응답하지 못했습니다. 잠시 후 다시 시도하세요.'
    return describeError(new ApiError(error.status, { code }))
  }
  return describeError(error)
}
