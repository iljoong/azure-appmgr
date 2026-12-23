import { describe, expect, it, vi } from 'vitest'
import { ApiError, apiFetch, createGatewayTransport, describeError, loginFallback, safeLoginUrl } from './client'

const location = { pathname: '/app/sample/', search: '?x=1' }

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('apiFetch', () => {
  it.each(['PUT', 'PATCH', 'DELETE'] as const)('sends conditional %s and accepts 204', async method => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    const body = method === 'DELETE' ? undefined : { done: true }
    await expect(apiFetch<void>('api/todo/api/todos/7', { method, body, ifMatch: '"v1"' }, { fetchImpl }))
      .resolves.toBeUndefined()
    const init = fetchImpl.mock.calls[0][1]
    expect(init).toMatchObject({ method, body: JSON.stringify(body), credentials: 'same-origin' })
    expect(init.headers).toEqual(body ? { 'If-Match': '"v1"', 'Content-Type': 'application/json' } : { 'If-Match': '"v1"' })
  })

  it('distinguishes malformed JSON from a no-content success', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('not JSON'))
    await expect(apiFetch('api/todo/items', {}, { fetchImpl })).rejects.toMatchObject({ status: 502 })
  })

  it('calls relative api paths with JSON body', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }))
    const result = await apiFetch('api/example-api/v1/items', { method: 'POST', body: { a: 1 } }, { fetchImpl })
    expect(result).toEqual({ ok: true })
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/example-api/v1/items')
    const headers = init.headers as Record<string, string>
    expect(headers['Content-Type']).toBe('application/json')
    expect(init.body).toBe('{"a":1}')
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('authorization')
  })

  it('resolves the request against the app base even on a deep client route', async () => {
    vi.stubEnv('BASE_URL', '/app/sample/')
    try {
      const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse(200, {}))
      const deep = { pathname: '/app/sample/x/y', search: '' }
      await apiFetch('api/example-api/v1/items', undefined, { fetchImpl, location: deep })
      expect(fetchImpl.mock.calls[0][0]).toBe('/app/sample/api/example-api/v1/items')
      await apiFetch('api/example-api/v1/items', undefined, { fetchImpl, location: { pathname: '/app/sample-stage/x/y', search: '' } })
      expect(fetchImpl.mock.calls[1][0]).toBe('/app/sample-stage/api/example-api/v1/items')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each(['/api/x', 'https://x/api', 'auth/me'])('rejects absolute or non-api path %s', async (path) => {
    const fetchImpl = vi.fn()
    await expect(apiFetch(path, undefined, { fetchImpl })).rejects.toBeInstanceOf(TypeError)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('navigates to loginUrl on AUTH_REQUIRED', async () => {
    const loginUrl = '/__gw/pair?returnTo=%2Fapp%2Fsample%2F'
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(401, { code: 'AUTH_REQUIRED', loginUrl }))
    const navigate = vi.fn()
    await expect(apiFetch('api/example-api/x', undefined, { fetchImpl, navigate, location })).rejects.toMatchObject({
      status: 401,
      code: 'AUTH_REQUIRED',
    })
    expect(navigate).toHaveBeenCalledWith(loginUrl)
  })

  it.each(['https://evil', '//evil', '/\\evil'])('rejects unsafe loginUrl %s', async (loginUrl) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(401, { code: 'AUTH_REQUIRED', loginUrl }))
    const navigate = vi.fn()
    await expect(apiFetch('api/example-api/x', undefined, { fetchImpl, navigate, location })).rejects.toBeInstanceOf(ApiError)
    expect(navigate).toHaveBeenCalledWith('/auth/login?returnTo=%2Fapp%2Fsample%2F%3Fx%3D1')
  })

  it('maps gateway and api error bodies', async () => {
    const navigate = vi.fn()
    const f1 = vi.fn().mockResolvedValue(jsonResponse(403, { code: 'CONSENT_REQUIRED' }))
    await expect(apiFetch('api/a/x', undefined, { fetchImpl: f1, navigate })).rejects.toMatchObject({
      status: 403,
      code: 'CONSENT_REQUIRED',
    })
    const f2 = vi.fn().mockResolvedValue(jsonResponse(422, { error: 'too many rows' }))
    await expect(apiFetch('api/a/x', undefined, { fetchImpl: f2, navigate })).rejects.toMatchObject({
      status: 422,
      detail: 'too many rows',
    })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('handles non-JSON error bodies', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response('<html>bad</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }))
    const error = await apiFetch('api/a/x', undefined, { fetchImpl }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(502)
    expect(describeError(error)).toBe('요청 실패 (502)')
  })

  it('propagates AbortError as-is', async () => {
    const abort = new DOMException('aborted', 'AbortError')
    const fetchImpl = vi.fn().mockRejectedValue(abort)
    const error = await apiFetch('api/a/x', undefined, { fetchImpl }).catch((e: unknown) => e)
    expect(error).toBe(abort)
    expect(describeError(error)).toBe('')
  })
})

describe('createGatewayTransport', () => {
  it('keeps SDK streams unread on STAGE and confines requests to the selected API', async () => {
    vi.stubEnv('BASE_URL', '/app/sample/')
    try {
      const fetchImpl = vi.fn().mockResolvedValue(new Response('data: hello\n\n'))
      const { baseURL, fetch: send } = createGatewayTransport('openai', {
        fetchImpl, location: { pathname: '/app/sample-stage/chat', search: '' },
      })
      expect(baseURL).toBe(`${window.location.origin}/app/sample-stage/api/openai`)
      const signal = new AbortController().signal
      const response = await send(`${baseURL}/responses`, { method: 'POST', signal })
      expect(fetchImpl.mock.calls[0][1]).toMatchObject({ credentials: 'same-origin', method: 'POST', signal })
      expect(response.bodyUsed).toBe(false)
      expect(await response.text()).toContain('hello')
      for (const url of ['https://example.org/responses', `${baseURL}/../todo`, `${baseURL}-other`]) {
        await expect(send(url)).rejects.toThrow(TypeError)
      }
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('preserves SDK error bodies while handling Gateway login', async () => {
    const navigate = vi.fn()
    const body = { code: 'AUTH_REQUIRED', loginUrl: '//external' }
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(401, body))
    const { baseURL, fetch: send } = createGatewayTransport('openai', { fetchImpl, navigate, location })
    expect(await (await send(`${baseURL}/responses`)).json()).toEqual(body)
    expect(navigate).toHaveBeenCalledWith(loginFallback(location))
  })
})

describe('describeError', () => {
  const cases: [string, unknown, string][] = [
    ['AUTH_REQUIRED', new ApiError(401, { code: 'AUTH_REQUIRED' }), '로그인이 필요합니다. 로그인 화면으로 이동합니다.'],
    ['CONSENT_REQUIRED', new ApiError(403, { code: 'CONSENT_REQUIRED' }), '이 API를 사용하려면 관리자 동의가 필요합니다. 게이트웨이 관리자에게 요청하세요.'],
    ['API_NOT_ALLOWED', new ApiError(403, { code: 'API_NOT_ALLOWED' }), '이 앱에 허용되지 않은 API입니다. 레지스트리의 앱 apis 등록을 확인하세요.'],
    ['APP_FORBIDDEN', new ApiError(403, { code: 'APP_FORBIDDEN' }), '이 앱에 접근할 권한이 없습니다.'],
    ['DEV_SESSION_NOT_ALLOWED', new ApiError(403, { code: 'DEV_SESSION_NOT_ALLOWED' }), '개발 세션으로 호출할 수 없는 경로입니다.'],
    ['UPSTREAM_UNAVAILABLE', new ApiError(502, { code: 'UPSTREAM_UNAVAILABLE' }), '게이트웨이 또는 API에 연결하지 못했습니다. 잠시 후 다시 시도하세요.'],
    ['504', new ApiError(504), '조회 시간이 초과되었습니다. 조건을 좁혀 다시 시도하세요.'],
    ['403 operation', new ApiError(403, { code: 'OPERATION_NOT_ALLOWED' }), '이 API에서 허용하지 않는 요청입니다. 메서드와 경로를 확인하세요.'],
    ['409', new ApiError(409), '현재 상태와 충돌합니다. 최신 내용을 확인하세요.'],
    ['412', new ApiError(412), '데이터가 변경되었습니다. 다시 조회한 뒤 수정하세요.'],
    ['429', new ApiError(429), '요청이 너무 많습니다. 잠시 후 다시 시도하세요.'],
    ['400 detail', new ApiError(400, { detail: 'bad' }), '요청을 처리할 수 없습니다: bad'],
    ['422 detail', new ApiError(422, { detail: 'too many rows' }), '요청을 처리할 수 없습니다: too many rows'],
    ['network', new TypeError('Failed to fetch'), '네트워크 오류로 요청하지 못했습니다.'],
    ['abort', new DOMException('x', 'AbortError'), ''],
    ['other with code', new ApiError(500, { code: 'X' }), '요청 실패 (500 X)'],
    ['other', new ApiError(500), '요청 실패 (500)'],
  ]
  it.each(cases)('%s', (_name, error, copy) => {
    expect(describeError(error)).toBe(copy)
  })
})

describe('safeLoginUrl / loginFallback', () => {
  it('validates same-origin relative paths', () => {
    expect(safeLoginUrl('/a?b=c')).toBe('/a?b=c')
    for (const bad of ['//x', '/\\x', 'http://x', '/a b', '/a\\b', '', 1, undefined]) {
      expect(safeLoginUrl(bad)).toBeUndefined()
    }
  })
  it('builds fallback', () => {
    expect(loginFallback(location)).toBe('/auth/login?returnTo=%2Fapp%2Fsample%2F%3Fx%3D1')
  })
})
