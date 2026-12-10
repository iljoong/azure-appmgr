import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { createPairing } from './pairing.mjs'

const gateway = new URL('https://gw.example.com')

function fakeFetch(status, body) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }
  return { impl, calls }
}

test('start builds pair url with s256 challenge', async () => {
  const { impl, calls } = fakeFetch(200, { credential: 'cred-1', app: 'todos', expiresAt: 1 })
  const pairing = createPairing({ gateway, app: 'todos', port: 5173, fetchImpl: impl })
  const url = new URL(pairing.start('/app/todos/x'))
  assert.equal(url.origin + url.pathname, 'https://gw.example.com/dev/pair')
  assert.equal(url.searchParams.get('app'), 'todos')
  assert.equal(url.searchParams.get('port'), '5173')
  const state = url.searchParams.get('state')
  assert.match(state, /^[A-Za-z0-9_-]{16,128}$/)
  const challenge = url.searchParams.get('challenge')
  assert.equal(challenge.length, 43)

  assert.equal(await pairing.complete({ code: 'abc', state }), '/app/todos/x')
  const sent = JSON.parse(calls[0].init.body)
  assert.equal(calls[0].url, 'https://gw.example.com/dev/token')
  assert.equal(sent.code, 'abc')
  assert.equal(createHash('sha256').update(sent.verifier).digest('base64url'), challenge)
  assert.equal(pairing.credential(), 'cred-1')
  await assert.rejects(pairing.complete({ code: 'abc', state }), /state/)
  pairing.clear()
  assert.equal(pairing.credential(), undefined)
})

test('complete rejects unknown state', async () => {
  const { impl, calls } = fakeFetch(200, { credential: 'x' })
  const pairing = createPairing({ gateway, app: 'todos', port: 5173, fetchImpl: impl })
  await assert.rejects(pairing.complete({ code: 'abc', state: 'A'.repeat(20) }), /state/)
  await assert.rejects(pairing.complete({ code: 'abc' }), /state/)
  assert.equal(calls.length, 0)
  assert.equal(pairing.credential(), undefined)
})

test('complete fails when gateway refuses the code', async () => {
  const { impl } = fakeFetch(400, { code: 'PAIRING_FAILED' })
  const pairing = createPairing({ gateway, app: 'todos', port: 5173, fetchImpl: impl })
  const state = new URL(pairing.start('/')).searchParams.get('state')
  await assert.rejects(pairing.complete({ code: 'abc', state }), /pairing/i)
  assert.equal(pairing.credential(), undefined)
})

test('pending pairings are capped at ten', async () => {
  const { impl } = fakeFetch(200, { credential: 'c' })
  const pairing = createPairing({ gateway, app: 'todos', port: 5173, fetchImpl: impl })
  const states = Array.from({ length: 11 }, () => new URL(pairing.start('/')).searchParams.get('state'))
  await assert.rejects(pairing.complete({ code: 'abc', state: states[0] }), /state/)
  await pairing.complete({ code: 'abc', state: states[10] })
})
