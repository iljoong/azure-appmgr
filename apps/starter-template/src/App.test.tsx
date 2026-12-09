import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import App from './App'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function mockSession() {
  const fetchMock = vi.fn(async () => Response.json({
    name: '테스트 사용자',
    username: 'test@example.com',
  }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

test('시작 화면을 표시하고 카운터를 증가시킨다', async () => {
  const fetchMock = mockSession()
  const user = userEvent.setup()
  render(<App />)

  expect(screen.getByRole('heading', { name: 'Vite + React', level: 1 })).toBeTruthy()
  await screen.findByRole('button', { name: '프로필' })
  await user.click(screen.getByRole('button', { name: '카운터: 0' }))
  await user.click(screen.getByRole('button', { name: '카운터: 1' }))
  expect(screen.getByRole('button', { name: '카운터: 2' })).toBeTruthy()
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

test('프로필을 열면 로그인 계정과 로그아웃 양식이 표시된다', async () => {
  const fetchMock = mockSession()
  const user = userEvent.setup()
  render(<App />)

  const trigger = await screen.findByRole('button', { name: '프로필' })
  expect(fetchMock).toHaveBeenCalledWith('/auth/me', expect.objectContaining({ cache: 'no-store' }))
  expect(trigger.textContent).toBe('테사')
  expect(screen.queryByRole('region', { name: '프로필' })).toBeNull()

  await user.click(trigger)
  const panel = screen.getByRole('region', { name: '프로필' })
  expect(within(panel).getByText('테스트 사용자')).toBeTruthy()
  expect(within(panel).getByText('test@example.com')).toBeTruthy()
  const logout = within(panel).getByRole<HTMLButtonElement>('button', { name: '로그아웃' })
  expect(logout.form?.getAttribute('action')).toBe('/auth/logout')
  expect(logout.form?.method).toBe('post')
  expect(logout.type).toBe('submit')

  logout.focus()
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('region', { name: '프로필' })).toBeNull()
  expect(document.activeElement).toBe(trigger)

  await user.click(trigger)
  await user.click(screen.getByRole('heading', { name: 'Vite + React' }))
  expect(screen.queryByRole('region', { name: '프로필' })).toBeNull()
})

test('만료된 세션은 게이트웨이가 반환한 로그인 경로로 이동한다', async () => {
  const originalUrl = window.location.href
  const loginUrl = `${window.location.pathname}#login`
  vi.stubGlobal('fetch', vi.fn(async () =>
    Response.json({ code: 'AUTH_REQUIRED', loginUrl }, { status: 401 })))

  try {
    render(<App />)
    await waitFor(() => expect(window.location.hash).toBe('#login'))
  } finally {
    window.history.replaceState(null, '', originalUrl)
  }
})

test('세션 조회 실패를 표시해도 카운터는 동작한다', async () => {
  vi.stubGlobal('fetch', vi.fn(async () =>
    Response.json({ code: 'UPSTREAM_UNAVAILABLE' }, { status: 502 })))
  const user = userEvent.setup()
  render(<App />)

  expect((await screen.findByRole('alert')).textContent).toMatch(/연결하지 못했습니다/)
  await user.click(screen.getByRole('button', { name: '카운터: 0' }))
  expect(screen.getByRole('button', { name: '카운터: 1' })).toBeTruthy()
})
