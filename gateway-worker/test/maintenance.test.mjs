import test from 'node:test'
import assert from 'node:assert/strict'
import { migrate, retention, drain, restorePrevious } from '../maintenance.mjs'
import { maintain } from '../operator.mjs'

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
  revisions[3].properties.template.containers[0].image = 'r/demo:mutable'
  assert.deepEqual(retention(release, aca, revisions, [{ digest: other, lastUpdatedOn: new Date(0) }]).images, [])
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
