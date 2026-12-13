import assert from 'node:assert/strict'
import test from 'node:test'
import { runDeployment } from '../worker.mjs'

const app = 'test-starter', id = `${app}.01234567-aaaa-4bbb-8ccc-123456789abc`
const digest = `sha256:${'a'.repeat(64)}`
function trial(app = 'test-starter', id = `${app}.01234567-aaaa-4bbb-8ccc-123456789abc`) {
  const record = { app, deploymentId: id, blobName: `${id}.tar.gz`, sourceEtag: '"0x123"', status: 'queued' }
  let slot, candidate, row = { staticUpstream: null, etag: 'a' }
  const writes = []
  const pilot = {
    address: () => ({ id: '/reserved/candidate', upstream: 'https://candidate.internal.example' }),
    matchesPriorTarget: (marker, resourceId) => pilot.address(marker).id === resourceId,
    inspect: async () => candidate, create: async () => { writes.push('create'); candidate = { ready: true } },
    probe: async () => { writes.push('probe') },
  }
  const f = { record, polls: 1, pause: async () => {}, guard: async () => {}, authorize: async () => row,
    target: async () => slot, claimTarget: async (_, resourceId) => { slot = { resourceId, originDeploymentId: id } },
    save: async p => Object.assign(record, structuredClone(p)),
    link: async (_, upstream, etag, marker) => {
      assert.equal(etag, row.etag)
      row = { staticUpstream: upstream, candidateDeploymentId: marker, etag: row.etag + '1' }
      writes.push(upstream ? 'switch' : 'rollback'); return row.etag
    },
    cloud: { pilot, registry: 'example', findRun: async (_, o) => o?.preflight ? null : 'r1', startRun: async () => {},
      getRun: async () => ({ runId: 'r1', status: 'Succeeded', outputImages: [{ registry: 'example', repository: app, tag: 'r1', digest }] }),
      publishedDigest: async () => digest },
  }
  return { f, writes, pilot, row: () => row, occupy: () => {slot = {resourceId:'other',originDeploymentId:'other'} } }
}
test('pilot reserves a candidate, checks it, and switches the marked Gateway row without an ACA patch', async () => {
  const { f, writes, row } = trial()
  await runDeployment(f)
  assert.equal(f.record.status, 'succeeded')
  assert.deepEqual(writes, ['create','probe','switch','probe'])
  assert.equal(row().candidateDeploymentId, id)
})
test('retained slot or manually linked upstream prevents candidate creation', async () => {
  for (const blocked of ['retained', 'manual']) {
    const { f, occupy, row, writes } = trial()
    if (blocked === 'retained') occupy()
    else row().staticUpstream = 'https://manual.internal.example'
    await runDeployment(f)
    assert.notEqual(f.record.status, 'succeeded')
    assert.deepEqual(writes, [])
  }
})

test('lost create and switch responses reconcile without replaying either write', async () => {
  const { f, pilot, writes } = trial()
  const create = pilot.create, link = f.link
  pilot.create = async (...args) => { await create(...args); throw Error('lost response') }
  f.link = async (...args) => { await link(...args); throw Error('lost response') }
  await runDeployment(f)
  assert.equal(f.record.status, 'succeeded')
  assert.deepEqual(writes, ['create','probe','switch','probe'])
})

for (const healthy of [true, false]) test(`previous group migration keeps the active app if the new probe fails (healthy=${healthy})`, async () => {
  const { f, pilot, row } = trial()
  const previous = id.replace('aaaa', 'bbbb')
  const address = pilot.address
  pilot.address = key => key === previous ? { id: '/new-group/old', upstream: 'https://old.internal' } : address(key)
  pilot.matchesPriorTarget = (key, resourceId) => key === previous && resourceId === '/old-group/old'
  Object.assign(row(), { staticUpstream: 'https://old.internal/', candidateDeploymentId: previous })
  const active = { resourceId: '/old-group/old', originDeploymentId: previous }
  const slots = new Map([['target', active]])
  f.target = async (_, key = 'target') => slots.get(key)
  f.claimTarget = async (_, resourceId, key = 'target') => {
    assert.ok(!slots.has(key))
    slots.set(key, { resourceId, originDeploymentId: id })
  }
  if (!healthy) pilot.probe = async () => { throw Error('unhealthy') }
  await runDeployment(f)
  assert.equal(slots.size, 2)
  assert.deepEqual(slots.get('target'), active)
  assert.equal(slots.get('target-alt').resourceId, address(id).id)
  assert.equal(row().candidateDeploymentId, healthy ? id : previous)
  assert.equal(row().staticUpstream, healthy ? address(id).upstream : 'https://old.internal/')
  assert.equal(f.record.status === 'succeeded', healthy)
})

test('failed final probe only rolls back the marked write with its original receipt', async () => {
  for (const change of ['none','concurrent','lost receipt']) {
    const { f, pilot, writes, row } = trial()
    const link = f.link
    if (change === 'lost receipt') f.link = async (...args) => { await link(...args); throw Error('lost') }
    pilot.probe = async () => {
      if (writes.includes('switch')) {
        if (change === 'concurrent') { row().candidateDeploymentId = undefined; row().etag = 'b' }
        throw Error('unhealthy')
      }
    }
    await runDeployment(f)
    assert.equal(writes.includes('rollback'), change === 'none')
    assert.equal(f.record.status, change === 'none' ? 'failed' : 'needsOperator')
  }
})

test('a different app cannot launch a build or reserve a candidate', async () => {
  const { f, writes } = trial()
  f.record.app = 'other'
  f.record.deploymentId = id.replace(app, 'other')
  f.record.blobName = `${f.record.deploymentId}.tar.gz`
  f.cloud.startRun = async () => assert.fail('unexpected build')
  await runDeployment(f)
  assert.equal(f.record.errorCode, 'NOT_PILOT_APP')
  assert.deepEqual(writes, [])
})

test('a trusted development app gets its own candidate and preview without promotion', async () => {
  const { f, row } = trial('orders')
  f.cloud.trustedApps = true
  await runDeployment(f)
  assert.equal(f.record.status, 'succeeded')
  assert.equal(f.record.appPath, '/app/orders/')
  assert.equal(row().candidateDeploymentId, f.record.deploymentId)
})

test('a definite build failure does not consume a candidate slot', async () => {
  const { f } = trial()
  f.cloud.getRun = async () => ({ status: 'Failed', runId: 'r1' })
  await runDeployment(f)
  assert.equal(f.record.errorCode, 'BUILD_FAILED')
  assert.equal(await f.target(app), undefined)
})

test('uncertain candidate identity after PUT retains the deployment lock', async () => {
  const { f, pilot, writes } = trial()
  pilot.inspect = async () => {
    if (writes.includes('create')) throw Object.assign(Error(), { safeCode: 'TARGET_NOT_OWNED' })
  }
  await runDeployment(f)
  assert.equal(f.record.status, 'needsOperator')
})

test('resuming after confirmed switch rolls back a candidate no longer ready', async () => {
  const { f, pilot, writes } = trial()
  const save = f.save
  f.save = async p => {
    await save(p)
    if (p.workerState.switchedEtag) throw Error('restart')
  }
  await assert.rejects(runDeployment(f), /LEASE_LOST/)
  f.save = save
  pilot.inspect = async () => ({ ready: false })
  await runDeployment(f)
  assert.equal(f.record.status, 'failed')
  assert.ok(writes.includes('rollback'))
})
