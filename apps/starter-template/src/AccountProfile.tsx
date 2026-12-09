import { useEffect, useRef, useState } from 'react'
import { describeError } from './gateway/client'
import { getSession, type SessionState } from './gateway/session'

type ProfileState = Extract<SessionState, { status: 'signed-in' }> | { status: 'error'; message: string }

function getInitials(name: string) {
  const [first, second] = name.trim().split(/\s+/, 2)
  const letters = second ? [[...first][0], [...second][0]] : [...first].slice(0, 2)
  return letters.join('').toUpperCase() || '?'
}

export default function AccountProfile() {
  const [profile, setProfile] = useState<ProfileState>()
  const [open, setOpen] = useState(false)
  const account = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const request = new AbortController()
    getSession({ signal: request.signal }).then(session => {
      if (request.signal.aborted) return
      if (session.status === 'signed-out') {
        const topWindow = window.top ?? window
        topWindow.location.replace(session.loginUrl)
      } else {
        setProfile(session)
      }
    }).catch(error => {
      if (!request.signal.aborted) {
        const message = describeError(error)
        if (message) setProfile({ status: 'error', message })
      }
    })
    return () => request.abort()
  }, [])

  useEffect(() => {
    if (!open) return
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !account.current?.contains(event.target)) setOpen(false)
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setOpen(false)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown', dismissOutside)
    document.addEventListener('keydown', dismissOnEscape)
    return () => {
      document.removeEventListener('pointerdown', dismissOutside)
      document.removeEventListener('keydown', dismissOnEscape)
    }
  }, [open])

  if (!profile) return null
  if (profile.status === 'error') {
    return <p className="account-profile account-error" role="alert">{profile.message}</p>
  }

  const { name, username } = profile.user
  const initials = getInitials(name)
  return (
    <header
      className="account-profile"
      ref={account}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
    >
      <button
        type="button"
        className="account-trigger account-avatar"
        aria-label="프로필"
        aria-expanded={open}
        aria-controls={open ? 'account-panel' : undefined}
        ref={trigger}
        onClick={() => setOpen(value => !value)}
      >
        <span aria-hidden="true">{initials}</span>
      </button>
      {open && (
        <section className="account-panel" id="account-panel" aria-labelledby="account-title">
          <div className="account-heading">
            <h2 id="account-title">프로필</h2>
            <form action="/auth/logout" method="post">
              <button type="submit" className="account-logout">로그아웃</button>
            </form>
          </div>
          <div className="account-identity">
            <span className="account-avatar" aria-hidden="true">{initials}</span>
            <div>
              <p className="account-name">{name}</p>
              <p className="account-username">{username}</p>
            </div>
          </div>
        </section>
      )}
    </header>
  )
}
