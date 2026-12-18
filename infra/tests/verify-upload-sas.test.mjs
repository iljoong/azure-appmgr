import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyUploadSas } from '../scripts/verify-upload-sas.mjs'

const endpoint = 'https://teststore.blob.core.windows.net/upload/probe-12345678'
const query = 'sp=c&spr=https&sr=b&skoid=test&sig=private-test-value&se=' +
  encodeURIComponent(new Date(Date.now() + 540_000).toISOString())

test('creates only a disposable probe and requires explicit denials for both controls', async () => {
  const paths = []
  await verifyUploadSas(`${endpoint}?${query}`, async (url, init) => {
    paths.push(url.pathname)
    assert.equal(init.method, 'PUT')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers['x-ms-blob-type'], 'BlockBlob')
    const code = [null, 'AuthorizationPermissionMismatch', 'AuthenticationFailed'][paths.length - 1]
    return new Response(null, { status: code ? 403 : 201, headers: code ? { 'x-ms-error-code': code } : {} })
  })
  assert.deepEqual(paths, ['/upload/probe-12345678', '/upload/probe-12345678', '/upload/probe-12345678-control'])
})

test('unsafe scopes and non-probe paths never reach the network', async () => {
  for (const input of [
    `${endpoint}?${query.replace('sp=c', 'sp=cw')}`, `${endpoint}?${query}&sp=w`,
    `${endpoint.replace('probe-12345678', 'existing-source.tar.gz')}?${query}`,
    `${endpoint}?${query.replace('skoid=test', 'other=test')}`,
    `${endpoint.replace('https:', 'http:')}?${query}`,
  ]) {
    let called = false
    await assert.rejects(verifyUploadSas(input, async () => { called = true }))
    assert.equal(called, false)
  }
})

test('a timeout, unrelated 403, or successful negative control is not proof of isolation', async () => {
  for (const response of [
    () => { throw new Error(query) },
    () => new Response(null, { status: 403, headers: { 'x-ms-error-code': 'AuthorizationFailure' } }),
    () => new Response(null, { status: 201 }),
  ]) {
    let calls = 0
    await assert.rejects(verifyUploadSas(`${endpoint}?${query}`, async () =>
      ++calls === 1 ? new Response(null, { status: 201 }) : response()), e => !e.message.includes('private-test-value'))
  }
})
