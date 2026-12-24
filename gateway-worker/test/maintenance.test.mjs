import test from 'node:test'
import assert from 'node:assert/strict'
import { migrate, retention, drain, restorePrevious } from '../maintenance.mjs'
import { maintain } from '../operator.mjs'
import * as operator from '../operator.mjs'

test('one-off worker only routes an explicitly selected app, CLI only imports policies', () => {
  const env = { AZURE_CLIENT_ID: 'worker', DEPLOYMENT_MANAGED_APPS: 'other' }
  assert.equal(typeof operator.operatorContext, 'function')
  const worker = operator.operatorContext(env, 'worker', 'route-revision', 'demo')
  assert.equal(worker.env.DEPLOYMENT_MANAGED_APPS, 'demo')
  assert.equal(worker.env.DEPLOYMENT_AUTO_PREPARE, 'false')
  assert.equal(operator.operatorContext({}, 'cli', 'policy-import', 'demo').credential.constructor.name, 'AzureCliCredential')
  for (const [mode, action, name] of [['worker', 'retain', 'demo'], ['worker', 'purge-images', 'demo'],
    ['worker', 'route-confirm', 'demo,other'], ['cli', 'route-revision', 'demo'], ['worker', 'policy-import', 'demo']])
    assert.throws(() => operator.operatorContext(env, mode, action, name))
  assert.throws(() => operator.operatorContext(env, undefined, 'route-confirm', 'demo'))
})

const digest = `sha256:${'a'.repeat(64)}`
const other = `sha256:${'b'.repeat(64)}`
const oid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const row = { app: 'demo', stage: 'live', access: 'all', enabled: true, members: [], staticUpstream: 'https://old/', apis: [] }
const aca = { id: 'target', generation: `demo.${oid}`, upstream: 'https://demo.internal.example', stageUpstream: 'https://demo---stage.internal.example',
  change: `demo.${oid}/switch`, traffic: [{ revisionName: 'demo--a', weight: 100, label: 'prod' }] }
test('migration keeps live policy independent, requires explicit developer and preserves dev-only routing', () => {
  assert.throws(() => migrate(row, aca, digest))
  assert.throws(() => migrate(row, { ...aca, generation: 'foreign' }, digest, [oid]), /INVALID_MIGRATION/)
  const live = migrate(row, aca, digest, [oid])
  assert.equal(live.release.prodRevision, 'demo--a')
  assert.deepEqual(live.members, [])
  assert.deepEqual(live.release.development.members, [{ oid, upn: null }])
  assert.throws(() => migrate(live, aca, digest, [oid]))
  const dev = migrate({ ...row, stage: 'dev', members: [{ oid, upn: null }] }, { ...aca, traffic: [
    { revisionName: 'demo--base', weight: 100 }, { revisionName: 'demo--a', weight: 0, label: 'stage' },
  ] }, digest)
  assert.equal(dev.staticUpstream, null)
  assert.equal(dev.release.prodRevision, null)
  assert.equal(dev.release.stageUpstream, aca.stageUpstream)
})

test('retention protects pinned revisions and every referenced digest even when inactive', () => {
  const release = { stageRevision: 'demo--a', previousRevision: 'demo--b', prodDigest: digest }
  const revisions = ['a', 'b', 'c', 'd'].map(x => ({ name: `demo--${x}`, properties: { active: x !== 'd',
    createdTime: '2020-01-01', template: { containers: [{ image: `r/demo@${digest}` }] } } }))
  const plan = retention(release, aca, revisions, [digest, other].map(digest => ({ digest, lastUpdatedOn: new Date(0), tags: [] })))
  assert.deepEqual(plan, { deactivate: ['demo--c'], images: [other] })
  release.assetHistory = { stage: [{ revision: 'demo--c', expiresAt: Date.now() + 60_000 }], prod: [] }
  assert.deepEqual(retention(release, aca, revisions, []).deactivate, [])
  revisions[3].properties.template.containers[0].image = 'r/demo:mutable'
  assert.deepEqual(retention(release, aca, revisions, [{ digest: other, lastUpdatedOn: new Date(0) }]).images, [])
})

test('drain covers all historical candidates and fails closed on unreadable leases', async () => {
  const row = { rowKey: 'request.1', revision: 'demo--new', assetRevisionsJson: '["demo--a","demo--b"]' }
  const table = { listEntities: () => [row] }
  const check = revision => drain(table, 'demo', async () => {}, 1, { revision })
  await check('demo--c')
  await assert.rejects(check('demo--b'), /DRAIN_TIMEOUT/)
  row.assetRevisionsJson = '{'
  await assert.rejects(check('demo--c'), /DRAIN_TIMEOUT/)
})

test('drain waits across gateway replicas and never ignores a stale request', async () => {
  let busy = true
  const table = { listEntities: () => busy ? [{ rowKey: 'request.1' }] : [] }
  await assert.rejects(drain(table, 'demo', async () => {}, 1), /DRAIN_TIMEOUT/)
  busy = false
  await drain(table, 'demo', async () => {}, 1)
})

test('rollback reads the last committed transition and rejects foreign generations', async () => {
  const release = { generation: 'g', resourceId: 'target', historyId: `demo.${oid}`, prodRevision: 'demo--b',
    prodDigest: other, previousRevision: 'demo--a', previousSettings: { displayName: 'changed' } }
  const snapshot = { ...release, previousDigest: digest, previousSettings: { displayName: 'original' } }
  const table = { getEntity: async () => ({ data: JSON.stringify(snapshot) }) }
  const restored = await restorePrevious(table, { ...row, release })
  assert.equal(restored.release.previousSettings.displayName, 'original')
  assert.equal(restored.release.previousDigest, digest)
  await assert.rejects(restorePrevious(table, { ...row, release: { ...release, historyId: undefined } }), /HISTORY_MISSING/)
  snapshot.generation = 'foreign'
  await assert.rejects(restorePrevious(table, { ...row, release }), /HISTORY_MISMATCH/)
})

test('expired request leases are reclaimed conditionally, a renewal collision blocks the drain', async () => {
  const stale = { rowKey: 'request.1', etag: 'old', leaseUntil: '2000-01-01T00:00:00Z' }
  let renewed = true
  const table = { listEntities: () => [stale], deleteEntity: async (app, key, options) => {
    assert.equal(options.etag, 'old')
    if (renewed) throw Object.assign(Error(), { statusCode: 412 })
  } }
  await assert.rejects(drain(table, 'demo', async () => {}, 1), /DRAIN_TIMEOUT/)
  renewed = false
  await drain(table, 'demo', async () => {}, 1)
})

test('maintenance lock recovery requires exact owner and cannot release a deployment lock', async () => {
  const owner = `maintenance.${oid}`
  let released = false
  const opts = { action: 'unlock', app: 'demo', cloud: { targetId: () => 'target' }, stopped: owner,
    deployments: { getEntity: async () => ({ deploymentId: owner, etag: 'l', startedAt: '2020-01-01' }),
      deleteEntity: async (app, key, options) => { assert.equal(options.etag, 'l'); released = true } } }
  const { confirm } = await maintain(opts)
  await assert.rejects(maintain({ ...opts, apply: confirm, stopped: `demo.${oid}` }))
  assert.equal(released, false)
  await maintain({ ...opts, apply: confirm })
  assert.equal(released, true)
})

function routingFixture() {
  let data = migrate(row, aca, digest, [oid]), etag = '1', lock
  const opts = { app: 'demo',
    apps: {
      getEntity: async () => ({ data: JSON.stringify(data), etag }),
      updateEntity: async (entity, mode, condition) => {
        if (condition.etag !== etag) throw Object.assign(Error('stale write'), { statusCode: 412 })
        data = JSON.parse(entity.data)
        etag += '1'
        return { etag }
      },
    },
    deployments: {
      getEntity: async () => { if (lock) return lock; throw Object.assign(Error(), { statusCode: 404 }) },
      createEntity: async entity => (lock = { ...entity, etag: 'lock' }),
      deleteEntity: async (_, key, condition) => { assert.equal(condition.etag, lock.etag); lock = null }, listEntities: () => [],
    },
    cloud: { registry: 'r', targetId: () => aca.id, app: async () => ({ ...aca, ready: true, snapshot: 'a' }),
      revision: async () => ({ ready: true, image: `r/demo@${digest}` }),
      probe: async () => ({ prod: 'a', stage: 'b' }), probeRoute: async (_, { preview }) => preview ? 'b' : 'a' },
  }
  return { opts, get data() { return data }, get lock() { return lock } }
}

test('route-cancel fences a stopped pre-save writer before unlocking and refuses drift', async () => {
  const f = routingFixture()
  const { apps, cloud } = f.opts
  const save = apps.updateEntity
  let delayed
  apps.updateEntity = async (...args) => { delayed = () => save(...args); throw Error('stopped') }
  const command = { ...f.opts, action: 'route-revision' }
  const original = await apps.getEntity()
  await assert.rejects(maintain({ ...command, apply: (await maintain(command)).confirm }), /stopped/)
  apps.updateEntity = save
  const cancel = { ...f.opts, action: 'route-cancel', stopped: f.lock.deploymentId }
  await assert.rejects(maintain({ ...cancel, stopped: 'wrong' }), /TARGET_CHANGED/)
  await assert.rejects(maintain({ ...cancel, cloud: { ...cloud, app: async () => ({ ...await cloud.app(), snapshot: 'changed' }) } }), /TARGET_CHANGED/)
  await assert.rejects(maintain({ ...cancel, apps: { ...apps, getEntity: async () => ({ ...original, etag: 'changed' }) } }), /TARGET_CHANGED/)
  const { confirm } = await maintain(cancel)
  assert.ok(f.lock)
  await assert.rejects(maintain({ ...cancel, apply: confirm, apps: { ...apps, updateEntity: async () => { throw Error('lost') } } }), /lost/)
  assert.ok(f.lock)
  let marker
  apps.updateEntity = async (entity, ...args) => {
    const result = await save(entity, ...args)
    marker = entity.routingCancelled
    throw Error(`lost after ${result.etag}`)
  }
  await assert.rejects(maintain({ ...cancel, apply: confirm }), /lost after/)
  const read = apps.getEntity
  apps.getEntity = async () => ({ ...await read(), routingCancelled: marker })
  await maintain({ ...cancel, apply: (await maintain(cancel)).confirm })
  assert.equal(f.lock, null)
  await assert.rejects(delayed(), /stale write/)
  assert.equal((await apps.getEntity()).data, original.data)
})

test('policy import verifies the existing release, preserves live settings and refuses replacement', async () => {
  const f = routingFixture()
  const command = { ...f.opts, action: 'policy-import', provisioning: 'automatic', autoCleanup: false }
  const before = structuredClone(f.data)
  const plan = await maintain(command)
  assert.equal(f.data.deploymentPolicy, undefined)
  await assert.rejects(maintain({ ...command, provisioning: 'manual', apply: plan.confirm }), /PLAN_CHANGED/)
  await maintain({ ...command, apply: plan.confirm })
  assert.deepEqual(f.data, { ...before, deploymentPolicy: { provisioning: 'automatic', autoCleanup: false } })
  await assert.rejects(maintain(command), /POLICY_EXISTS/)
})

test('operator round trip changes routing only and refuses a stale plan or drifted traffic', async () => {
  const f = routingFixture()
  const { opts } = f
  const original = structuredClone(f.data)
  await assert.rejects(maintain({ ...opts, action: 'route-revision', cloud: { ...opts.cloud, probeRoute: async () => 'other' } }), /ROUTE_MISMATCH/)
  for (const [mode, version] of [['revision', 1], ['legacy', 2]]) {
    const command = { ...opts, action: `route-${mode}` }
    const plan = await maintain(command)
    assert.equal(f.data.release.routing?.version ?? 0, version - 1)
    const pending = await maintain({ ...command, apply: plan.confirm })
    assert.deepEqual(f.data.release.routing, { mode, version, generation: aca.generation })
    assert.equal(f.lock.deploymentId, pending.owner)
    await assert.rejects(maintain({ ...opts, action: 'route-confirm', fleetVerified: 'wrong' }), /TARGET_CHANGED/)
    f.data.enabled = false
    await assert.rejects(maintain({ ...opts, action: 'route-confirm', fleetVerified: pending.owner }), /TARGET_CHANGED/)
    f.data.enabled = true
    const source = f.lock.sourceEtag
    f.lock.sourceEtag = 'other'
    await assert.rejects(maintain({ ...opts, action: 'route-confirm', fleetVerified: pending.owner }), /TARGET_CHANGED/)
    f.lock.sourceEtag = source
    await assert.rejects(maintain({ ...opts, action: 'route-cancel', stopped: pending.owner }), /TARGET_CHANGED/)
    await maintain({ ...opts, action: 'route-confirm', fleetVerified: pending.owner })
    assert.equal(f.lock, null)
    await assert.rejects(maintain({ ...command, apply: plan.confirm }))
  }
  delete f.data.release.routing
  assert.deepEqual(f.data, original)
  opts.cloud.app = async () => ({ ...aca, ready: true, snapshot: 'a', traffic: [] })
  await assert.rejects(maintain({ ...opts, action: 'route-revision' }), /TARGET_CHANGED/)
})

test('selective drain ignores unrelated leases but protects a previous bundle request', async () => {
  const table = { listEntities: () => [{ rowKey: 'request.1', revision: 'demo--b', assetRevision: 'demo--a',
    leaseUntil: new Date(Date.now() + 60000).toISOString() }] }
  await drain(table, 'demo', async () => {}, 1, { revision: 'demo--c' })
  await assert.rejects(drain(table, 'demo', async () => {}, 1, { revision: 'demo--a' }), /DRAIN_TIMEOUT/)
})

test('operator ties migration to reviewed source and target, locks only on apply and writes once', async () => {
  let saved, lock, etag = 'v1'
  const writes = []
  const missing = () => { throw Object.assign(Error(), { statusCode: 404 }) }
  const opts = {
    action: 'migrate', app: 'demo', developers: [oid], digest,
    apps: {
      getEntity: async (pk, key) => key === 'demo' ? { data: JSON.stringify(row), etag } : missing(),
      updateEntity: async (entity, mode, options) => {
        assert.equal(options.etag, 'v1')
        saved = JSON.parse(entity.data)
      },
    },
    deployments: {
      getEntity: async (pk, key) => key === 'active' && lock ? lock : missing(),
      listEntities: () => [],
      createEntity: async item => {
        writes.push(item.rowKey)
        if (item.rowKey === 'active') lock = { ...item, etag: 'l' }
        return { etag: 'l' }
      },
      deleteEntity: async () => { lock = null },
    },
    cloud: { registry: 'r', targetId: () => aca.id, app: async () => ({ ...aca, ready: true, snapshot: 'a' }),
      revision: async () => ({ ready: true, image: `r/demo@${digest}` }), probe: async () => {}, probeRoute: async () => {} },
  }
  const plan = await maintain(opts)
  assert.deepEqual(writes, [])
  etag = 'changed'
  await assert.rejects(maintain({ ...opts, apply: plan.confirm }), /PLAN_CHANGED/)
  etag = 'v1'
  await maintain({ ...opts, apply: plan.confirm })
  assert.equal(saved.staticUpstream, aca.upstream)
  assert.equal(lock, null)
  assert.equal(writes[0], 'active')
})

test('cleanup keeps platform manifests referenced by multi-architecture images', () => {
  const revisions = [{ name: 'demo--a', properties: { template: { containers: [{ image: `r/demo@${digest}` }] } } }]
  assert.deepEqual(retention({}, aca, revisions, [{ digest, relatedArtifacts: [{ digest: other }] },
    { digest: other, lastUpdatedOn: new Date(0), tags: [] }]).images, [])
})

test('purge rechecks the exact digest before deletion and skips newly tagged images', async () => {
  const deleted = []
  let lock, scans = 0
  const opts = { action: 'purge-images', app: 'demo',
    apps: { getEntity: async () => ({ etag: 'v1', data: JSON.stringify({ ...row,
      release: { generation: aca.generation, resourceId: aca.id, change: aca.change, prodDigest: digest, prodRevision: 'demo--a', stageRevision: 'demo--a' } }) }) },
    deployments: {
      getEntity: async () => { if (lock) return lock; throw Object.assign(Error(), { statusCode: 404 }) },
      createEntity: async item => (lock = { ...item, etag: 'l' }), listEntities: () => [],
      deleteEntity: async () => { lock = null },
    },
    cloud: { targetId: () => aca.id, app: async () => ({ ...aca, ready: true, snapshot: 'a' }),
      listRevisions: async () => [{ name: 'demo--a', properties: { template: { containers: [{ image: `r/demo@${digest}` }] } } }] },
    repository: {
      listManifestProperties: () => [{ digest: other, tags: ++scans === 3 ? ['keep'] : [], lastUpdatedOn: new Date(0) }],
      getArtifact: d => ({ delete: async () => deleted.push(d) }),
    },
  }
  const { confirm } = await maintain(opts)
  await assert.rejects(maintain({ ...opts, apply: confirm }), /PLAN_CHANGED/)
  assert.deepEqual(deleted, [])
  await maintain({ ...opts, apply: confirm })
  assert.deepEqual(deleted, [other])
})
