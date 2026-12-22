import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PassThrough, Readable } from 'node:stream'
import { BlobServiceClient } from '@azure/storage-blob'
import { createAzureDeployments, createDeploymentBlobs } from './deployment-azure.mjs'

test('verified auto preparation enables the build loop even with no static apps', () => {
  const config = { clientId: '11111111-1111-1111-1111-111111111111', tableName: 'deployments',
    tableEndpoint: 'https://acct.table.core.windows.net', queueUrl: 'https://acct.queue.core.windows.net/jobs',
    containerUrl: 'https://acct.blob.core.windows.net/upload', acaVerified: true, autoPrepare: true, autoDelete: true,
    managedApps: new Set(), reservedApps: new Set(['gateway']), manualDeactivate: true }
  const service = createAzureDeployments(config)
  assert.equal(typeof service.submitPendingBuild, 'function')
  assert.ok(service.autoPrepare && service.autoDelete && service.reservedApps.has('gateway'))
  assert.equal(service.manualDeactivate, true)
  assert.equal(service.cleanupApps.size, 0)
  assert.equal(createAzureDeployments({ ...config, acaVerified: false }).submitPendingBuild, undefined)
})

test('relay publishes only a complete bounded stream and never replaces an existing blob', async () => {
  const commits = [], staged = new Map()
  const block = {
    async stageBlock(id, data, size) { staged.set(id, Buffer.from(data.subarray(0, size))) },
    async commitBlockList(ids, options) {
      assert.equal(options.conditions.ifNoneMatch, '*')
      commits.push(Buffer.concat(ids.map(id => staged.get(id))).toString())
    },
  }
  const blobs = createDeploymentBlobs({ getContainerClient: () => ({ getBlockBlobClient: () => block }) }, 'upload')
  const upload = chunks => blobs.upload('ticket.tar.gz', Readable.from(chunks))
  await assert.rejects(upload([]), { status: 400 })
  await assert.rejects(upload([Buffer.alloc(32 * 1024 ** 2), Buffer.alloc(1)]), { status: 413 })
  await assert.rejects(upload((async function* () { yield Buffer.alloc(1024 ** 2); throw Error('disconnected') })()), /disconnected/)
  assert.deepEqual(commits, [])
  await upload([Buffer.from('abc'), Buffer.from('def')])
  assert.deepEqual(commits, ['abcdef'])
})

test('expiry cancels an idle relay stream without waiting for another chunk', async () => {
  const input = new PassThrough()
  const blobs = createDeploymentBlobs({ getContainerClient: () => ({ getBlockBlobClient: () => ({}) }) }, 'upload')
  const abort = new AbortController()
  const result = blobs.upload('ticket.tar.gz', input, abort.signal)
  abort.abort()
  const timer = setTimeout(() => input.end(), 500)
  try { await assert.rejects(result); assert.ok(input.destroyed && !input.writableEnded) }
  finally { clearTimeout(timer); input.destroy() }
})

test('real SDK signs a ten-minute HTTPS create-only SAS for one server-selected blob', async () => {
  const service = new BlobServiceClient('https://account.blob.core.windows.net')
  const now = Date.parse('2026-12-13T04:05:06Z')
  service.getUserDelegationKey = async (startsOn, expiresOn) => ({
    signedObjectId: 'identity', signedTenantId: 'tenant', signedStartsOn: startsOn, signedExpiresOn: expiresOn,
    signedService: 'b', signedVersion: '2023-11-03', value: Buffer.alloc(32, 1).toString('base64'),
  })
  const blobs = createDeploymentBlobs(service, 'private-src')
  const url = new URL(await blobs.uploadUrl('sample.id.tar.gz', now, now + 600_000))
  const p = url.searchParams
  assert.equal(url.origin + url.pathname, 'https://account.blob.core.windows.net/private-src/sample.id.tar.gz')
  assert.deepEqual(['sp', 'spr', 'sr', 'skoid'].map(k => p.get(k)), ['c', 'https', 'b', 'identity'])
  assert.equal(Date.parse(p.get('se')), now + 600_000)
  assert.ok(p.get('sig'))
})
