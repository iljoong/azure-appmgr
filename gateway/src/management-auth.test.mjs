import assert from 'node:assert/strict'
import { test } from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { createManagementVerifier } from './management-auth.mjs'

const tenantId = '11111111-1111-1111-1111-111111111111'
const apiClientId = '22222222-2222-2222-2222-222222222222'
const cliClientId = '33333333-3333-3333-3333-333333333333'
const oid = '44444444-4444-4444-4444-444444444444'
const time = 2000000000
const claims = { iss: `https://login.microsoftonline.com/${tenantId}/v2.0`, tid: tenantId, aud: apiClientId, azp: cliClientId,
  oid, scp: 'Gateway.Management.ReadWrite', roles: ['Gateway.Developer'], ver: '2.0', nbf: time - 60, exp: time + 60 }

test('verifies only signed, current v2 user access tokens for the configured resource and CLI', async () => {
  const keys = await generateKeyPair('RS256')
  const sign = (changes = {}, key = keys.privateKey) => new SignJWT({ ...claims, ...changes })
    .setProtectedHeader({ alg: 'RS256', kid: 'local' }).sign(key)
  const verify = createManagementVerifier({ tenantId, apiClientId, cliClientId }, {
    key: keys.publicKey, now: () => new Date(time * 1000),
  })
  assert.deepEqual(await verify(await sign()), { tenantId, oid, clientId: cliClientId, scopes: ['Gateway.Management.ReadWrite'], roles: ['Gateway.Developer'] })
  assert.equal((await verify(await sign({ preferred_username: 'dev@example.org' }))).username, 'dev@example.org')
  assert.equal((await verify(await sign({ email: 'dev@example.org' }))).username, undefined)
  for (const changes of [{ iss: 'https://other.invalid' }, { tid: oid }, { aud: cliClientId }, { aud: [apiClientId] },
    { azp: apiClientId }, { exp: time }, { exp: undefined }, { nbf: time + 1 }, { nbf: undefined }, { oid: 'name' },
    { ver: '1.0' }, { scp: undefined }, { scp: '  ' }, { idtyp: 'app' }]) {
    await assert.rejects(verify(await sign(changes)), 'accepted invalid claims ' + JSON.stringify(changes))
  }
  await assert.rejects(verify(await sign({}, (await generateKeyPair('RS256')).privateKey)))
})

test('discovers and caches keys from the configured tenant, ignoring token-supplied key locations', async t => {
  const keys = await generateKeyPair('RS256')
  const jwks = `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`
  const jwk = { ...await exportJWK(keys.publicKey), alg: 'RS256', kid: 'one' }
  const seen = []
  t.mock.method(globalThis, 'fetch', async url => {
    seen.push(String(url))
    if (String(url) === `${claims.iss}/.well-known/openid-configuration`) return Response.json({ issuer: claims.iss, jwks_uri: jwks })
    if (String(url) === jwks) return Response.json({ keys: [jwk] })
    throw new Error('Unexpected request')
  })
  const verify = createManagementVerifier({ tenantId, cliClientId, apiClientId }, { now: () => new Date(time * 1000) })
  const token = await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'one', jku: 'https://other.invalid' }).sign(keys.privateKey)
  assert.equal((await verify(token)).oid, oid)
  assert.equal((await verify(token)).oid, oid)
  assert.deepEqual(seen, [`${claims.iss}/.well-known/openid-configuration`, jwks])
})
