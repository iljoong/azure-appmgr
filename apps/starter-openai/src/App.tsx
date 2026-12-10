import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import type OpenAI from 'openai'
import AccountProfile from './AccountProfile'
import { streamReply, type ChatMessage } from './chat/stream'
import { createOpenAIClient, describeChatError, isAbort } from './gateway/openai'

type Status = 'streaming' | 'completed' | 'incomplete' | 'stopped'
type Entry = ChatMessage & { id: number; status?: Status }

const STATUS_NOTE: Partial<Record<Status, string>> = {
  incomplete: '응답이 완료되지 않았습니다.',
  stopped: '응답을 중지했습니다.',
}

export default function App({ client: injected }: { client?: OpenAI }) {
  const [client] = useState(() => injected ?? createOpenAIClient())
  const [messages, setMessages] = useState<Entry[]>([])
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const nextId = useRef(0)
  const logRef = useRef<HTMLElement>(null)

  useEffect(() => {
    const log = logRef.current
    if (log) log.scrollTop = log.scrollHeight
  }, [messages])

  useEffect(() => () => abortRef.current?.abort(), [])

  function patch(id: number, change: Partial<Entry>) {
    setMessages(list => list.flatMap(entry => {
      if (entry.id !== id) return [entry]
      const next = { ...entry, ...change }
      return !next.content && next.status !== 'streaming' && next.status !== 'completed' ? [] : [next]
    }))
  }

  async function send() {
    const text = draft.trim()
    if (!text || busy) return
    const user: Entry = { id: nextId.current++, role: 'user', content: text }
    const replyId = nextId.current++
    const history = [...messages, user].map(({ role, content }) => ({ role, content }))
    setMessages(list => [...list, user, { id: replyId, role: 'assistant', content: '', status: 'streaming' }])
    setDraft('')
    setError('')
    setBusy(true)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const result = await streamReply(client, history, {
        signal: controller.signal,
        onDelta: content => patch(replyId, { content }),
      })
      // SDK 스트림은 중지되면 예외 없이 끝나므로 신호로 구분한다.
      patch(replyId, { content: result.text, status: controller.signal.aborted ? 'stopped' : result.status })
    } catch (caught) {
      if (isAbort(caught) || controller.signal.aborted) {
        patch(replyId, { status: 'stopped' })
      } else {
        patch(replyId, { status: 'incomplete' })
        setError(describeChatError(caught))
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      setBusy(false)
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    void send()
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void send()
    }
  }

  function newChat() {
    abortRef.current?.abort()
    abortRef.current = null
    setMessages([])
    setError('')
  }

  return (
    <main className="chat">
      <AccountProfile />
      <header className="chat-header">
        <h1>OpenAI 챗봇</h1>
        <button type="button" onClick={newChat} disabled={messages.length === 0 && !busy}>새 대화</button>
      </header>
      <section ref={logRef} className="chat-log" aria-label="대화" aria-live="polite">
        {messages.length === 0 && <p className="chat-empty">무엇이든 물어보세요.</p>}
        {messages.map(entry => (
          <article
            key={entry.id}
            className={`chat-message ${entry.role}`}
            aria-label={entry.role === 'user' ? '내 메시지' : '응답'}
            aria-busy={entry.status === 'streaming'}
          >
            <p>{entry.content || '응답을 기다리는 중…'}</p>
            {entry.status && STATUS_NOTE[entry.status] && <small>{STATUS_NOTE[entry.status]}</small>}
          </article>
        ))}
      </section>
      {error && <p role="alert" className="chat-error">{error}</p>}
      <form className="chat-form" onSubmit={onSubmit}>
        <textarea
          aria-label="메시지"
          placeholder="메시지를 입력하세요. Enter로 보내고 Shift+Enter로 줄을 바꿉니다."
          rows={3}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {busy
          ? <button type="button" onClick={() => abortRef.current?.abort()}>중지</button>
          : <button type="submit" disabled={!draft.trim()}>보내기</button>}
      </form>
    </main>
  )
}
