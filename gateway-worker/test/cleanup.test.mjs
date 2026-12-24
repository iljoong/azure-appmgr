import test from 'node:test'
import assert from 'node:assert/strict'
import { syncBuiltinESMExports } from 'node:module'
import timers from 'node:timers/promises'
import * as job from '../job.mjs'

const app = 'demo', requesterOid = '12345678-0000-4000-8000-0123456789ab'
const start = Date.parse('2026-12-20T12:00:00Z')
function setup() {
  const record = { app, requesterOid, requesterAdmin: true, operation: 'deactivate', generation: 'g',
    appEtag: 'e', deploymentId: `${app}.${requesterOid}`, targetsJson: '["demo--old"]', workerState: {} }
  const release = { resourceId: 'id', generation: 'g', change: 'switch', bootstrapRevision: 'demo--base',
    previousRevision: 'demo--previous', prodRevision: 'demo--prod', stageRevision: 'demo--stage' }
  const remote = { id: 'id', generation: 'g', change: 'switch', ready: true, snapshot: 'one', revision: 'demo--latest',
    traffic: [{ revisionName: 'demo--prod', weight: 100, label: 'prod' }, { revisionName: 'demo--stage', weight: 0, label: 'stage' }] }
  const revisions = Object.fromEntries(['prod', 'stage', 'previous', 'latest', 'base', 'old', 'extra'].map(key =>
    [`demo--${key}`, { active: true, createdTime: '2025-01-01T00:00:00Z', provisioningState: 'Provisioned', runningState: 'Running' }]))
  const writes = [], rows = new Map()
  const options = { record, guard: async () => {}, save: async patch => Object.assign(record, structuredClone(patch)),
    apps: { getEntity: async () => ({ etag: 'e', data: JSON.stringify({ app, stage: 'live', release }) }) },
    cloud: { cleanupAllowed: () => true, manualDeactivateAllowed: () => true, targetId: () => 'id', app: async () => structuredClone(remote),
      listRevisions: async () => Object.entries(revisions).map(([name, properties]) => ({ name, properties })),
      deactivate: async (_, name) => { writes.push(name); revisions[name].active = false } },
    deployments: { createEntity: async row => rows.set(row.rowKey, row), listEntities: () => rows.values(),
      getEntity: async (_, key) => rows.get(key), deleteEntity: async (_, key) => rows.delete(key) } }
  async function observe(now = start) {
    const snapshot = await job.prepareInventory({ ...options, previous: rows.get('revisions'), now: () => now })
    rows.set('revisions', snapshot)
    return Object.fromEntries(Array.from({ length: snapshot.count }, (_, i) => {
      const item = JSON.parse(rows.get(snapshot.prefix + i).data)
      return [item.name, item]
    }))
  }
  return { options, observe, release, remote, revisions, writes, record }
}

test('asset windows override stale manual eligibility and postpone the cleanup clock', async () => {
  const { observe, options, writes, release } = setup()
  await observe()
  release.assetHistory = { prod: [{ revision: 'demo--old', expiresAt: start + 600_000 }],
    stage: [{ revision: 'demo--extra', expiresAt: start + 600_000 }] }
  await job.deactivateRevisions({ ...options, now: () => start })
  assert.deepEqual(writes, [])
  const items = await observe()
  assert.equal(items['demo--old'].canDeactivate, false)
  assert.equal(items['demo--extra'].eligibleAt, null)
  assert.equal((await observe(start + 600_000))['demo--old'].eligibleAt, '2026-12-21T12:10:00.000Z')
})

test('inventory starts a generation-specific 24h clock only while unprotected; bootstrap needs no delay after approval', async () => {
  const { observe, remote, release } = setup()
  let items = await observe()
  for (const key of ['prod', 'stage', 'previous', 'latest']) {
    assert.match(items[`demo--${key}`].protectedReason, /[가-힣]/)
    assert.equal(items[`demo--${key}`].eligibleAt, null)
  }
  assert.equal(items['demo--base'].eligibleAt, '2026-12-20T12:00:00.000Z')
  assert.equal(items['demo--old'].eligibleAt, '2026-12-21T12:00:00.000Z')
  assert.equal(items['demo--old'].canDeactivate, true)
  release.previousRevision = 'demo--old'
  assert.equal((await observe(start + 1000))['demo--old'].canDeactivate, false)
  release.previousRevision = 'demo--previous'
  await observe(start + 2000)
  items = await observe(start + 3000)
  assert.equal(items['demo--old'].eligibleAt, '2026-12-21T12:00:02.000Z')
  assert.equal(items['demo--extra'].eligibleAt, '2026-12-21T12:00:00.000Z')
  release.generation = remote.generation = 'new'
  assert.equal((await observe(start + 4000))['demo--extra'].eligibleAt, '2026-12-21T12:00:04.000Z')
  release.prodRevision = null
  remote.traffic[0] = { revisionName: 'demo--base', weight: 100 }
  assert.equal((await observe())['demo--base'].canDeactivate, false)
  remote.traffic.push({ revisionName: 'demo--extra', weight: 0 })
  items = await observe()
  assert.match(items['demo--extra'].protectedReason, /트래픽/)
  assert.equal(items['demo--old'].canDeactivate, false)
})

test('stale recovery preserves the original deadline only for unchanged, continuously unprotected targets', async () => {
  const { observe, options, revisions, release, remote } = setup()
  const list = options.cloud.listRevisions
  await observe()
  const stale = async () => {
    options.cloud.listRevisions = async () => { throw Error('page 2') }
    await observe(start + 1000)
    assert.equal((await options.deployments.getEntity(app, 'revisions')).status, 'stale')
    options.cloud.listRevisions = list
  }
  await stale()
  await stale()
  revisions['demo--extra'].createdTime = '2026-10-01T00:00:00Z'
  const recovered = await observe(start + 2000)
  assert.equal(recovered['demo--old'].eligibleAt, '2026-12-21T12:00:00.000Z')
  assert.equal(recovered['demo--extra'].eligibleAt, '2026-12-21T12:00:02.000Z')
  await stale()
  release.change = remote.change = 'new-switch'
  assert.equal((await observe(start + 3000))['demo--old'].eligibleAt, '2026-12-21T12:00:03.000Z')
  await stale()
  remote.snapshot = 'new-template'
  assert.equal((await observe(start + 4000))['demo--old'].eligibleAt, '2026-12-21T12:00:04.000Z')
})

test('a transient ARM page failure preserves automatic eligibility but never authorizes manual writes', async () => {
  const { observe, options, record, writes } = setup()
  await observe()
  const list = options.cloud.listRevisions
  options.cloud.listRevisions = async () => { throw Object.assign(Error(), { safeCode: 'REMOTE_INDETERMINATE' }) }
  await observe(start + 1000)
  options.cloud.listRevisions = list
  await job.deactivateRevisions(options)
  assert.deepEqual(writes, [])
  Object.assign(record, automatic, { workerState: {} })
  await job.deactivateRevisions({ ...options, now: () => start + 86400000 })
  assert.deepEqual(writes.sort(), ['demo--base', 'demo--extra', 'demo--old'])
})

test('protection observed during a failed listing invalidates the clock even if later reverted', async () => {
  const { observe, options, release } = setup()
  await observe()
  release.previousRevision = 'demo--old'
  const list = options.cloud.listRevisions
  options.cloud.listRevisions = async () => { throw Error('page 2') }
  await observe(start + 1000)
  options.cloud.listRevisions = list
  release.previousRevision = 'demo--previous'
  assert.equal((await observe(start + 2000))['demo--old'].eligibleAt, '2026-12-21T12:00:02.000Z')
})

test('manual queue operation bypasses the delay only for confirmed names and publishes the observed result', async t => {
  const { options, record, observe, writes, revisions } = setup()
  await observe()
  const { deployments } = options
  Object.assign(record, { status: 'queued', etag: 'v1', targetsJson: '["demo--old","demo--extra"]' })
  revisions['demo--extra'].active = false
  const get = deployments.getEntity
  deployments.getEntity = async (pk, key) => key === 'active' ? { deploymentId: record.deploymentId, etag: 'lock' }
    : key === record.deploymentId ? structuredClone(record) : get(pk, key)
  deployments.updateEntity = async delta => Object.assign(record, delta, { etag: `${record.etag}x` })
  let patch, acknowledged = false
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    patch = JSON.parse(body.split('\r\n').find(line => line.startsWith('{')))
    return new Response('HTTP/1.1 204 No Content\r\n'.repeat(3), { status: 202 })
  })
  await job.processMessage({ ...options, message: { messageText: record.deploymentId },
    queue: { deleteMessage: async () => { acknowledged = true } }, credential: { getToken: async () => ({ token: 'token' }) } })
  assert.deepEqual(writes, ['demo--old'])
  assert.equal(acknowledged, true)
  assert.equal(patch.status, 'succeeded')
  const { results } = JSON.parse(patch.workerStateJson)
  assert.deepEqual(results.map(r => [r.name, r.result]), [['demo--old', 'deactivated'], ['demo--extra', 'inactive']])
  assert.ok(results.every(r => Number.isFinite(Date.parse(r.at))))
})

test('a replacement after the second intent stops the batch and preserves the first result', async () => {
  const { options, observe, record, revisions, writes } = setup()
  await observe()
  record.targetsJson = '["demo--old","demo--extra"]'
  const save = options.save
  options.save = async patch => {
    await save(patch)
    if (patch.workerState.pending === 'demo--extra') revisions['demo--extra'].createdTime = '2026-10-01T00:00:00Z'
  }
  await job.deactivateRevisions(options)
  assert.deepEqual(writes, ['demo--old'])
  assert.equal(record.status, 'failed')
  assert.equal(record.errorCode, 'TARGET_CHANGED')
  assert.deepEqual(record.workerState.results.map(r => [r.name, r.result]), [['demo--old', 'deactivated'], ['demo--extra', 'failed']])
})

test('a protected PROD waking up does not invalidate a scaled-to-zero cleanup target', async () => {
  const { options, observe, record, revisions, writes } = setup()
  revisions['demo--old'].runningState = 'ScaledToZero'
  const before = await observe()
  revisions['demo--prod'].runningState = 'Activating'
  await job.deactivateRevisions(options)
  assert.equal(record.status, 'succeeded', record.errorCode)
  assert.deepEqual(writes, ['demo--old'])
  const after = await observe(start + 1000)
  assert.equal(after['demo--prod'].canDeactivate, false)
  assert.equal(after['demo--extra'].eligibleAt, before['demo--extra'].eligibleAt)
})

test('a changed confirmation set aborts the whole operation before the first write', async () => {
  const { options, observe, record, revisions, writes } = setup()
  await observe()
  record.targetsJson = '["demo--old","demo--extra"]'
  revisions['demo--extra'].createdTime = '2026-10-01T00:00:00Z'
  await job.deactivateRevisions(options)
  assert.deepEqual(writes, [])
  assert.equal(record.status, 'failed')
})

test('redelivery after lease loss only observes the pending write; actual inactivity is required', async () => {
  for (const completed of [true, false]) {
    const { options, observe, record, revisions, writes } = setup()
    await observe()
    options.cloud.deactivate = async (_, name) => {
      writes.push(name)
      throw Object.assign(Error('LEASE_LOST'), { safeCode: 'LEASE_LOST' })
    }
    await assert.rejects(job.deactivateRevisions(options), /LEASE_LOST/)
    assert.equal(record.workerState.pending, 'demo--old')
    revisions['demo--old'].active = !completed
    await job.deactivateRevisions({ ...options, polls: 2, pause: async () => {} })
    assert.equal(record.status, completed ? 'succeeded' : 'needsOperator')
    assert.deepEqual(writes, ['demo--old'])
  }
})

test('a lost ARM response is reconciled by polling for the same inactive revision, without resubmitting', async () => {
  const { options, observe, record, revisions, writes } = setup()
  await observe()
  options.cloud.deactivate = async (_, name) => {
    writes.push(name)
    throw new DOMException('timeout', 'TimeoutError')
  }
  await job.deactivateRevisions({ ...options, polls: 2, pause: async () => { revisions['demo--old'].active = false } })
  assert.deepEqual(writes, ['demo--old'])
  assert.equal(record.status, 'succeeded')
})

test('a lease or registration change during the last ARM read fences the POST', async () => {
  const { options, observe, record, release, writes } = setup()
  await observe()
  const list = options.cloud.listRevisions
  options.cloud.listRevisions = async () => {
    if (record.workerState.pending) release.change = 'replaced'
    return list()
  }
  await job.deactivateRevisions(options)
  assert.deepEqual(writes, [])
  assert.equal(record.status, 'failed')
})

const automatic = { operation: 'cleanup', requesterOid: 'system', requesterAdmin: false, targetsJson: undefined }
test('manual scope allows admin deactivation but not a system sweep', async () => {
  for (const system of [false, true]) {
    const { options, observe, record, writes } = setup()
    await observe()
    options.cloud.cleanupAllowed = () => false
    if (system) Object.assign(record, automatic)
    await job.deactivateRevisions(options)
    assert.equal(record.status, system ? 'failed' : 'succeeded')
    assert.deepEqual(writes, system ? [] : ['demo--old'])
  }
})

test('an unconfirmed cleanup holds the app lock through redelivery and the next sweep', async t => {
  const { record, options, writes } = setup()
  Object.assign(record, automatic, { status: 'queued', etag: 'v1' })
  const lock = { deploymentId: record.deploymentId, etag: 'lock' }
  const { deployments, cloud } = options
  deployments.getEntity = async (_, key) => key === 'active' ? lock : key === record.deploymentId ? structuredClone(record) : undefined
  deployments.updateEntity = async delta => Object.assign(record, delta, { etag: `${record.etag}x` })
  cloud.deactivate = async (_, name) => { writes.push(name) }
  const sleep = t.mock.method(timers, 'setTimeout', async () => {})
  syncBuiltinESMExports()
  t.after(() => { sleep.mock.restore(); syncBuiltinESMExports() })
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    Object.assign(record, JSON.parse(body.split('\r\n').find(line => line.startsWith('{'))))
    delete lock.deploymentId
    return new Response('HTTP/1.1 204 No Content\r\n'.repeat(3), { status: 202 })
  })
  const run = async id => job.processMessage({ ...options, message: { messageText: id },
    queue: { deleteMessage: async () => {} }, credential: { getToken: async () => ({ token: 'token' }) } })
  await run(record.deploymentId)
  assert.equal(lock.deploymentId, record.deploymentId)
  assert.equal(record.status, 'needsOperator')
  assert.equal(record.errorCode, 'DEACTIVATION_PENDING')
  assert.equal(JSON.parse(record.workerStateJson).pending, 'demo--base')
  await run(record.deploymentId)
  const next = `${app}.12345678-0000-4000-8000-0123456789ac`
  const get = deployments.getEntity
  deployments.getEntity = async (pk, key) => key === next ? { app, ...automatic, deploymentId: next, status: 'queued', etag: 'v2' } : get(pk, key)
  await assert.rejects(run(next), /LEASE_LOST/)
  assert.deepEqual(writes, ['demo--base'])
})

test('automatic cleanup bounds each audit checkpoint and continues on the next sweep', async () => {
  const { record, revisions, options, observe, writes } = setup()
  for (let i = 0; i < 200; i++) revisions[`demo--${String(i).padStart(48, 'a')}`] = { ...revisions['demo--old'] }
  await observe()
  const run = async () => {
    Object.assign(record, automatic, { workerState: {} })
    await job.deactivateRevisions({ ...options, now: () => start + 86400000 })
    assert.equal(record.status, 'succeeded')
    assert.ok(Buffer.byteLength(JSON.stringify(record.workerState), 'utf16le') < 65536)
  }
  await run()
  assert.equal(writes.length, 50)
  await observe(start + 86400000)
  await run()
  assert.equal(new Set(writes).size, 100)
})

test('manual deactivation accepts uppercase GUIDs from the admin session', async () => {
  const { record, options, observe, writes } = setup()
  await observe()
  record.requesterOid = requesterOid.toUpperCase()
  await job.deactivateRevisions(options)
  assert.deepEqual(writes, ['demo--old'])
})

test('system cleanup observes the 24h boundary, not creation time, except for the approved bootstrap', async () => {
  for (const elapsed of [0, 86399999, 86400000]) {
    const { options, observe, record, writes } = setup()
    Object.assign(record, automatic)
    if (elapsed) await observe()
    await job.deactivateRevisions({ ...options, now: () => start + elapsed })
    assert.equal(record.status, 'succeeded')
    assert.deepEqual(writes.sort(), elapsed < 86400000 ? ['demo--base'] : ['demo--base', 'demo--extra', 'demo--old'])
  }
})

test('invalid callers, user targets on automatic operations, changed apps and unsafe lists never write', async () => {
  for (const patch of [{ requesterAdmin: false }, { requesterOid: 'system' }, { appEtag: 'other' }, { generation: 'new' },
    { ...automatic, requesterAdmin: true }, { ...automatic, targetsJson: '["demo--old"]' }, { targetsJson: '["demo--prod"]' }]) {
    const { options, observe, record, writes } = setup()
    await observe()
    Object.assign(record, patch)
    await job.deactivateRevisions(options)
    assert.equal(record.status, 'failed')
    assert.deepEqual(writes, [])
  }
  for (const mutate of [
    ({ remote }) => { remote.change = 'new' },
    ({ options }) => { options.cloud.manualDeactivateAllowed = () => false },
    ({ revisions }) => { delete revisions['demo--latest'] },
    ({ revisions }) => { revisions['demo--old'].active = null },
    ({ revisions }) => { revisions['demo--old'].runningState = 'Activating' },
    ({ revisions }) => { revisions['demo--prod'].runningState = 'Unknown' },
    ({ options }) => { options.cloud.listRevisions = async () => { throw Error('page 2') } },
  ]) {
    const context = setup()
    await context.observe()
    mutate(context)
    await job.deactivateRevisions(context.options)
    assert.equal(context.record.status, 'failed')
    assert.deepEqual(context.writes, [])
  }
})
