import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { createDevSessionStore } from './dev-sessions.mjs'

const verifier = 'v'.repeat(43)
const challenge = createHash('sha256').update(verifier).digest('base64url')
const user = { oid: 'o1', username: 'a@example.io', roles: [] }

function setup() {
  const clock = { time: 0 }
  const store = createDevSessionStore({ now: () => clock.time })
  const issue = (over = {}) => store.issueCode({ sessionId: 's1', app: 'todos', user, challenge, ...over })
  return { clock, store, issue }
}

test('app revocation cancels pending codes and sessions carry the original app generation', () => {
  const { store, issue } = setup()
  const code = issue()
  const { credential } = store.redeem(issue({ generation: 'old' }), verifier)
  assert.equal(store.get(credential).generation, 'old')
  store.revokeApp('todos')
  assert.equal(store.redeem(code, verifier), undefined)
})

test('code is single use and expires after 60s', () => {
  const { clock, store, issue } = setup()
  const code = issue()
  const redeemed = store.redeem(code, verifier)
  assert.equal(redeemed.app, 'todos')
  assert.match(redeemed.credential, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(store.redeem(code, verifier), undefined)
  const late = issue()
  clock.time = 60_001
  assert.equal(store.redeem(late, verifier), undefined)
})

test('token exchange rejects wrong verifier and replay', () => {
  const { store, issue } = setup()
  const code = issue()
  assert.equal(store.redeem(code, 'w'.repeat(43)), undefined)
  assert.equal(store.redeem(code, verifier), undefined)
  assert.equal(store.redeem('unknown', verifier), undefined)
  assert.equal(store.redeem(issue(), undefined), undefined)
})

test('idle and absolute expiry', () => {
  const { clock, store, issue } = setup()
  const { credential } = store.redeem(issue(), verifier)
  assert.equal(store.get(credential).sessionId, 's1')
  clock.time = 2 * 3_600_000 + 1
  assert.equal(store.get(credential), undefined)

  clock.time = 0
  const second = store.redeem(issue(), verifier)
  for (let hour = 1; hour <= 11; hour++) {
    clock.time = hour * 3_600_000
    assert.ok(store.get(second.credential), `hour ${hour}`)
  }
  assert.equal(store.get(second.credential).expiresAt, 12 * 3_600_000)
  clock.time = 12 * 3_600_000 + 1
  assert.equal(store.get(second.credential), undefined)
})

test('revokeWhere removes only matching users', () => {
  const { store, issue } = setup()
  const other = { oid: 'o2', username: 'b@example.io', roles: [] }
  const a = store.redeem(issue(), verifier).credential
  const b = store.redeem(issue({ user: other, sessionId: 's2' }), verifier).credential
  const c = store.redeem(issue({ app: 'dash' }), verifier).credential
  assert.equal(store.list('todos').length, 2)
  store.revokeWhere('todos', u => u.oid === 'o2')
  assert.ok(store.get(a))
  assert.equal(store.get(b), undefined)
  assert.ok(store.get(c))
  store.revokeSession('s1')
  assert.equal(store.get(a), undefined)
  assert.equal(store.get(c), undefined)
  assert.deepEqual(store.list('todos'), [])
})
