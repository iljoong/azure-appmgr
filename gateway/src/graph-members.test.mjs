import assert from 'node:assert/strict'
import { test } from 'node:test'

const tenantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const oid = '11111111-1111-1111-1111-111111111111'
const tokenFor = tid => `header.${Buffer.from(JSON.stringify({ tid })).toString('base64url')}.signature`

async function lookup(options = {}) {
  const { createGraphMemberLookup } = await import('./graph-members.mjs')
  return createGraphMemberLookup({ tenantId, credential: { getToken: async () => ({ token: tokenFor(tenantId) }) }, ...options })
}

test('Graph safely looks up special UPNs using only identity fields', async () => {
  for (const upn of ['normal@example.org', '$special@example.org', 'guest#EXT#@example.org', "o'brien@example.org"]) {
    const resolve = await lookup({ fetchImpl: async (url, options) => {
      assert.equal(url.origin, 'https://graph.microsoft.com')
      assert.equal(url.searchParams.get('$select'), 'id,userPrincipalName')
      assert.equal(decodeURIComponent(url.pathname), `/v1.0/users('${upn.replaceAll("'", "''")}')`)
      assert.equal(options.redirect, 'error')
      assert.match(options.headers.Authorization, /^Bearer /)
      return Response.json({ id: oid, userPrincipalName: upn.toUpperCase() })
    } })
    assert.deepEqual(await resolve(upn), { oid, upn: upn.toUpperCase() })
  }
})

test('Graph failures never expose upstream details and refuse wrong tenant or identity', async () => {
  for (const [status, code] of [[404, 'MEMBER_NOT_FOUND'], [401, 'MEMBER_LOOKUP_FORBIDDEN'], [403, 'MEMBER_LOOKUP_FORBIDDEN'], [429, 'MEMBER_LOOKUP_UNAVAILABLE']]) {
    const resolve = await lookup({ fetchImpl: async () => new Response('upstream-secret', { status }) })
    await assert.rejects(resolve('member@example.org'), error => error.code === code && !error.message.includes('secret'))
  }
  for (const response of [{ id: oid, userPrincipalName: 'other@example.org' }, { id: 'bad', userPrincipalName: 'member@example.org' }]) {
    const resolve = await lookup({ fetchImpl: async () => Response.json(response) })
    await assert.rejects(resolve('member@example.org'), { code: 'MEMBER_LOOKUP_UNAVAILABLE' })
  }
  const wrongTenant = await lookup({ credential: { getToken: async () => ({ token: tokenFor('wrong') }) }, fetchImpl: async () => { assert.fail('must not call Graph') } })
  await assert.rejects(wrongTenant('member@example.org'), { code: 'MEMBER_LOOKUP_UNAVAILABLE' })
})

test('Graph credential and network waits time out', async () => {
  const resolve = await lookup({ timeoutMs: 10, credential: { getToken: () => new Promise(() => {}) } })
  await assert.rejects(resolve('member@example.org'), { code: 'MEMBER_LOOKUP_UNAVAILABLE' })
  const network = await lookup({ timeoutMs: 10, fetchImpl: () => new Promise(() => {}) })
  await assert.rejects(network('member@example.org'), { code: 'MEMBER_LOOKUP_UNAVAILABLE' })
})
