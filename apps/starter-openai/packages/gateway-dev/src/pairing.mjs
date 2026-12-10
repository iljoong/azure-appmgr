import { createHash, randomBytes } from 'node:crypto'

const maxPending = 10
const pendingTtlMs = 10 * 60 * 1000
const statePattern = /^[A-Za-z0-9_-]{16,128}$/

export function gatewayUrl(gateway, path) {
  const url = new URL(gateway)
  url.pathname = url.pathname.replace(/\/$/, '') + path
  url.search = ''
  url.hash = ''
  return url
}

export function createPairing({ gateway, app, port, fetchImpl = fetch, now = Date.now }) {
  const pending = new Map()
  let credential

  const prune = () => {
    for (const [state, entry] of pending) if (entry.expires <= now()) pending.delete(state)
    while (pending.size >= maxPending) pending.delete(pending.keys().next().value)
  }

  return {
    credential: () => credential,
    start(returnTo) {
      prune()
      const verifier = randomBytes(32).toString('base64url')
      const state = randomBytes(24).toString('base64url')
      pending.set(state, { verifier, returnTo, expires: now() + pendingTtlMs })
      const url = gatewayUrl(gateway, '/dev/pair')
      url.searchParams.set('app', app)
      url.searchParams.set('port', String(typeof port === 'function' ? port() : port))
      url.searchParams.set('challenge', createHash('sha256').update(verifier).digest('base64url'))
      url.searchParams.set('state', state)
      console.log(`[gateway-dev] pairing started for ${app}`)
      return url.toString()
    },
    async complete(query) {
      const state = query?.state
      const code = query?.code
      const entry = typeof state === 'string' && statePattern.test(state) ? pending.get(state) : undefined
      if (!entry || entry.expires <= now()) {
        if (entry) pending.delete(state)
        throw new Error('unknown or expired state')
      }
      pending.delete(state)
      if (typeof code !== 'string' || !code) throw new Error('missing code')
      const response = await fetchImpl(gatewayUrl(gateway, '/dev/token'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, verifier: entry.verifier }),
      })
      const body = response.ok ? await response.json().catch(() => undefined) : undefined
      if (typeof body?.credential !== 'string' || !body.credential) throw new Error('pairing failed')
      credential = body.credential
      console.log(`[gateway-dev] pairing completed for ${app}`)
      return entry.returnTo
    },
    clear() {
      credential = undefined
    },
  }
}
