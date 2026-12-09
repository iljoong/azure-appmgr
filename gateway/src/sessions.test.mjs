import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clearCookie, cookieName, createSessionStore, readCookie, sessionCookie } from './sessions.mjs'

const hour = 60 * 60 * 1000
const data = { client: {}, account: { homeAccountId: 'a' }, user: { name: 'N', username: 'u@example.io' } }

function clock() {
  let value = 1_000_000
  return { now: () => value, advance: ms => { value += ms } }
}

test('records the login completion time', () => {
  const time = clock()
  const store = createSessionStore({ now: time.now })
  const session = store.create(data)
  time.advance(hour)
  assert.equal(session.loginAt, 1_000_000)
  assert.equal(store.get(session.id).loginAt, 1_000_000)
})

test('expires idle sessions after 8 hours', () => {
  const time = clock()
  const store = createSessionStore({ now: time.now })
  const { id } = store.create(data)
  time.advance(8 * hour)
  assert.equal(store.get(id)?.id, id)
  time.advance(8 * hour + 1)
  assert.equal(store.get(id), undefined)
  assert.equal(store.size(), 0)
})

test('activity extends idle timeout but not the 24 hour absolute limit', () => {
  const time = clock()
  const store = createSessionStore({ now: time.now })
  const { id } = store.create(data)
  for (let i = 0; i < 3; i++) {
    time.advance(7 * hour)
    assert.ok(store.get(id))
  }
  time.advance(3 * hour + 1)
  assert.equal(store.get(id), undefined)
})

test('pending logins are single-use and expire after 10 minutes', () => {
  const time = clock()
  const store = createSessionStore({ now: time.now })
  store.putPending({ state: 's1', verifier: 'v', nonce: 'n', returnTo: '/' })
  assert.equal(store.takePending('s1').verifier, 'v')
  assert.equal(store.takePending('s1'), undefined)
  store.putPending({ state: 's2', verifier: 'v', nonce: 'n', returnTo: '/' })
  time.advance(10 * 60 * 1000 + 1)
  assert.equal(store.takePending('s2'), undefined)
  assert.equal(store.takePending(undefined), undefined)
})

test('evicts the oldest session beyond maxSessions', () => {
  const store = createSessionStore({ maxSessions: 2 })
  const first = store.create(data)
  const second = store.create(data)
  const third = store.create(data)
  assert.equal(store.get(first.id), undefined)
  assert.ok(store.get(second.id))
  assert.ok(store.get(third.id))
})

test('caps pending logins at maxSessions', () => {
  const store = createSessionStore({ maxSessions: 2 })
  for (const state of ['a', 'b', 'c']) store.putPending({ state, verifier: 'v', nonce: 'n', returnTo: '/' })
  assert.equal(store.takePending('a'), undefined)
  assert.ok(store.takePending('c'))
})

test('session IDs are random 43-char base64url values', () => {
  const store = createSessionStore()
  const a = store.create(data).id
  const b = store.create(data).id
  assert.match(a, /^[A-Za-z0-9_-]{43}$/)
  assert.notEqual(a, b)
  store.destroy(a)
  assert.equal(store.get(a), undefined)
  store.destroy(undefined)
})

test('sweep removes expired sessions and pending logins', () => {
  const time = clock()
  const store = createSessionStore({ now: time.now })
  store.create(data)
  store.putPending({ state: 's', verifier: 'v', nonce: 'n', returnTo: '/' })
  time.advance(25 * hour)
  store.sweep()
  assert.equal(store.size(), 0)
  assert.equal(store.takePending('s'), undefined)
})

test('serializes and reads cookies', () => {
  assert.equal(cookieName(true), '__Host-gw')
  assert.equal(cookieName(false), 'gw')
  assert.equal(sessionCookie('__Host-gw', 'v', true), '__Host-gw=v; Path=/; HttpOnly; Secure; SameSite=Lax')
  assert.equal(sessionCookie('gw', 'v', false), 'gw=v; Path=/; HttpOnly; SameSite=Lax')
  assert.equal(clearCookie('gw', false), 'gw=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0')
  assert.equal(readCookie('a=1; gw=x', 'gw'), 'x')
  assert.equal(readCookie('agw=1', 'gw'), undefined)
  assert.equal(readCookie(undefined, 'gw'), undefined)
})
