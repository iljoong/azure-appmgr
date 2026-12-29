import test from 'node:test'
import assert from 'node:assert/strict'
import * as job from '../job.mjs'
import { QueueClient } from '@azure/storage-queue'
import { currentApp, deploymentTableName, finishBatch, main, processMessage, prepareInventory } from '../job.mjs'

test('a Worker missing the installation names must not dequeue registry work', async t => {
  const receive = t.mock.method(QueueClient.prototype, 'receiveMessages', async () => ({ receivedMessageItems: [] }))
  await assert.rejects(main({
    AZURE_CLIENT_ID: '11111111-1111-1111-1111-111111111111',
    REGISTRY_TABLE_ENDPOINT: 'https://storage.table.core.windows.net',
    DEPLOYMENT_QUEUE_URL: 'https://storage.queue.core.windows.net/deployments',
  }, ''), /INVALID_CONFIGURATION/)
  assert.equal(receive.mock.callCount(), 0)
})

const app = 'demo', requesterOid = '12345678-0000-4000-8000-0123456789ab'
const record = { app, requesterOid, deploymentId: `${app}.${requesterOid}`, requesterAdmin: true, operation: 'deploy', appEtag: 'etag' }
const registry = obj => ({ getEntity: async () => ({ etag: 'etag', data: JSON.stringify({ app, stage: 'dev', ...obj }) }) })

test('registry policy defaults only for a first automatic deploy and rejects stale or unmigrated releases', async () => {
  const first = { ...record, autoPrepare: true }
  const policy = { provisioning: 'automatic', autoCleanup: false }
  assert.deepEqual(await job.readPolicy(registry({}), first), { app, ...policy })
  await assert.rejects(job.readPolicy(registry({ staticUpstream: 'https://direct' }), first))
  await assert.rejects(job.readPolicy(registry({ release: {} }), record))
  const rows = registry({ release: { generation: 'g' }, deploymentPolicy: policy })
  assert.deepEqual(await job.readPolicy(rows, record), { app, ...policy })
  await assert.rejects(job.readPolicy(rows, { ...record, appEtag: 'changed' }))
  await assert.rejects(job.readPolicy(registry({ deploymentPolicy: { ...policy, app: 'other' } }), first))
})

test('automatic reauthorization checks marker, alias, direct upstream and release before allowing live promotion', async () => {
  const cloud = { automatic: () => true, targetId: () => 'resource' }
  const row = { members: [requesterOid] }
  const apps = { getEntity: async (_, key) => key === app ? registry(row).getEntity() : null }
  const first = { ...record, autoPrepare: true }
  await assert.rejects(currentApp(apps, record, cloud))
  assert.equal((await currentApp(apps, first, cloud)).stage, 'dev')
  await assert.rejects(currentApp(registry(row), first, cloud))
  await assert.rejects(currentApp(apps, first, { ...cloud, automatic: () => false }))
  row.staticUpstream = 'https://other'
  await assert.rejects(currentApp(apps, first, cloud))
  Object.assign(row, { stage: 'live', release: { resourceId: 'resource', generation: record.deploymentId,
    change: `${record.deploymentId}/switch`, development: { members: [requesterOid] } } })
  await assert.rejects(currentApp(apps, first, cloud))
  assert.equal((await currentApp(apps, { ...record, operation: 'promote', targetRevision: 'demo--a' }, cloud)).stage, 'live')
})

test('bootstrap intent is insert-only and readiness is conditional on the original Table ETag', async () => {
  let row
  const store = job.bootstrapStore({
    getEntity: async () => row,
    createEntity: async item => { row = { ...item, etag: 'one' }; return { etag: 'one' } },
    updateEntity: async (delta, mode, options) => {
      assert.equal(mode, 'Merge')
      assert.deepEqual(options, { etag: 'one' })
      Object.assign(row, delta)
    },
  }, record, async () => {})
  await store.create({ generation: record.deploymentId, targetId: 'resource', image: 'image' })
  assert.deepEqual(row, { partitionKey: app, rowKey: 'bootstrap', status: 'provisioning', deploymentId: record.deploymentId,
    appEtag: 'etag', generation: record.deploymentId, targetId: 'resource', image: 'image', etag: 'one' })
  await store.ready(await store.read())
  assert.equal(row.status, 'ready')
})
test('bootstrap recovery reads prior Worker evidence by deployment ID within the app partition', async () => {
  const workerState = { revision: true, snapshot: 'observed' }
  const store = job.bootstrapStore({
    getEntity: async (partitionKey, rowKey) => {
      if (partitionKey !== app || rowKey !== record.deploymentId) throw { statusCode: 404 }
      return { partitionKey, rowKey, ...record, status: 'failed', workerStateJson: JSON.stringify(workerState) }
    },
  }, { ...record, deploymentId: 'new' }, async () => {})
  const prior = await store.readDeployment(record.deploymentId)
  assert.deepEqual(prior.workerState, workerState)
  assert.equal(prior.status, 'failed')
  assert.equal(await store.readDeployment('missing'), null)
})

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
  const options = { record, apps: registry({ release }), cloud, deployments: {
    listEntities: () => [], createEntity: async row => rows.push(JSON.parse(row.data)),
  } }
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
  assert.equal((await prepareInventory({ ...options, previous: { ...previous, status: 'mismatch' } })).status, 'mismatch')
  assert.equal((await prepareInventory(options)).status, 'error')
  cloud.listRevisions = async () => { release.generation = 'other'; return [] }
  assert.equal(await prepareInventory({ ...options, previous }), null)
})
test('a superseded refresh cannot publish or leave its own staged snapshot rows', async () => {
  const release = { resourceId: 'resource', generation: 'g', change: 'change', stageRevision: 'demo--a', prodRevision: 'demo--a' }
  const rows = new Map()
  const deployments = {
    createEntity: async row => { rows.set(row.rowKey, row); release.generation = 'changed' },
    deleteEntity: async (_, key) => rows.delete(key),
  }
  const cloud = { targetId: () => 'resource', listRevisions: async () => [{ name: 'demo--a', properties: {} }],
    app: async () => ({ id: 'resource', ready: true, generation: 'g', change: 'change', snapshot: 'one', traffic: [{ label: 'prod', revisionName: 'demo--a', weight: 100 }] }) }
  const apps = { getEntity: async () => ({ etag: 'etag', data: JSON.stringify({ release }) }) }
  assert.equal(await prepareInventory({ record: { ...record, operation: 'refresh' }, apps, deployments, cloud }), null)
  assert.equal(rows.size, 0)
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
  const options = { record: command, apps, guard: async () => {}, polls: 2, pause: async () => {}, deployments: { getEntity: async () => null, listEntities: () => [] },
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
  options.pause = async () => { remote = null }
  await job.deleteManagedApp(options)
  assert.equal(writes, 1)
  assert.equal(deleted, true)
  assert.equal(command.status, 'succeeded')
})

test('a managed release predating automatic preparation can be deleted without a bootstrap row', async () => {
  const generation = record.deploymentId
  const release = { resourceId: 'resource', generation, change: `${generation}/switch`,
    prodRevision: 'demo--a', stageRevision: 'demo--a' }
  let present = true, removed = false
  const options = {
    record: { ...record, operation: 'delete', generation, workerState: {} },
    apps: { getEntity: async (_, key) => key === app ? registry({ stage: 'live', release }).getEntity() : null,
      deleteEntity: async () => { removed = true } },
    deployments: { getEntity: async () => null, listEntities: () => [] },
    cloud: { automatic: () => true, deleteAllowed: () => true, targetId: () => 'resource',
      app: async () => present ? { id: 'resource', generation, change: release.change, ready: true, snapshot: 's',
        traffic: [{ revisionName: 'demo--a', label: 'prod', weight: 100 }] } : null,
      removeApp: async () => { present = false } },
    guard: async () => {}, save: async () => {},
  }
  await job.deleteManagedApp(options)
  assert.equal(present, false)
  assert.equal(removed, true)
})

test('automatic delete verifies an existing bootstrap and retires it only with success and lock release', async () => {
  const generation = record.deploymentId, change = `${generation}/switch`
  const release = { resourceId: 'resource', generation, change, bootstrapRevision: 'demo--bootstrap', stageRevision: 'demo--a' }
  let present = true, registered = true, writes = 0, enabled = false, batch
  const intent = { partitionKey: app, rowKey: 'bootstrap', etag: 'boot-etag', generation, targetId: 'resource', status: 'ready' }
  const command = { ...record, operation: 'delete', generation, workerState: {}, etag: 'record-etag' }
  const apps = { getEntity: async (_, key) => registered && key === app ? registry({ release }).getEntity() : null,
    deleteEntity: async () => { assert.equal(present, false); registered = false } }
  const cloud = { automatic: () => true, deleteAllowed: () => enabled, targetId: () => 'resource',
    app: async () => present ? { id: 'resource', generation, change, ready: true, snapshot: 's',
      traffic: [{ revisionName: 'demo--bootstrap', weight: 100 }, { revisionName: 'demo--a', label: 'stage', weight: 0 }] } : null,
    removeApp: async () => { writes++ } }
  const options = { record: command, apps, cloud, polls: 1, guard: async () => {},
    deployments: { getEntity: async () => intent, listEntities: () => [] },
    save: async patch => {
      if (patch.status !== 'succeeded') return Object.assign(command, patch)
      assert.equal(registered, false)
      await finishBatch({ endpoint: 'https://storage.table.core.windows.net', tableName: 'deployments', token: 'test',
        record: command, lock: { deploymentId: generation, etag: 'lock-etag' }, patch,
        bootstrapEtag: patch.workerState.bootstrapEtag, fetcher: async (_, req) => {
          batch = req.body
          return new Response('HTTP/1.1 204 No Content\r\n'.repeat(3), { status: 202 })
        } })
    } }
  await assert.rejects(job.deleteManagedApp(options), /APP_NOT_AUTHORIZED/)
  enabled = true
  for (const delta of [{ generation: 'other' }, { status: 'provisioning' }, { etag: '*' }, { targetId: 'other' }]) {
    await assert.rejects(job.deleteManagedApp({ ...options, deployments: { getEntity: async () => ({ ...intent, ...delta }) } }), /TARGET_CHANGED/)
  }
  assert.equal(writes, 0)
  await assert.rejects(job.deleteManagedApp(options), /DELETE_PENDING/)
  assert.equal(batch, undefined)
  present = false
  intent.etag = 'replacement'
  await assert.rejects(job.deleteManagedApp(options), /TARGET_CHANGED/)
  assert.equal(registered, true)
  intent.etag = 'boot-etag'
  await job.deleteManagedApp(options)
  assert.equal(writes, 1)
  assert.match(batch, /DELETE .*RowKey='bootstrap'.*\r\n[^\r]*\r\nIf-Match: boot-etag/)
})

test('only after DELETE, a partial ARM response must wait for confirmed absence without resubmitting', async () => {
  const release = { resourceId: 'resource', generation: 'g', change: 'change', stageRevision: 'demo--a', prodRevision: 'demo--a' }
  const apps = registry({ release })
  let writes = 0, absent = false, removed = false, partial = true
  apps.deleteEntity = async () => { assert.equal(absent, true); removed = true }
  const cloud = { targetId: () => 'resource', removeApp: async () => { writes++; partial = true },
    app: async () => {
      if (absent) return null
      if (partial) throw Object.assign(Error('UNSAFE_TARGET'), { safeCode: 'UNSAFE_TARGET' })
      return { generation: 'g', id: 'resource', change: 'change', snapshot: 's', ready: true,
        traffic: [{ label: 'prod', revisionName: 'demo--a', weight: 100 }] }
    } }
  const options = { record: { ...record, operation: 'delete', generation: 'g', workerState: {} },
    apps, cloud, deployments: { getEntity: async () => null, listEntities: () => [] }, guard: async () => {}, save: async () => {},
    polls: 2, pause: async () => { assert.equal(writes, 1); absent = true } }
  await assert.rejects(job.deleteManagedApp(options), /UNSAFE_TARGET/)
  assert.equal(writes, 0)
  partial = false
  await job.deleteManagedApp(options)
  assert.equal(writes, 1)
  assert.equal(removed, true)
})

test('accepted asynchronous delete waits for absence without repeating DELETE', async () => {
  const release = { resourceId: 'resource', generation: 'g', change: 'change', stageRevision: 'demo--a', prodRevision: 'demo--a' }
  let present = true, writes = 0, removed = false
  const apps = registry({ release })
  apps.deleteEntity = async () => { assert.equal(present, false); removed = true }
  const cloud = { targetId: () => 'resource', removeApp: async () => { writes++ },
    app: async () => present ? { generation: 'g', id: 'resource', change: 'change', snapshot: 's', ready: writes === 0,
      traffic: [{ label: 'prod', revisionName: 'demo--a', weight: 100 }] } : null }
  await job.deleteManagedApp({ record: { ...record, operation: 'delete', generation: 'g', workerState: {} },
    apps, cloud, deployments: { getEntity: async () => null, listEntities: () => [] }, guard: async () => {}, save: async () => {},
    pause: async () => { assert.equal(writes, 1); present = false } })
  assert.equal(writes, 1)
  assert.equal(removed, true)
})

test('delete redelivery stops on a replacement after removal or an inconclusive ARM read', async () => {
  const release = { resourceId: 'resource', generation: 'g', change: 'x' }
  const cloud = { targetId: () => 'resource', app: async () => ({ generation: 'new' }) }
  const command = { ...record, operation: 'delete', generation: 'g', workerState: { removed: true } }
  const options = { record: command, apps: registry({ release }), guard: async () => {}, cloud, deployments: { getEntity: async () => null, listEntities: () => [] } }
  await assert.rejects(job.deleteManagedApp(options), /TARGET_CHANGED/)
  command.workerState = { deleting: 's' }
  cloud.app = async () => { throw new DOMException('timeout', 'TimeoutError') }
  await assert.rejects(job.deleteManagedApp(options), /REMOTE_INDETERMINATE/)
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

test('refresh preempted during writes discards only its own rows and acknowledges redelivery', async () => {
  const row = { ...record, operation: 'refresh', status: 'queued', etag: 'v0' }
  const release = { resourceId: 'resource', generation: 'g', change: 'change', stageRevision: 'demo--a', prodRevision: 'demo--a' }
  const lock = { deploymentId: row.deploymentId, etag: 'lock' }
  const items = new Set(['rev.old.0'])
  let acknowledgements = 0
  const deployments = {
    getEntity: async (_, key) => structuredClone(key === 'active' ? lock : key === 'revisions'
      ? { prefix: 'rev.old.', count: 1, generation: 'g', observedAt: 'time' } : row),
    updateEntity: async delta => Object.assign(row, delta, { etag: 'v1' }),
    createEntity: async item => {
      items.add(item.rowKey)
      Object.assign(row, { status: 'expired', etag: 'v2' })
      lock.deploymentId = 'next'
    },
    deleteEntity: async (_, key) => items.delete(key),
  }
  const cloud = { targetId: () => 'resource', listRevisions: async () => [{ name: 'demo--a', properties: {} }],
    app: async () => ({ id: 'resource', ready: true, generation: 'g', change: 'change', snapshot: 'one', traffic: [{ label: 'prod', revisionName: 'demo--a', weight: 100 }] }) }
  const options = { deployments, apps: registry({ release }), cloud, message: { messageText: record.deploymentId },
    queue: { deleteMessage: async () => { acknowledgements++ } } }
  await processMessage(options)
  await processMessage(options)
  assert.equal(acknowledgements, 2)
  assert.deepEqual([...items], ['rev.old.0'])
  assert.equal(lock.deploymentId, 'next')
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
