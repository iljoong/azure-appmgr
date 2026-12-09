import { randomBytes } from 'node:crypto'

const hour = 60 * 60 * 1000

export function createSessionStore({
  now = Date.now,
  idleMs = 8 * hour,
  absoluteMs = 24 * hour,
  pendingMs = 10 * 60 * 1000,
  maxSessions = 10_000,
  onDestroy = () => {},
} = {}) {
  const sessions = new Map()
  const pending = new Map()

  const remove = id => {
    if (sessions.delete(id)) onDestroy(id)
  }

  const expired = session => {
    const time = now()
    return time - session.lastSeenAt > idleMs || time - session.createdAt > absoluteMs
  }

  return {
    create(data) {
      const time = now()
      const session = { ...data, id: randomBytes(32).toString('base64url'), createdAt: time, lastSeenAt: time, loginAt: time }
      sessions.set(session.id, session)
      while (sessions.size > maxSessions) remove(sessions.keys().next().value)
      return session
    },
    get(id) {
      if (!id) return undefined
      const session = sessions.get(id)
      if (!session) return undefined
      if (expired(session)) {
        remove(id)
        return undefined
      }
      session.lastSeenAt = now()
      return session
    },
    destroy(id) {
      if (id) remove(id)
    },
    putPending(entry) {
      pending.set(entry.state, { ...entry, createdAt: now() })
      while (pending.size > maxSessions) pending.delete(pending.keys().next().value)
    },
    takePending(state) {
      if (!state) return undefined
      const entry = pending.get(state)
      pending.delete(state)
      if (!entry || now() - entry.createdAt > pendingMs) return undefined
      return entry
    },
    sweep() {
      for (const [id, session] of sessions) if (expired(session)) remove(id)
      const time = now()
      for (const [state, entry] of pending) if (time - entry.createdAt > pendingMs) pending.delete(state)
    },
    size: () => sessions.size,
  }
}

export function cookieName(secure) {
  return secure ? '__Host-gw' : 'gw'
}

export function sessionCookie(name, value, secure) {
  return `${name}=${value}; Path=/; HttpOnly;${secure ? ' Secure;' : ''} SameSite=Lax`
}

export function loginBindingCookie(name, value, secure) {
  return `${sessionCookie(name, value, secure)}; Max-Age=600`
}

export function clearCookie(name, secure) {
  return `${sessionCookie(name, '', secure)}; Max-Age=0`
}

export function readCookie(header, name) {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return undefined
}
