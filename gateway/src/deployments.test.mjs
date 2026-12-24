import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDeployments } from './deployments.mjs'
import { createTableStore } from './registry/table-store.mjs'

const conflict = statusCode => Object.assign(new Error('storage error'), { statusCode })
function fixture(cleanup = false, options = {}) {
  const removed = []
  const rows = new Map(), messages = []
  let time = Date.UTC(2026, 11, 13)
  let available = false
  const table = {
    async createEntity(row) {
      if (rows.has(row.rowKey)) throw conflict(409)
      rows.set(row.rowKey, { ...row, etag: '"1"' })
    },
    async getEntity(app, id) {
      const row = rows.get(id)
      if (!row || row.partitionKey !== app) throw conflict(404)
      return { ...row }
    },
    async updateEntity(patch, mode, { etag }) {
      const current = rows.get(patch.rowKey)
      if (!current || etag !== current.etag) throw conflict(412)
      rows.set(patch.rowKey, { ...(mode === 'Replace' ? {} : current), ...patch, etag: `"${Number(JSON.parse(etag)) + 1}"` })
    },
    async submitTransaction(actions) {
      for (const [type, entity, , options] of actions) {
        const row = rows.get(entity.rowKey)
        if (type === 'create' && row) throw conflict(409)
        if (type === 'update' && row?.etag !== options.etag) throw conflict(412)
      }
      for (const [type, entity, mode, options] of actions) {
        if (type === 'create') await this.createEntity(entity)
        else await this.updateEntity(entity, mode, options)
      }
    },
    listEntities: () => [...rows.values()],
    async deleteEntity(app, id, { etag }) {
      if (rows.get(id)?.etag !== etag || rows.get(id).partitionKey !== app) throw conflict(412)
      rows.delete(id)
    },
  }
  const properties = { contentLength: 100, etag: '"blob"', blobType: 'BlockBlob' }
  const service = createDeployments({ ...options, table, cleanup, blobs: {
    remove: async (name, etag) => removed.push([name, etag]),
    uploadUrl: async name => `https://account.blob.core.windows.net/uploads/${name}?sig=secret`,
    properties: async () => { if (properties.missing) throw conflict(404); return { ...properties } },
  }, enqueue: async id => { if (!available) throw Error('unavailable'); messages.push(id) }, now: () => time })
  return { table, rows, messages, removed, service, properties, tick: ms => { time += ms }, online: () => { available = true } }
}

test('first auto upload reserves the app through queue handoff and verifies the registration under lock', async () => {
  const app = 'orders'
  const record = { app, stage: 'dev', etag: 'v1' }
  const { service, rows, tick } = fixture(false, { autoPrepare: true, getApp: async name => name === app ? record : undefined })
  const start = () => service.start(app, 'developer', false, undefined, 'gateway', 'v1', true)
  const expired = await start()
  const edit = () => service.saveSettings(app, 'v1', () => assert.fail('edited during preparation'))
  await assert.rejects(edit(), { code: 'DEPLOYMENT_ACTIVE' })
  await assert.rejects(start(), { code: 'DEPLOYMENT_ACTIVE' })
  tick(601000)
  record.etag = 'v2'
  await assert.rejects(start(), { code: 'RECORD_MODIFIED' })
  record.etag = 'v1'
  const { deploymentId } = await start()
  assert.equal((await service.get(app, expired.deploymentId)).status, 'expired')
  await service.complete(await service.get(app, deploymentId))
  assert.equal(rows.get('active').deploymentId, deploymentId)
  assert.equal(rows.get('active').reservationUntil, undefined)
  assert.equal(rows.get(deploymentId).autoPrepare, true)
  await assert.rejects(edit(), { code: 'DEPLOYMENT_ACTIVE' })
})

test('unlisted redeploys reserve the released app during upload without persisting a creation request', async () => {
  const app = 'orders'
  const record = { app, stage: 'live', etag: 'v2', release: { development: { members: ['developer'] } } }
  const { service, rows } = fixture(false, { autoPrepare: true, managedApps: new Set(),
    getApp: async name => name === app ? record : undefined })
  const { deploymentId } = await service.start(app, 'developer', false, undefined, 'gateway', 'v2')
  await assert.rejects(service.saveSettings(app, 'v2', () => assert.fail('changed during upload')), { code: 'DEPLOYMENT_ACTIVE' })
  await service.complete(await service.get(app, deploymentId))
  assert.equal(rows.get(deploymentId).autoPrepare, undefined)
  assert.equal(rows.get(deploymentId).status, 'queued')
})

test('settings writes exclude delete admission, which rechecks the reviewed ETag under lock', async () => {
  const app = 'orders', generation = 'g'
  const record = { etag: 'v1', release: { generation } }
  const { service, rows, messages, online, table } = fixture(false, { getApp: async () => record })
  const other = createDeployments({ table, now: () => Date.UTC(2026, 11, 13), getApp: async () => record, enqueue: async id => messages.push(id) })
  online()
  const remove = () => other.transition({ app, operation: 'delete', generation, appEtag: 'v1' })
  await service.saveSettings(app, 'v1', async () => {
    await assert.rejects(remove(), { code: 'DEPLOYMENT_ACTIVE' })
    record.etag = 'v2'
  })
  await assert.rejects(remove(), { code: 'RECORD_MODIFIED' })
  assert.equal(rows.has('active'), false)
  assert.deepEqual(messages, [])
  await other.transition({ app, operation: 'delete', generation, appEtag: 'v2' })
  await assert.rejects(service.saveSettings(app, 'v2', () => assert.fail('saved during deletion')), { code: 'DEPLOYMENT_ACTIVE' })
})

test('a slow settings write keeps its reservation across multiple five-minute windows', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const record = { etag: 'v1', release: { generation: 'g' } }
  const getApp = async () => record
  const { service, rows, table, tick } = fixture(false, { getApp })
  let time = Date.UTC(2026, 11, 13)
  const other = createDeployments({ table, now: () => time, getApp })
  await service.saveSettings('orders', 'v1', async () => {
    for (let i = 0; i < 12; i++) {
      time += 60_000
      tick(60_000)
      t.mock.timers.tick(60_000)
      await new Promise(resolve => setImmediate(resolve))
    }
    await assert.rejects(other.transition({ app: 'orders', operation: 'delete', generation: 'g', appEtag: 'v1' }),
      { code: 'DEPLOYMENT_ACTIVE' })
    record.etag = 'v2'
  })
  assert.equal(rows.size, 0)
})

test('recovery fences a paused settings writer before admitting a new delete and preserves its successor', async () => {
  let record = { etag: 'v1', data: JSON.stringify({ app: 'orders', release: { generation: 'g' } }) }
  const { getApp, updateApp, fenceSettings } = createTableStore({ createClient: () => ({
    getEntity: async () => record,
    async updateEntity(patch, mode, { etag }) {
      if (patch.rowKey !== 'orders' || patch.partitionKey !== 'v1' || record.etag !== etag) throw conflict(412)
      record = { ...(mode === 'Merge' ? record : {}), ...patch, etag: 'v2' }
      return record
    },
  }) })
  const { service, table, rows, tick } = fixture(false, { getApp })
  const other = createDeployments({ table, getApp, now: () => Date.UTC(2026, 11, 13, 0, 6), fenceSettings })
  const remove = appEtag => other.transition({ app: 'orders', operation: 'delete', generation: 'g', appEtag })
  let successor
  await assert.rejects(service.saveSettings('orders', 'v1', async () => {
    tick(360_000)
    await assert.rejects(remove('v1'), { code: 'RECORD_MODIFIED' })
    successor = await remove('v2')
    await updateApp({ app: 'orders', displayName: 'late' }, 'v1')
  }), { code: 'RECORD_MODIFIED' })
  assert.equal(rows.get('active').deploymentId, successor.deploymentId)
  assert.equal(await other.blocked('orders'), true)
})

test('an abandoned delete admission cannot keep refresh blocked after the reservation expires', async () => {
  const { rows, service, messages, online } = fixture()
  online()
  rows.set('active', { partitionKey: 'orders', rowKey: 'active', operation: 'delete', etag: '"1"',
    deploymentId: 'orders.44444444-4444-4444-4444-444444444444', reservationUntil: '2026-12-12T00:00:00.000Z' })
  await service.refresh({ app: 'orders' })
  assert.equal(messages.length, 1)
  assert.equal(rows.get('active').deploymentId, messages[0])
})

test('lock diagnostics distinguish maintenance, stalled uploads and operator intervention without exposing internal fields', async () => {
  const logs = []
  const { rows, service, tick } = fixture(false, { log: text => logs.push(text) })
  const app = 'demo', startedAt = '2026-12-13T00:00:00.000Z'
  const deploymentId = 'demo.aaaaaaaa-aaaa-4444-aaaa-aaaaaaaaaaaa'
  rows.set('active', { partitionKey: app, action: 'route-revision', startedAt, deploymentId: 'maintenance.private' })
  assert.deepEqual(await service.activity(app), { kind: 'routing', startedAt })
  rows.set('active', { partitionKey: app, rowKey: 'active', deploymentId })
  const job = { partitionKey: app, rowKey: deploymentId, app, deploymentId, operation: 'deploy', status: 'building',
    createdAt: startedAt, requesterOid: 'private' }
  rows.set(deploymentId, job)
  assert.deepEqual(await service.activity(app), { kind: 'deploy', startedAt, deploymentId })
  tick(31 * 60_000)
  assert.equal((await service.activity(app)).longRunning, true)
  await service.reconcile()
  assert.match(logs.join(), /longRunning/)
  job.status = 'needsOperator'
  assert.equal((await service.activity(app)).kind, 'needsOperator')
  await service.reconcile()
  assert.match(logs.join(), /needsOperator/)
  rows.delete('active')
  job.status = 'failed'
  job.updatedAt = '2026-12-13T00:31:00.000Z'
  await service.reconcile()
  assert.match(logs.join(), /failed/)
  assert.equal((await service.activities()).get(app).kind, 'failed')
  tick(31 * 60_000)
  assert.equal((await service.activities()).has(app), false)
  assert.doesNotMatch(logs.join(), /private/)
  assert.equal(await service.activity(app), undefined)
})

test('only the pinned routing version admits requests during linking and records their target', async () => {
  const { rows, service } = fixture()
  const route = { version: 2, revision: 'demo--a', generation: 'g' }
  rows.set('active', { partitionKey: 'demo', deploymentId: 'switch' })
  const job = { partitionKey: 'demo', operation: 'promote', status: 'linking',
    workerStateJson: JSON.stringify({ routingVersion: 2, generation: 'g' }) }
  rows.set('switch', job)
  assert.equal(await service.blocked('demo'), true)
  assert.equal(await service.enter('demo', null, { ...route, mode: 'legacy' }), null)
  assert.equal(await service.enter('demo', null, { ...route, version: 1 }), null)
  const leave = await service.enter('demo', null, route)
  assert.equal(typeof leave, 'function')
  assert.equal([...rows.values()].find(r => r.rowKey?.startsWith('request.')).revision, 'demo--a')
  await leave()
  job.status = 'needsOperator'
  job.workerStateJson = JSON.stringify({ switch: true, routingVersion: 2, generation: 'g' })
  assert.equal(await service.enter('demo', null, route), null)
})

test('asset leases pin every candidate until the proxy finishes', async () => {
  const { rows, service } = fixture()
  const leave = await service.enter('demo', null, { version: 1, generation: 'g', revision: 'demo--c',
    assetRevisions: ['demo--b', 'demo--a'] })
  try {
    assert.equal([...rows.values()][0].assetRevisionsJson, '["demo--b","demo--a"]')
  } finally { await leave() }
})

test('request registrations span proxy work and reject racing switches without leaking rows', async () => {
  const { rows, service } = fixture()
  const finish = await service.enter('demo')
  assert.equal(rows.size, 1)
  rows.set('active', { partitionKey: 'demo', deploymentId: 'switch' })
  assert.equal(await service.enter('demo'), null)
  assert.equal(rows.size, 2)
  await finish()
  assert.equal(rows.size, 1)
})

test('refresh coalesces and only a complete snapshot from this generation is visible', async () => {
  const { service, rows, messages, online } = fixture()
  online()
  const request = { app: 'orders', requesterOid: 'owner', appEtag: '"a"' }
  await service.refresh(request)
  await service.refresh(request)
  assert.equal(messages.length, 1)
  assert.equal(rows.get(messages[0]).requesterAdmin, false)
  assert.equal((await service.revisions('orders', 'g')).status, 'refreshing')
  rows.delete('active')
  rows.set('revisions', { partitionKey: 'orders', rowKey: 'revisions', generation: 'g', prefix: 'rev.1.', count: 1, observedAt: 'time', status: 'ready' })
  rows.set('rev.1.0', { partitionKey: 'orders', rowKey: 'rev.1.0', data: '{"name":"orders--a"}' })
  const snapshot = await service.revisions('orders', 'g')
  assert.deepEqual(snapshot.items, [{ name: 'orders--a' }])
  rows.get('revisions').status = 'stale'
  const afterPageError = await service.revisions('orders', 'g')
  assert.equal(afterPageError.status, 'stale')
  assert.deepEqual(afterPageError.items, snapshot.items)
  assert.deepEqual((await service.revisions('orders', 'other')).items, [])
})

test('changes supersede only a refresh, including when the upload completes', async () => {
  for (const operation of ['promote', 'rollback', 'delete', 'deploy']) {
    const { service, rows } = fixture(false, { getApp: async () => ({ etag: 'v1', release: { generation: 'g' } }) })
    const app = 'orders'
    await service.refresh({ app, appEtag: 'v1' })
    const old = rows.get('active').deploymentId
    const result = operation === 'deploy'
      ? await service.complete(await service.get(app, (await service.start(app, 'developer', false)).deploymentId))
      : await service.transition({ app, operation, appEtag: 'v1', generation: 'g' })
    assert.equal(rows.get(old).status, 'expired')
    assert.equal(rows.get('active').deploymentId, result.deploymentId)
    await assert.rejects(service.transition({ app, operation: 'delete' }), { code: 'DEPLOYMENT_ACTIVE' })
  }
})

test('a lease race cannot replace an operator hold or touch the pending upload', async () => {
  const { service, rows, table } = fixture()
  const app = 'orders'
  await service.refresh({ app })
  const old = rows.get('active').deploymentId
  const { deploymentId } = await service.start(app, 'developer', false)
  const submit = table.submitTransaction.bind(table)
  table.submitTransaction = actions => {
    Object.assign(rows.get(old), { status: 'needsOperator', etag: '"2"' })
    return submit(actions)
  }
  await assert.rejects(service.complete(await service.get(app, deploymentId)), { code: 'DEPLOYMENT_ACTIVE' })
  assert.equal(rows.get('active').deploymentId, old)
  assert.equal(rows.get(deploymentId).status, 'awaitingUpload')
})

test('refresh completion during admission retries against the newly published inventory', async () => {
  for (const status of ['ready', 'mismatch']) {
    const { service, rows, table } = fixture()
    const app = 'orders'
    await service.refresh({ app })
    const get = table.getEntity
    table.getEntity = async (pk, key) => {
      const value = await get(pk, key)
      if (key === 'active') {
        rows.delete(key)
        rows.get(value.deploymentId).status = 'succeeded'
        rows.set('revisions', { partitionKey: app, generation: 'g', status })
      }
      return value
    }
    const command = service.transition({ app, operation: 'rollback', generation: 'g' })
    if (status === 'ready') assert.equal((await command).status, 'queued')
    else await assert.rejects(command, { code: 'REVISION_MISMATCH' })
  }
})

test('all instances see deletion and the traffic switch window but a build does not close production', async () => {
  const { service, rows } = fixture(false, { getApp: async () => ({ etag: 'v1', release: { generation: 'g' } }) })
  const { deploymentId } = await service.transition({ app: 'orders', operation: 'delete', generation: 'g', appEtag: 'v1' })
  const row = rows.get(deploymentId)
  assert.equal(row.generation, 'g')
  assert.equal(await service.blocked('orders'), true)
  Object.assign(row, { operation: 'deploy', status: 'building' })
  assert.equal(await service.blocked('orders'), false)
  row.status = 'needsOperator'
  row.workerStateJson = '{"submitted":true}'
  assert.equal(await service.blocked('orders'), false)
  row.workerStateJson = '{"pending":"switch"}'
  assert.equal(await service.blocked('orders'), true)
  row.status = 'linking'
  assert.equal(await service.blocked('orders'), true)
})

test('deactivation shares the lock, rejects a concurrent refresh and persists exact targets', async () => {
  const app = 'orders', generation = 'g'
  const release = { generation, resourceId: 'r', change: 'c' }
  const { rows, service } = fixture(false, { acaVerified: true, managedApps: new Set([app]), cleanupApps: new Set([app]),
    getApp: async () => ({ app, etag: 'v1', release }) })
  const command = { app, generation, operation: 'deactivate', appEtag: 'v1', requesterOid: 'admin', targetsJson: '["orders--a"]' }
  await service.refresh({ app })
  await assert.rejects(service.transition(command), { code: 'DEPLOYMENT_ACTIVE' })
  rows.delete('active')
  rows.set('revisions', { partitionKey: app, generation, status: 'mismatch' })
  await assert.rejects(service.transition(command), { code: 'REVISION_MISMATCH' })
  rows.set('revisions', { partitionKey: app, rowKey: 'revisions', generation, status: 'ready', prefix: 'rev.1.', count: 1 })
  rows.set('rev.1.0', { partitionKey: app, rowKey: 'rev.1.0', data: '{"name":"orders--a","active":true,"canDeactivate":true}' })
  release.assetHistory = { prod: [], stage: [{ revision: 'orders--a', expiresAt: Date.UTC(2026, 11, 13) + 60_000 }] }
  await assert.rejects(service.transition(command), { code: 'REVISION_MISMATCH' })
  delete release.assetHistory
  const { deploymentId } = await service.transition(command)
  assert.equal(rows.get(deploymentId).targetsJson, command.targetsJson)
  assert.equal(rows.get(deploymentId).requesterAdmin, true)
  assert.equal(rows.get('active').deploymentId, deploymentId)
})

test('manual permission rechecks inventory under lock without scheduling automatic cleanup', async () => {
  const app = 'orders', generation = 'g'
  const current = { app, etag: 'v1', release: { generation, change: 'c', resourceId: 'r' } }
  const options = { autoPrepare: true, manualDeactivate: true, acaVerified: true, getApp: async () => current }
  const command = { app, generation, operation: 'deactivate', appEtag: 'v1', requesterOid: 'admin', targetsJson: '["orders--a"]' }
  for (const policy of [{ manualDeactivate: false }, { acaVerified: false }, { autoPrepare: false }, { reservedApps: new Set([app]) }]) {
    const { service } = fixture(false, { ...options, ...policy })
    await assert.rejects(service.transition(command), { code: 'DEPLOYMENT_DISABLED' })
  }
  for (const managedApps of [new Set(), new Set([app])]) {
    const { service, rows } = fixture(false, { ...options, managedApps })
    await service.reconcile()
    assert.equal(rows.size, 0)
    await assert.rejects(service.transition({ ...command, operation: 'cleanup' }, ['create', {}]), { code: 'DEPLOYMENT_DISABLED' })
    rows.set('revisions', { partitionKey: app, rowKey: 'revisions', generation, status: 'ready', prefix: 'rev.1.', count: 1 })
    const item = { name: 'orders--a', active: true, canDeactivate: true }
    const row = { partitionKey: app, rowKey: 'rev.1.0', data: JSON.stringify({ ...item, protectedReason: '현재 PROD' }) }
    rows.set(row.rowKey, row)
    await assert.rejects(service.transition(command), { code: 'REVISION_MISMATCH' })
    row.data = JSON.stringify(item)
    const { deploymentId } = await service.transition(command)
    assert.equal(rows.get(deploymentId).targetsJson, command.targetsJson)
  }
})

test('release commands share the app lock with deploys and never create upload tickets', async () => {
  const { service, rows, messages, online } = fixture()
  online()
  const request = { app: 'orders', requesterOid: 'owner', operation: 'rollback', appEtag: '"a"', targetRevision: 'orders--a' }
  const { deploymentId } = await service.transition(request)
  assert.deepEqual(messages, [deploymentId])
  assert.equal(rows.get('active').deploymentId, deploymentId)
  assert.equal(rows.get(deploymentId).requesterAdmin, true)
  assert.equal(rows.get(deploymentId).blobName, undefined)
  await assert.rejects(service.transition(request), { code: 'DEPLOYMENT_ACTIVE' })
})

test('build inputs are removed by exact blob and ETag only after the deployment ends', async () => {
  const { rows, removed, service, tick } = fixture(true)
  const { deploymentId } = await service.start('orders', 'developer', false)
  await service.complete(await service.get('orders', deploymentId))
  await service.reconcile()
  assert.deepEqual(removed, [])
  rows.get(deploymentId).status = 'succeeded'
  await service.reconcile()
  assert.deepEqual(removed, [])
  tick(11 * 60_000)
  await service.reconcile()
  await service.reconcile()
  assert.deepEqual(removed, [[`${deploymentId}.tar.gz`, '"blob"']])
})

test('operator cases retain their record and lock but not their source after a day', async () => {
  const { rows, removed, service, tick } = fixture(true)
  const { deploymentId } = await service.start('orders', 'developer', false, undefined, 'gateway')
  await service.complete(await service.get('orders', deploymentId))
  rows.get(deploymentId).status = 'needsOperator'
  await service.reconcile()
  assert.deepEqual(removed, [])
  tick(86400_001)
  await service.reconcile()
  assert.deepEqual(removed, [[`${deploymentId}.tar.gz`, '"blob"']])
  assert.equal(rows.get(deploymentId).status, 'needsOperator')
  assert.equal(rows.get('active').deploymentId, deploymentId)
})

test('complete atomically locks app and pins source; dropped queue sends reconcile, retries do not rebuild', async () => {
  const { rows, messages, service, tick, online, properties } = fixture()
  const start = () => service.start('own', 'developer', false)
  const { deploymentId, uploadUrl } = await start()
  assert.match(uploadUrl, /\?sig=/)
  const row = await service.get('own', deploymentId)
  assert.equal(row.blobName, `${deploymentId}.tar.gz`)
  assert.doesNotMatch(JSON.stringify(row), /sig=|https:/)
  assert.equal((await service.complete(row)).status, 'queued')
  assert.equal(rows.get('active').deploymentId, deploymentId)
  const queued = rows.get(deploymentId)
  assert.deepEqual([queued.sourceSize, queued.sourceEtag], [100, '"blob"'])
  const second = await start()
  await assert.rejects(service.complete(await service.get('own', second.deploymentId)), { status: 409 })
  online()
  tick(6 * 60_000)
  await service.reconcile()
  assert.deepEqual(messages, [deploymentId])
  properties.etag = '"another"'
  assert.equal((await service.complete(row)).status, 'queued')
  assert.deepEqual(messages, [deploymentId])
  assert.equal(rows.get(deploymentId).sourceEtag, '"blob"')
})

test('expired, empty, missing, non-block and oversized uploads never enter the queue', async () => {
  const { rows, service, tick, properties } = fixture()
  const { deploymentId } = await service.start('own', 'developer', false)
  const row = await service.get('own', deploymentId)
  properties.missing = true
  await assert.rejects(service.complete(row), { status: 409, code: 'UPLOAD_MISSING' })
  delete properties.missing
  for (const [changes, status] of [[{ contentLength: 32 * 1024 ** 2 + 1 }, 413],
    [{ contentLength: 0 }, 400], [{ contentLength: 1, etag: '' }, 400], [{ etag: '"1"', blobType: 'PageBlob' }, 400]]) {
    Object.assign(properties, changes)
    await assert.rejects(service.complete(row), { status })
  }
  tick(600_000)
  await assert.rejects(service.complete(row), { status: 410 })
  assert.equal(rows.get(deploymentId).status, 'expired')
  assert.equal(rows.has('active'), false)
})

test('relay ticket skips SAS; old and expired tickets cannot upload through Gateway', async () => {
  const { service, tick } = fixture()
  const sas = await service.start('own', 'developer', false)
  const relay = await service.start('own', 'developer', false, undefined, 'gateway')
  assert.equal(relay.uploadMode, 'gateway')
  assert.equal(relay.uploadUrl, undefined)
  await assert.rejects(service.upload(await service.get('own', sas.deploymentId), []), { status: 409 })
  tick(600_001)
  await assert.rejects(service.upload(await service.get('own', relay.deploymentId), []), { status: 410 })
})

test('registry cleanup discovers opted-in releases and rechecks policy under the app lock', async () => {
  const app = 'orders', release = { generation: 'g', resourceId: 'aca', change: 'c' }
  const current = { app, etag: 'v1', release, deploymentPolicy: { provisioning: 'automatic', autoCleanup: true } }
  const options = { policySource: 'registry', acaVerified: true, autoPrepare: true, manualDeactivate: true,
    listApps: async () => [current], getApp: async () => current }
  for (const override of [{}, { manualDeactivate: false }, { autoPrepare: false }, { acaVerified: false },
    { reservedApps: new Set([app]) }, { getApp: async () => ({ ...current, deploymentPolicy: undefined }) }]) {
    const { service, rows } = fixture(false, { ...options, ...override })
    await service.reconcile()
    assert.equal(rows.has('cleanup-schedule'), !Object.keys(override).length)
  }
  const manual = { ...current, deploymentPolicy: { provisioning: 'manual', autoCleanup: true } }
  const denied = fixture(false, { ...options, autoPrepare: false, manualDeactivate: false,
    listApps: async () => [manual], getApp: async () => manual })
  await denied.service.reconcile()
  assert.equal(denied.rows.size, 0)
  manual.release = { ...release, cleanupAuthorized: true }
  const { service, rows } = fixture(false, { ...options, autoPrepare: false, manualDeactivate: false,
    listApps: async () => [manual], getApp: async () => manual })
  await service.reconcile()
  assert.equal(rows.get(rows.get('active').deploymentId).operation, 'cleanup')
  const revoked = fixture(false, { ...options, getApp: async () => revoked.rows.has('active')
    ? { ...current, deploymentPolicy: { provisioning: 'automatic', autoCleanup: false } } : current })
  await revoked.service.reconcile()
  assert.equal(revoked.rows.size, 0)
})

test('a locked settings write fails closed when the registry policy is missing or unreadable', async () => {
  const app = 'orders'
  const unavailable = new Error('unavailable')
  for (const getApp of [async () => ({ app, etag: 'v1', release: {} }), async () => { throw unavailable }]) {
    const { service, rows } = fixture(false, { policySource: 'registry', getApp })
    await assert.rejects(service.saveSettings(app, 'v1', () => 'saved'), e => e === unavailable || e.code === 'APP_MIGRATION_REQUIRED')
    assert.equal(rows.has('active'), false)
  }
})

test('registry operations cannot hand off a stale upload or bypass automatic delete permission', async () => {
  const app = 'orders', generation = 'g'
  const record = { app, stage: 'dev', etag: 'v1', release: { generation, resourceId: 'aca', change: 'c' },
    deploymentPolicy: { provisioning: 'automatic', autoCleanup: false } }
  const { service, rows } = fixture(false, { policySource: 'registry', acaVerified: true, autoPrepare: true,
    getApp: async name => name === app ? record : undefined })
  await assert.rejects(service.transition({ app, operation: 'delete', generation, appEtag: 'v1' }), { code: 'DEPLOYMENT_DISABLED' })
  const { deploymentId } = await service.start(app, 'developer', false, undefined, 'gateway', 'v1')
  delete record.deploymentPolicy
  await assert.rejects(service.complete(await service.get(app, deploymentId)), { code: 'DEPLOYMENT_DISABLED' })
  assert.equal(rows.get(deploymentId).status, 'awaitingUpload')
})

test('reconcile queues separate system cleanup after successful switches and once daily across replicas', async () => {
  const app = 'orders', generation = 'g'
  const record = { app, etag: 'v1', release: { generation, resourceId: 'resource' } }
  const options = { cleanupApps: new Set([app]), getApp: async () => record }
  const { service, rows, messages, table, online, tick } = fixture(false, options)
  online()
  const replica = createDeployments({ ...options, table, now: () => Date.UTC(2026, 11, 13), enqueue: async id => messages.push(id) })
  for (const operation of ['deploy', 'promote', 'rollback']) {
    const { deploymentId } = operation === 'deploy'
      ? await service.complete(await service.get(app, (await service.start(app, 'owner', false)).deploymentId))
      : await service.transition({ app, operation })
    const source = rows.get(deploymentId)
    record.release.change = `${deploymentId}/switch`
    record.etag += 'x'
    const before = messages.length
    await service.reconcile()
    assert.equal(messages.length, before)
    rows.delete('active')
    source.status = 'succeeded'
    await Promise.all([service.reconcile(), replica.reconcile()])
    assert.equal(messages.length, before + 1)
    const job = rows.get(messages.at(-1))
    assert.equal(job.operation, 'cleanup')
    assert.equal(job.requesterOid, 'system')
    assert.equal(job.requesterAdmin, false)
    assert.equal(job.generation, generation)
    assert.equal(job.appEtag, record.etag)
    assert.equal(job.targetsJson, undefined)
    job.status = 'failed'
    rows.delete('active')
    await replica.reconcile()
    assert.equal(messages.length, before + 1)
    assert.equal(source.status, 'succeeded')
  }
  tick(86400_000 - 1)
  await service.reconcile()
  assert.equal(messages.length, 6)
  tick(1)
  await service.refresh({ app })
  await service.reconcile()
  assert.equal(rows.get(rows.get('active').deploymentId).operation, 'refresh')
  rows.delete('active')
  rows.get(messages.at(-1)).status = 'succeeded'
  await service.reconcile()
  assert.equal(messages.length, 8)
  assert.equal(rows.get(messages.at(-1)).operation, 'cleanup')
})

test('cleanup defaults off and a missed queue send retries the original job, not another cleanup', async () => {
  const app = 'orders'
  const options = { getApp: async () => ({ app, etag: 'v1', release: { generation: 'g', change: 'migration', resourceId: 'r' } }) }
  const { service, rows, online, messages, tick } = fixture(false, { ...options, cleanupApps: new Set([app]) })
  const disabled = fixture(false, options)
  await disabled.service.reconcile()
  assert.equal(disabled.rows.size, 0)
  await assert.rejects(disabled.service.transition({ app, operation: 'cleanup' }), { code: 'DEPLOYMENT_DISABLED' })
  await service.reconcile()
  const id = rows.get('active').deploymentId
  online()
  tick(6 * 60_000)
  await service.reconcile()
  assert.deepEqual(messages, [id])
  assert.equal(rows.get(id).operation, 'cleanup')
})

test('reconciliation ignores live leases and operator holds, expires idle uploads and retains outcomes 30 days', async () => {
  const { rows, messages, service, tick, online } = fixture()
  const start = () => service.start('own', 'developer', false)
  const idle = (await start()).deploymentId
  const working = (await start()).deploymentId
  const operator = (await start()).deploymentId
  Object.assign(rows.get(working), { status: 'building', leaseUntil: '2026-12-13T01:00:00.000Z' })
  Object.assign(rows.get(operator), { status: 'needsOperator' })
  rows.set('target', { partitionKey: 'own', rowKey: 'target', resourceId: 'approved' })
  rows.set('active', { partitionKey: 'own', rowKey: 'active', deploymentId: operator })
  online()
  tick(600_001)
  await service.reconcile()
  assert.equal(rows.get(idle).status, 'expired')
  assert.deepEqual(messages, [])
  tick(30 * 24 * 60 * 60 * 1000)
  await service.reconcile()
  assert.deepEqual(messages, [working])
  assert.equal(rows.has(idle), false)
  assert.deepEqual([rows.get('active').deploymentId, rows.has(operator), rows.get('target').resourceId], [operator, true, 'approved'])
})
