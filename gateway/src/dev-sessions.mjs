import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const hour = 60 * 60 * 1000
const maxEntries = 10_000

const newSecret = () => randomBytes(32).toString('base64url')

function challengeMatches(challenge, verifier) {
  if (typeof verifier !== 'string' || verifier.length === 0 || verifier.length > 256) return false
  const expected = Buffer.from(challenge)
  const actual = Buffer.from(createHash('sha256').update(verifier).digest('base64url'))
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function evictOldest(map) {
  while (map.size > maxEntries) map.delete(map.keys().next().value)
}

export function createDevSessionStore({ now = Date.now, idleMs = 2 * hour, absoluteMs = 12 * hour, codeMs = 60_000 } = {}) {
  const codes = new Map()
  const credentials = new Map()

  const expired = (entry, time) => time - entry.lastSeenAt > idleMs || time - entry.createdAt > absoluteMs
  const expiresAt = entry => Math.min(entry.lastSeenAt + idleMs, entry.createdAt + absoluteMs)

  const live = credential => {
    const entry = credentials.get(credential)
    if (!entry) return undefined
    if (expired(entry, now())) {
      credentials.delete(credential)
      return undefined
    }
    return entry
  }

  const revokeEach = predicate => {
    for (const [code, entry] of codes) if (predicate(entry)) codes.delete(code)
    for (const [credential, entry] of credentials) if (predicate(entry)) credentials.delete(credential)
  }

  return {
    issueCode({ sessionId, app, user, challenge, generation }) {
      const code = newSecret()
      codes.set(code, { sessionId, app, user, challenge, generation, issuedAt: now() })
      evictOldest(codes)
      return code
    },
    redeem(code, verifier) {
      if (typeof code !== 'string') return undefined
      const entry = codes.get(code)
      codes.delete(code)
      if (!entry || now() - entry.issuedAt > codeMs || !challengeMatches(entry.challenge, verifier)) return undefined
      const time = now()
      const credential = newSecret()
      const session = { sessionId: entry.sessionId, app: entry.app, user: entry.user, generation: entry.generation, createdAt: time, lastSeenAt: time }
      credentials.set(credential, session)
      evictOldest(credentials)
      return { credential, app: session.app, expiresAt: expiresAt(session) }
    },
    get(credential) {
      if (typeof credential !== 'string') return undefined
      const entry = live(credential)
      if (!entry) return undefined
      entry.lastSeenAt = now()
      return { sessionId: entry.sessionId, app: entry.app, user: entry.user, ...(entry.generation && { generation: entry.generation }),
        createdAt: entry.createdAt, expiresAt: expiresAt(entry) }
    },
    list(app) {
      const time = now()
      return [...credentials.values()]
        .filter(entry => entry.app === app && !expired(entry, time))
        .map(entry => ({ username: entry.user.username, createdAt: entry.createdAt, expiresAt: expiresAt(entry) }))
    },
    revokeApp: app => revokeEach(entry => entry.app === app),
    revokeSession: sessionId => revokeEach(entry => entry.sessionId === sessionId),
    revokeWhere: (app, predicate) => revokeEach(entry => entry.app === app && predicate(entry.user)),
    sweep() {
      const time = now()
      for (const [credential, entry] of credentials) if (expired(entry, time)) credentials.delete(credential)
      for (const [code, entry] of codes) if (time - entry.issuedAt > codeMs) codes.delete(code)
    },
  }
}
