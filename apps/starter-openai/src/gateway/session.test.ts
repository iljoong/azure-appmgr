import { describe, expect, it, vi } from 'vitest'
import { ApiError } from './client'
import { getSession } from './session'

const location = { pathname: '/app/sample/', search: '' }

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('getSession', () => {
  it('returns user from /auth/me', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, { name: '홍길동', username: 'hong@contoso.com' }))
    const state = await getSession({ fetchImpl, location })
    expect(state).toEqual({ status: 'signed-in', user: { name: '홍길동', username: 'hong@contoso.com' } })
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/auth/me')
    expect(init.cache).toBe('no-store')
  })

  it('falls back to username when name is empty', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, { name: '', username: 'hong@contoso.com' }))
    const state = await getSession({ fetchImpl, location })
    expect(state).toEqual({ status: 'signed-in', user: { name: 'hong@contoso.com', username: 'hong@contoso.com' } })
  })

  it('returns signed-out with safe loginUrl on 401', async () => {
    const loginUrl = '/__gw/pair?returnTo=%2Fapp%2Fsample%2F'
    const fetchImpl = vi.fn().mockResolvedValue(json(401, { code: 'AUTH_REQUIRED', loginUrl }))
    expect(await getSession({ fetchImpl, location })).toEqual({ status: 'signed-out', loginUrl })
  })

  it('uses loginFallback for unsafe loginUrl', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(401, { code: 'AUTH_REQUIRED', loginUrl: '//evil' }))
    expect(await getSession({ fetchImpl, location })).toEqual({
      status: 'signed-out',
      loginUrl: '/auth/login?returnTo=%2Fapp%2Fsample%2F',
    })
  })

  it('throws ApiError on other failures or malformed body', async () => {
    const f1 = vi.fn().mockResolvedValue(json(500, {}))
    await expect(getSession({ fetchImpl: f1, location })).rejects.toBeInstanceOf(ApiError)
    const f2 = vi.fn().mockResolvedValue(json(200, { foo: 1 }))
    await expect(getSession({ fetchImpl: f2, location })).rejects.toBeInstanceOf(ApiError)
  })
})
