import test from 'node:test'
import assert from 'node:assert/strict'
import { currentApp, deploymentTableName, finishBatch, processMessage } from '../job.mjs'

const app = 'demo', requesterOid = '12345678-0000-4000-8000-0123456789ab'
const record = { app, requesterOid, deploymentId: `${app}.${requesterOid}`, requesterAdmin: true }
const registry = obj => ({ getEntity: async () => ({ etag: 'etag', data: JSON.stringify({ app, stage: 'dev', ...obj }) }) })
test('requires current membership, never trusts the queued admin snapshot', async () => {
  for (const row of [{ members: [] }, { stage: 'live', members: [requesterOid] }, { app: 'other', members: [requesterOid] }])
    await assert.rejects(currentApp(registry(row), record))
  assert.equal((await currentApp(registry({ members: [{ oid: requesterOid }] }), record)).etag, 'etag')
})

test('terminal Table batch applies two independent If-Match conditions and checks both inner responses', async () => {
  let batch
  await assert.rejects(finishBatch({ endpoint: 'https://storage.table.core.windows.net', tableName: 'relay012345abcdef', token: 'test',
    record: { ...record, etag: 'record-etag' }, lock: { deploymentId: record.deploymentId, etag: 'lock-etag' },
    patch: { status: 'failed' }, fetcher: async (_url, req) => {
      batch = req.body
      return new Response('HTTP/1.1 412 Precondition Failed\r\n', { status: 202 })
    } }))
  assert.match(batch, /MERGE [^\r\n]+HTTP\/1\.1\r\n[^\r]*\r\nIf-Match: record-etag/)
  assert.match(batch, /DELETE [^\r\n]+RowKey='active'[^\r\n]*HTTP\/1\.1\r\n[^\r]*\r\nIf-Match: lock-etag/)
  assert.equal(batch.match(/https:\/\/storage\.table\.core\.windows\.net\/relay012345abcdef\(/g)?.length, 2)
})

test('only accepts relay overrides paired with the matching queue', () => {
  const queue = 'https://storage.queue.core.windows.net/relay-012345abcdef'
  for (const table of [undefined, 'relay012345abcdee'])
    assert.throws(() => deploymentTableName(queue, table), /INVALID_CONFIGURATION/)
  assert.equal(deploymentTableName(queue, 'relay012345abcdef'), 'relay012345abcdef')
  assert.equal(deploymentTableName('https://storage.queue.core.windows.net/builds'), 'deployments')
  assert.throws(() => deploymentTableName('https://storage.queue.core.windows.net/builds', 'relay012345abcdef'), /INVALID_CONFIGURATION/)
})

test('terminal message redelivery never requires a live active lock or reruns a job', async () => {
  const removed = []
  await processMessage({ queue: { deleteMessage: async (...args) => removed.push(args) },
    deployments: { getEntity: async (_pk, rk) => { assert.equal(rk, record.deploymentId); return { ...record, status: 'succeeded' } } },
    message: { messageId: 'message', popReceipt: 'receipt', messageText: record.deploymentId } })
  assert.deepEqual(removed, [['message', 'receipt']])
})

test('live lease prevents redelivery from running or acknowledging; ambiguous execution retains active row', async () => {
  const row = { ...record, partitionKey: app, rowKey: record.deploymentId, etag: 'v0', status: 'queued' }
  const lock = { deploymentId: record.deploymentId, etag: 'lock' }
  let runCount = 0, ackCount = 0, ver = 0
  const deployments = {
    getEntity: async (_pk, rk) => structuredClone(rk === 'active' ? lock : row),
    updateEntity: async (delta, _mode, { etag }) => {
      assert.equal(etag, row.etag)
      Object.assign(row, delta, { etag: `v${++ver}` })
      return { etag: row.etag }
    },
  }
  const opts = { deployments, queue: { deleteMessage: async () => { ackCount++ } },
    message: { messageId: 'm', messageText: record.deploymentId, popReceipt: 'receipt' },
    run: async ({ save, guard }) => {
      runCount++
      await processMessage(opts)
      await guard()
      await save({ workerState: { submitted: true }, status: 'needsOperator', errorCode: 'REMOTE_INDETERMINATE' })
    },
  }
  await processMessage(opts)
  assert.equal(runCount, 1)
  assert.equal(ackCount, 1)
  assert.equal(row.status, 'needsOperator')
  assert.equal(lock.deploymentId, record.deploymentId)
  assert.deepEqual(JSON.parse(row.eventsJson).map(e => e.status), ['needsOperator'])
})
