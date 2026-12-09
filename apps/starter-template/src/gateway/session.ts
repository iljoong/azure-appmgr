import { ApiError, loginFallback, readJson, resolveDeps, safeLoginUrl, toApiError, type GatewayDeps } from './client'

export type SessionState =
  | { status: 'signed-in'; user: { name: string; username: string } }
  | { status: 'signed-out'; loginUrl: string }

export async function getSession(deps: GatewayDeps & { signal?: AbortSignal } = {}): Promise<SessionState> {
  const { fetchImpl, location } = resolveDeps(deps)
  const response = await fetchImpl('/auth/me', { cache: 'no-store', signal: deps.signal })
  const body = await readJson(response)
  if (response.status === 401) {
    const loginUrl = (body as { loginUrl?: unknown } | undefined)?.loginUrl
    return { status: 'signed-out', loginUrl: safeLoginUrl(loginUrl) ?? loginFallback(location) }
  }
  if (!response.ok) throw toApiError(response.status, body)
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const { name, username } = record
  if (typeof username !== 'string' || !username) {
    throw new ApiError(response.status, { detail: '세션 응답 형식이 올바르지 않습니다.' })
  }
  return {
    status: 'signed-in',
    user: { name: typeof name === 'string' && name ? name : username, username },
  }
}
