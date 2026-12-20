import test from 'node:test'
import assert from 'node:assert/strict'
import * as job from '../job.mjs'
import { currentApp, deploymentTableName, finishBatch, processMessage, prepareInventory } from '../job.mjs'

const app = 'demo', requesterOid = '12345678-0000-4000-8000-0123456789ab'
const record = { app, requesterOid, deploymentId: `${app}.${requesterOid}`, requesterAdmin: true, operation: 'deploy', appEtag: 'etag' }
const registry = obj => ({ getEntity: async () => ({ etag: 'etag', data: JSON.stringify({ app, stage: 'dev', ...obj }) }) })
test('inventory sorts complete rows and retains the previous pointer after page failure or concurrent change', async () => {
  const rows = [], release = { resourceId: 'resource', generation: 'g', change: 'change', stageRevision: 'demo--a', prodRevision: 'demo--a', previousRevision: 'demo--b' }
  const cloud = {
    targetId: () => 'resource',
    app: async () => ({ id: 'resource', ready: true, generation: 'g', change: 'change', snapshot: 'one', traffic: [{ label: 'prod', revisionName: 'demo--a', weight: 100 }] }),
    listRevisions: async () => ['b', 'a', 'c'].map(x => ({ name: `demo--${x}`, properties: {
      createdTime: x === 'c' ? '2026-02-01T00:00:00Z' : '2026-01-01T00:00:00Z', active: x !== 'c',
      provisioningState: x === 'c' ? 'Failed' : 'Provisioned', replicas: 0,
    } })),
  }
  const options = { record, apps: registry({ release }), cloud, deployments: { createEntity: async row => rows.push(JSON.parse(row.data)) } }
  const previous = await prepareInventory(options)
  assert.equal(previous.count, 3)
  assert.deepEqual(rows.map(x => x.name), ['demo--c', 'demo--a', 'demo--b'])
  assert.deepEqual(rows[1].roles, ['PROD', 'STAGE'])
  assert.equal(rows[2].previous, true)
  assert.equal(rows[0].weight, 0)
  assert.equal(rows[0].replicas, 0)
  const read = cloud.app
  cloud.app = async () => ({ ...await read(), traffic: [{ label: 'prod', revisionName: 'demo--b', weight: 100 }] })
  assert.equal((await prepareInventory(options)).status, 'mismatch')
  cloud.app = read
  assert.equal(await prepareInventory({ ...options, record: { ...record, operation: 'refresh', appEtag: 'old' } }), null)
  cloud.listRevisions = async () => { throw Error('page 2') }
  assert.deepEqual(await prepareInventory({ ...options, previous }), { ...previous, status: 'stale' })
  assert.equal((await prepareInventory(options)).status, 'error')
  cloud.listRevisions = async () => { release.generation = 'other'; return [] }
  assert.equal(await prepareInventory({ ...options, previous }), null)
})
test('deletion checks ownership and resumes after a lost response without touching a replacement', async () => {
  const release = { resourceId: 'resource', generation: 'g', change: 'change', stageRevision: 'demo--a', prodRevision: 'demo--a' }
  const apps = registry({ release })
  let remote = { id: 'resource', generation: 'g', change: 'change', snapshot: 'e', ready: true,
    traffic: [{ label: 'prod', revisionName: 'demo--a', weight: 100 }] }, writes = 0, deleted = false
  apps.deleteEntity = async (pk, key, options) => {
    assert.deepEqual([pk, key, options], ['v1', 'demo', { etag: 'etag' }])
    deleted = true
  }
  const command = { ...record, operation: 'delete', generation: 'g', workerState: {} }
  const options = { record: command, apps, guard: async () => {}, deployments: { listEntities: () => [] },
    save: async patch => Object.assign(command, patch), cloud: { targetId: () => 'resource', app: async () => remote,
      removeApp: async (_r, snapshot) => { assert.equal(snapshot, 'e'); writes++; throw Error('lost') } } }
  release.generation = 'other'
  await assert.rejects(job.deleteManagedApp(options))
  release.generation = 'g'
  remote.change = 'another'
  await assert.rejects(job.deleteManagedApp(options))
  assert.equal(writes, 0)
  remote.change = 'change'
  remote.generation = 'replacement'
  await assert.rejects(job.deleteManagedApp(options), /TARGET_CHANGED/)
  remote.generation = 'g'
  await assert.rejects(job.deleteManagedApp(options), /lost/)
  assert.equal(deleted, false)
  await assert.rejects(job.deleteManagedApp(options), /DELETE_PENDING/)
  remote = null
  await job.deleteManagedApp(options)
  assert.equal(writes, 1)
  assert.equal(deleted, true)
  assert.equal(command.status, 'succeeded')
})

test('requires current membership, never trusts the queued admin snapshot', async () => {
  for (const row of [{ members: [] }, { stage: 'live', members: [requesterOid] }, { app: 'other', members: [requesterOid] }])
    await assert.rejects(currentApp(registry(row), record))
  assert.equal((await currentApp(registry({ members: [{ oid: requesterOid }] }), record)).etag, 'etag')
  const live = registry({ stage: 'live', members: [], release: { development: { members: [requesterOid] } } })
  assert.equal((await currentApp(live, record)).stage, 'live')
  for (const delta of [{ operation: undefined }, { appEtag: '*' }, { appEtag: 'old' }, { operation: 'rollback' },
    { operation: 'promote', targetRevision: 'demo--b', requesterAdmin: 'true' }])
    await assert.rejects(currentApp(live, { ...record, ...delta }))
  assert.equal((await currentApp(live, { ...record, operation: 'rollback', targetRevision: 'demo--a' })).stage, 'live')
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
