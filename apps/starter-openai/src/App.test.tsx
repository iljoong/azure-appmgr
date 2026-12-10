import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import App from './App'
import { HISTORY_LIMIT, MODEL } from './chat/settings'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

type Handler = (init: RequestInit) => Response | Promise<Response>

function sse(events: object[]): Response {
  const body = events.map(event => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

const delta = (text: string) => ({ type: 'response.output_text.delta', delta: text })
const completed = { type: 'response.completed', response: { status: 'completed' } }

function mockGateway(...replies: Handler[]) {
  const requests: { url: string; init: RequestInit; body: Record<string, unknown> }[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input)
    if (url.endsWith('/auth/me')) return Response.json({ name: '테스트 사용자', username: 'test@example.com' })
    requests.push({ url, init, body: JSON.parse(String(init.body)) })
    const reply = replies.shift()
    if (!reply) throw new Error(`unexpected request ${url}`)
    return reply(init)
  })
  vi.stubGlobal('fetch', fetchMock)
  return requests
}

async function ask(text: string) {
  const user = userEvent.setup()
  await user.type(screen.getByRole('textbox', { name: '메시지' }), text)
  await user.click(screen.getByRole('button', { name: '보내기' }))
  return user
}

test('응답 스트림을 누적해 표시하고 게이트웨이 경로로 Responses API를 호출한다', async () => {
  const requests = mockGateway(() => sse([delta('안녕'), delta('하세요'), completed]))
  render(<App />)
  expect(screen.getByRole('heading', { name: 'OpenAI 챗봇', level: 1 })).toBeTruthy()

  await ask('반가워')
  const reply = await screen.findByRole('article', { name: '응답' })
  await waitFor(() => expect(reply.textContent).toBe('안녕하세요'))
  expect(screen.queryByRole('alert')).toBeNull()

  const [request] = requests
  expect(new URL(request.url).pathname).toBe('/api/openai/responses')
  expect(request.init.credentials).toBe('same-origin')
  expect(request.body).toMatchObject({
    model: MODEL,
    store: false,
    stream: true,
    input: [{ role: 'user', content: '반가워' }],
  })
})

test('이전 대화를 다음 요청에 포함하고 새 대화는 기록을 비운다', async () => {
  const requests = mockGateway(
    () => sse([delta('첫 답'), completed]),
    () => sse([delta('둘째 답'), completed]),
    () => sse([delta('새 답'), completed]),
  )
  render(<App />)

  await ask('첫 질문')
  await screen.findByText('첫 답')
  const user = await ask('둘째 질문')
  await screen.findByText('둘째 답')
  expect(requests[1].body.input).toEqual([
    { role: 'user', content: '첫 질문' },
    { role: 'assistant', content: '첫 답' },
    { role: 'user', content: '둘째 질문' },
  ])

  await user.click(screen.getByRole('button', { name: '새 대화' }))
  expect(screen.queryAllByRole('article')).toHaveLength(0)
  await ask('새 질문')
  await screen.findByText('새 답')
  expect(requests[2].body.input).toEqual([{ role: 'user', content: '새 질문' }])
})

test(`최근 ${HISTORY_LIMIT}개 메시지만 보낸다`, async () => {
  const count = HISTORY_LIMIT / 2 + 1
  const requests = mockGateway(...Array.from({ length: count }, (_, i) => () => sse([delta(`답${i}`), completed])))
  render(<App />)
  for (let i = 0; i < count; i++) {
    await ask(`질문${i}`)
    await screen.findByText(`답${i}`)
  }
  const input = requests[count - 1].body.input as unknown[]
  expect(input).toHaveLength(HISTORY_LIMIT)
  expect(input.at(-1)).toEqual({ role: 'user', content: `질문${count - 1}` })
})

test('완료 이벤트 없이 끝난 응답은 미완료로 표시한다', async () => {
  mockGateway(() => sse([delta('일부'), { type: 'response.incomplete', response: { status: 'incomplete' } }]))
  render(<App />)
  await ask('질문')
  const reply = await screen.findByRole('article', { name: '응답' })
  await within(reply).findByText('응답이 완료되지 않았습니다.')
  expect(within(reply).getByText('일부')).toBeTruthy()
})

test('Enter로 보내고 Shift+Enter는 줄을 바꾼다', async () => {
  const requests = mockGateway(() => sse([delta('답'), completed]))
  const user = userEvent.setup()
  render(<App />)
  const box = screen.getByRole('textbox', { name: '메시지' })
  await user.type(box, '첫 줄{Shift>}{Enter}{/Shift}둘째 줄')
  expect((box as HTMLTextAreaElement).value).toBe('첫 줄\n둘째 줄')
  await user.keyboard('{Enter}')
  await screen.findByText('답')
  expect(requests[0].body.input).toEqual([{ role: 'user', content: '첫 줄\n둘째 줄' }])
})

test('중지하면 받은 내용까지 남기고 오류로 표시하지 않는다', async () => {
  mockGateway(init => new Response(new ReadableStream({
    start(controller) {
      const event = delta('진행 중')
      controller.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`))
      init.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')))
    },
  }), { headers: { 'content-type': 'text/event-stream' } }))
  render(<App />)
  const user = await ask('긴 질문')
  await screen.findByText('진행 중')
  await user.click(screen.getByRole('button', { name: '중지' }))
  await screen.findByText('응답을 중지했습니다.')
  expect(screen.getByText('진행 중')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('button', { name: '보내기' })).toBeTruthy()
})

test('401 AUTH_REQUIRED는 게이트웨이가 반환한 로그인 경로로 이동한다', async () => {
  const originalUrl = window.location.href
  const loginUrl = `${window.location.pathname}#login`
  mockGateway(() => Response.json({ code: 'AUTH_REQUIRED', loginUrl }, { status: 401 }))
  try {
    render(<App />)
    await ask('질문')
    await waitFor(() => expect(window.location.hash).toBe('#login'))
  } finally {
    window.history.replaceState(null, '', originalUrl)
  }
})

test.each([
  [403, { code: 'OPERATION_NOT_ALLOWED' }, /허용되지 않은 작업/],
  [502, { code: 'UPSTREAM_AUTH_UNAVAILABLE' }, /토큰을 받지 못했습니다/],
  [404, { error: { code: 'DeploymentNotFound', message: 'not found' } }, /모델 배포를 찾을 수 없습니다/],
  [429, { error: { code: 'rate_limit', message: 'slow down' } }, /잠시 제한되었습니다/],
])('%i 오류를 한국어로 안내한다', async (status, body, copy) => {
  mockGateway(() => Response.json(body, { status }))
  render(<App />)
  await ask('질문')
  expect((await screen.findByRole('alert')).textContent).toMatch(copy)
  expect(screen.queryByRole('article', { name: '응답' })).toBeNull()
  expect(screen.getByRole('article', { name: '내 메시지' })).toBeTruthy()
})

test('프로필을 열면 로그인 계정과 로그아웃 양식이 표시된다', async () => {
  mockGateway()
  const user = userEvent.setup()
  render(<App />)

  const trigger = await screen.findByRole('button', { name: '프로필' })
  expect(trigger.textContent).toBe('테사')
  await user.click(trigger)
  const panel = screen.getByRole('region', { name: '프로필' })
  expect(within(panel).getByText('test@example.com')).toBeTruthy()
  const logout = within(panel).getByRole<HTMLButtonElement>('button', { name: '로그아웃' })
  expect(logout.form?.getAttribute('action')).toBe('/auth/logout')

  await user.click(screen.getByRole('heading', { name: 'OpenAI 챗봇' }))
  expect(screen.queryByRole('region', { name: '프로필' })).toBeNull()
})
