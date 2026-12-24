import test from 'node:test'
import assert from 'node:assert/strict'
import { runDeployment, resultDigest } from '../worker.mjs'
import { processMessage } from '../job.mjs'

const digest = `sha256:${'a'.repeat(64)}`
const id = 'demo.12345678-0000-4000-8000-0123456789ab'
const app = 'demo', registry = 'images.azurecr.io', run = 'ab12'
const image = { registry, repository: app, tag: run, digest }

test('requires one run-specific output and the separately published digest', () => {
  const check = (outputs, published = digest) => resultDigest({ runId: run, status: 'Succeeded', outputImages: outputs }, { run, app, registry, published })
  assert.equal(check([image]), digest)
  for (const outputs of [[], [image, image], [{ ...image, tag: 'latest' }]]) assert.throws(() => check(outputs))
  assert.throws(() => check([image], `sha256:${'b'.repeat(64)}`))
})

const upstream = 'https://demo.internal.sample.westus.azurecontainerapps.io'
const stageUpstream = upstream.replace('demo.', 'demo---stage.')
const policy = { access: 'all', members: [], enabled: false }
function fixture() {
  const dev = { app, stage: 'dev', members: ['developer'], apis: ['todo'], staticUpstream: null, etag: 'r' }
  const aca = { id: 'resource', generation: id, change: `${id}/bootstrap`, snapshot: 'a', ready: true, upstream, stageUpstream, traffic: [{ revisionName: 'demo--initial', weight: 100 }] }
  const revisions = new Map([['demo--initial', digest]])
  const calls = []
  const f = { dev, aca, calls, record: {}, polls: 2, pause: async () => {}, guard: async () => {},
    authorize: async () => structuredClone(dev), save: async patch => Object.assign(f.record, structuredClone(patch)),
    commit: async (_r, delta) => { calls.push('commit'); Object.assign(dev, delta); dev.etag += 'r'; return dev.etag },
    cloud: {
      registry, targetId: () => 'resource', app: async () => structuredClone(aca),
      findRun: async () => f.record.gatewayBuildRequested ? run : null,
      getRun: async () => ({ status: 'Succeeded', runId: run, outputImages: [image] }), publishedDigest: async () => digest,
      revision: async (_r, name) => revisions.has(name) ? { ready: true, image: `${registry}/${app}@${revisions.get(name)}` } : null,
      createRevision: async (r, d, revision, snapshot) => {
        assert.equal(snapshot, aca.snapshot); calls.push('revision'); revisions.set(revision, d)
        Object.assign(aca, { snapshot: snapshot + 'c', revision, marker: `${r.deploymentId}/revision` })
      },
      traffic: async (r, traffic, snapshot, step, original) => {
        assert.equal(snapshot, aca.snapshot); calls.push(step)
        const marker = `${r.deploymentId}/${step}`
        Object.assign(aca, { traffic, snapshot: snapshot + 't', marker, change: original ?? marker })
      },
      probe: async () => { calls.push('probe') },
      probeRoute: async (_r, { preview }) => { calls.push(preview ? 'stage' : 'prod') },
    },
    async execute(operation = 'deploy', extra = {}) {
      const deploymentId = id.replace('1234', String(1000 + dev.etag.length))
      f.record = { app, deploymentId, status: 'queued', operation, appEtag: dev.etag, ...(operation === 'deploy'
        ? { sourceEtag: '"0x123"', blobName: `${deploymentId}.tar.gz` }
        : { requesterAdmin: true, targetRevision: operation === 'rollback' ? dev.release?.previousRevision : dev.release?.stageRevision }), ...extra }
      await runDeployment(f)
      return f.record.status
    },
  }
  return f
}

test('revision mode pins the routing version without draining live requests on promotion, deploy and rollback', async () => {
  const f = fixture()
  await f.execute()
  f.dev.release.routing = { mode: 'revision', generation: id, version: 2 }
  f.drain = async () => assert.fail('drained live requests')
  assert.equal(await f.execute('promote', { promotionJson: JSON.stringify(policy) }), 'succeeded')
  assert.equal(f.record.workerState.routingVersion, 2)
  assert.equal(await f.execute(), 'succeeded')
  assert.equal(await f.execute('promote'), 'succeeded')
  assert.equal(await f.execute('rollback'), 'succeeded')
  assert.equal(f.dev.release.routing.version, 2)
})

test('consecutive switches keep separate ten-minute asset windows without extending older entries', async () => {
  const f = fixture()
  await f.execute()
  f.dev.release.routing = { mode: 'revision', generation: id, version: 2 }
  await f.execute('promote', { promotionJson: JSON.stringify(policy) })
  const a = f.dev.release.prodRevision
  await f.execute()
  const b = f.dev.release.stageRevision
  const expiry = Date.parse(f.dev.updatedAt) + 600_000
  assert.deepEqual(f.dev.release.assetHistory.stage, [{ revision: a, expiresAt: expiry }])
  await f.execute()
  const c = f.dev.release.stageRevision
  assert.deepEqual(f.dev.release.assetHistory.stage.map(i => i.revision), [b, a])
  assert.equal(f.dev.release.assetHistory.stage[1].expiresAt, expiry)
  await f.execute('promote')
  await f.execute()
  await f.execute('promote')
  assert.deepEqual(f.dev.release.assetHistory.prod.map(i => i.revision), [c, a])
  await f.execute('rollback')
  assert.deepEqual(f.dev.release.assetHistory.prod.map(i => i.revision), [f.dev.release.previousRevision, a])
  assert.deepEqual(f.dev.release.assetHistory.stage.map(i => i.revision), [c, a, b])
})

test('a full compatibility window cannot evict live assets on another deployment', async () => {
  const f = fixture()
  await f.execute()
  f.dev.release.routing = { mode: 'revision', generation: id, version: 2 }
  for (let i = 0; i < 8; i++) assert.equal(await f.execute(), 'succeeded')
  const old = f.dev.release.stageRevision
  assert.equal(await f.execute(), 'failed')
  assert.equal(f.dev.release.stageRevision, old)
  f.dev.release.assetHistory.stage.at(-1).expiresAt = Date.now()
  assert.equal(await f.execute(), 'succeeded')
})

async function interruptedCommit(operation, lostResponse = false, legacy = false) {
  const f = fixture()
  const requesterOid = id.slice(5)
  f.dev.members = [requesterOid]
  await f.execute()
  if (!legacy) f.dev.release.routing = { mode: 'revision', generation: id, version: 2 }
  const history = new Map()
  f.cloud.automatic = () => false
  const apps = {
    getEntity: async (_, key) => {
      if (key !== app) throw Object.assign(Error(), { statusCode: 404 })
      const { etag, ...data } = f.dev
      return { etag, data: JSON.stringify(data) }
    },
    updateEntity: async ({ data }, _, { etag }) => {
      assert.equal(etag, f.dev.etag)
      f.calls.push('write')
      Object.assign(f.dev, JSON.parse(data), { etag: etag + 'r' })
      if (lostResponse) throw Error('response lost')
      return { etag: f.dev.etag }
    },
  }
  const row = { app, deploymentId: id, status: 'queued', etag: 'v0' }
  const deployments = {
    getEntity: async (_, key) => key.startsWith('history.') ? history.get(key) : row,
    updateEntity: async patch => Object.assign(row, patch, { etag: 'v1' }),
    createEntity: async entity => { f.calls.push('history'); history.set(entity.rowKey, entity) },
  }
  await processMessage({ message: { messageText: id }, apps, deployments, cloud: f.cloud,
    run: async ({ record, save, drain, ...dependencies }) => Object.assign(f, dependencies) })
  if (operation === 'rollback') {
    await f.execute('promote', { requesterOid, promotionJson: JSON.stringify(policy) })
    await f.execute('deploy', { requesterOid })
    await f.execute('promote', { requesterOid })
  }
  f.calls.length = 0
  const extra = { requesterOid, ...(operation === 'promote' && { promotionJson: JSON.stringify(policy) }) }
  if (lostResponse) await f.execute(operation, extra)
  else {
    const save = f.save
    f.save = patch => patch.status === 'succeeded' ? Promise.reject(Error('restart')) : save(patch)
    await assert.rejects(f.execute(operation, extra), /LEASE_LOST/)
    f.save = save
    f.record = JSON.parse(JSON.stringify(f.record))
  }
  return { f, history }
}

test('revision commits recover a lost response or restart without repeating app, history or ACA writes', async () => {
  for (const operation of ['promote', 'deploy', 'rollback']) {
    for (const lostResponse of [true, false]) {
      const { f } = await interruptedCommit(operation, lostResponse)
      if (!lostResponse) await runDeployment(f)
      assert.equal(f.record.status, 'succeeded', `${operation}, lostResponse=${lostResponse}`)
      assert.equal(f.record.workerState.committedEtag, f.dev.etag)
      assert.equal(f.record.previewUrl, '/app/demo-stage/')
      if (operation !== 'deploy') assert.equal(f.record.appPath, '/app/demo/')
      assert.deepEqual(f.calls.filter(c => ['switch', 'restore', 'write', 'history'].includes(c)),
        operation === 'deploy' ? ['switch', 'write'] : ['switch', 'history', 'write'])
    }
  }
})

test('commit recovery keeps ambiguous evidence and legacy commits on operator hold', async () => {
  for (const change of [
    ({ history }) => history.clear(),
    ({ history }) => { const item = [...history.values()][0]; item.data = JSON.stringify({ ...JSON.parse(item.data), operation: 'rollback' }) },
    ({ f }) => { f.dev.apis = [] },
    ({ f }) => { f.dev.release.routing.version++ },
    ({ f }) => { f.record.workerState.switch = false },
    ({ f }) => { f.record.workerState.originalChange = 'unrelated' },
    ({ f }) => { f.aca.marker = 'other' },
    ({ f }) => { f.aca.traffic[0].weight = 0 },
    ({ f }) => { f.cloud.revision = async () => ({ ready: true, image: 'other' }) },
    null,
  ]) {
    const context = await interruptedCommit('promote', false, !change)
    const { f } = context
    change?.(context)
    f.calls.length = 0
    await runDeployment(f)
    assert.equal(f.record.status, 'needsOperator')
    assert.deepEqual(f.calls, [])
  }
})

test('Git builds pin the matching artifact and publish the same suffix to STAGE', async () => {
  const f = fixture(), tag = `git-85391e0-${run}`
  const source = { commit: '85391e0' + 'a'.repeat(33), tagPrefix: 'git-85391e0-' }
  f.cloud.getRun = async () => ({ status: 'Succeeded', runId: run, outputImages: [{ ...image, tag }] })
  f.cloud.publishedDigest = async (_, name) => name === tag ? digest : null
  assert.equal(await f.execute('deploy', source), 'succeeded')
  assert.equal(f.dev.release.stageRevision, `demo--${tag}`)
  assert.equal(f.aca.traffic[1].revisionName, `demo--${tag}`)
  assert.equal(f.dev.release.stageDigest, digest)
  assert.equal(await f.execute('deploy', source), 'failed')
  assert.equal(f.record.errorCode, 'REVISION_COLLISION')
})

test('resuming a Git build after Run ID assignment preserves the new target; old commits keep UUID naming', async () => {
  const f = fixture(), commit = 'a'.repeat(40), save = f.save
  f.save = async patch => {
    if (patch.digest) throw Error('interrupted')
    await save(patch)
  }
  const tag = `git-aaaaaaa-${run}`
  f.cloud.getRun = async () => ({ status: 'Succeeded', runId: run, outputImages: [{ ...image, tag }] })
  await assert.rejects(f.execute('deploy', { commit, tagPrefix: 'git-aaaaaaa-' }), /LEASE_LOST/)
  f.save = save
  await runDeployment(f)
  assert.equal(f.dev.release.stageRevision, `demo--${tag}`)
  const old = fixture()
  assert.equal(await old.execute('deploy', { commit }), 'succeeded')
  assert.match(old.dev.release.stageRevision, /^demo--d[a-f0-9]{20}$/)
})

function automaticFixture() {
  const f = fixture(), { aca, cloud } = f
  const revision = cloud.revision, read = cloud.app
  const name = 'demo--bootstrap'
  cloud.automatic = () => true
  cloud.bootstrapImage = `${registry}/bootstrap@${digest}`
  cloud.app = async () => f.present ? read() : null
  cloud.revision = async (r, n) => n === name ? { ready: true, image: cloud.bootstrapImage } : revision(r, n)
  f.bootstrap = {
    read: async () => f.intent,
    create: async data => {
      f.calls.push('intent')
      f.intent = { ...data, status: 'provisioning', deploymentId: f.record.deploymentId, appEtag: f.dev.etag }
      return f.intent
    },
    ready: async () => { f.intent.status = 'ready'; f.calls.push('ready') },
  }
  cloud.createApp = async (_, generation) => {
    f.calls.push('PUT')
    f.present = true
    Object.assign(aca, { generation, change: `${generation}/bootstrap`, revision: name, readyRevision: name,
      traffic: [{ revisionName: name, weight: 100 }], template: { containers: [{ image: cloud.bootstrapImage }],
        scale: { minReplicas: 1, maxReplicas: 2 }, revisionSuffix: 'bootstrap' } })
    f.afterPut?.()
  }
  f.first = () => f.execute('deploy', { autoPrepare: true })
  return f
}

test('first registry release persists the default policy outside the developer draft', async () => {
  const f = automaticFixture()
  f.cloud.registryPolicy = true
  assert.equal(await f.first(), 'succeeded')
  assert.deepEqual(f.dev.deploymentPolicy, { provisioning: 'automatic', autoCleanup: false })
  assert.deepEqual(f.dev.release.routing, { mode: 'revision', version: 1, generation: f.dev.release.generation })
  assert.equal(await f.execute(), 'succeeded')
  assert.equal(f.dev.release.development.deploymentPolicy, undefined)
})

test('lost PUT response reconciles before build, then same-generation retry, approval and redeployment never recreate', async () => {
  const f = automaticFixture(), build = f.cloud.getRun
  f.afterPut = () => { throw Error('lost response') }
  f.cloud.getRun = async () => ({ status: 'Failed', runId: run })
  assert.equal(await f.first(), 'failed')
  assert.equal(f.record.errorCode, 'BUILD_FAILED')
  assert.deepEqual(f.calls, ['intent', 'PUT', 'ready'])
  f.cloud.getRun = build
  const deploymentId = id.replace('1234', '9999')
  assert.equal(await f.execute('deploy', { autoPrepare: true, deploymentId, blobName: `${deploymentId}.tar.gz` }), 'succeeded')
  assert.equal(f.dev.release.generation, f.intent.generation)
  assert.equal(await f.execute('promote', { promotionJson: JSON.stringify(policy) }), 'succeeded')
  assert.equal(await f.execute(), 'succeeded')
  f.present = false
  assert.notEqual(await f.execute(), 'succeeded')
  assert.equal(f.calls.filter(x => x === 'PUT').length, 1)
})

async function failedProbeFixture(route = false) {
  const f = automaticFixture(), { createRevision } = f.cloud
  const method = route ? 'probeRoute' : 'probe'
  const probe = f.cloud[method]
  f.cloud.createRevision = async (...args) => {
    await createRevision(...args)
    const { aca } = f
    aca.readyRevision = aca.revision
    aca.template.revisionSuffix = aca.revision.slice(app.length + 2)
    aca.template.containers[0].image = `${registry}/${app}@${digest}`
    aca.templateHash = 'deployed'
  }
  f.cloud[method] = async () => { throw Error('probe') }
  assert.equal(await f.first(), 'failed')
  assert.equal(f.record.errorCode, route ? 'ROUTE_PROBE_FAILED' : 'REVISION_PROBE_FAILED')
  f.prior = f.record
  f.bootstrap.readDeployment = async key => key === f.prior?.deploymentId ? f.prior : null
  f.cloud[method] = probe
  const deploymentId = id.replace('1234', '9999')
  f.retry = () => f.execute('deploy', { autoPrepare: true, deploymentId, blobName: `${deploymentId}.tar.gz` })
  return f
}

test('fresh deployment after a failed revision probe reuses the pinned bootstrap without PUT', async () => {
  const f = await failedProbeFixture()
  const failed = f.aca.revision
  assert.equal(await f.retry(), 'succeeded', f.record.errorCode)
  assert.notEqual(f.dev.release.stageRevision, failed)
  assert.equal(f.dev.release.bootstrapRevision, 'demo--bootstrap')
  assert.equal(f.calls.filter(c => c === 'PUT').length, 1)
})

test('fresh deployment after a restored route probe failure reuses bootstrap without PUT', async () => {
  const f = await failedProbeFixture(true)
  assert.equal(f.aca.marker, `${f.prior.deploymentId}/restore`)
  assert.equal(await f.retry(), 'succeeded', f.record.errorCode)
  assert.equal(f.dev.release.bootstrapRevision, 'demo--bootstrap')
  assert.deepEqual(f.calls.filter(c => ['PUT', 'switch', 'restore'].includes(c)), ['PUT', 'switch', 'restore', 'switch'])
})

for (const route of [false, true]) test(`${route ? 'route' : 'revision'} probe retry requires matching worker evidence and pinned bootstrap`, async () => {
  for (const corrupt of [
    f => { f.prior = null },
    f => { f.prior.status = 'needsOperator' },
    f => { f.prior.errorCode = 'BUILD_FAILED' },
    f => { f.prior.workerState.generation = id },
    f => { f.prior.workerState.snapshot = 'other' },
    f => { f.prior.workerState.revision = false },
    f => { f.prior.workerState.switch = !route },
    f => { f.prior.workerState.restore = !route },
    f => { f.prior.workerState.pending = 'restore' },
    f => { f.prior.workerState.digest = `sha256:${'b'.repeat(64)}` },
    f => { f.prior.workerState.traffic[1].revisionName = 'demo--other' },
    f => { f.prior.errorCode = route ? 'REVISION_PROBE_FAILED' : 'ROUTE_PROBE_FAILED' },
    f => { f.aca.marker = `${f.prior.deploymentId}/${route ? 'revision' : 'restore'}` },
    f => { f.prior.appEtag = 'other' },
    f => { f.dev.etag = 'other' },
    f => { f.aca.marker = `${id}/revision` },
    f => { f.aca.readyRevision = f.aca.revision = 'demo--other' },
    f => { f.aca.template.containers[0].image = 'wrong' },
    f => { f.aca.traffic[0].latestRevision = true },
    ...['demo--bootstrap', 'latest'].map(name => f => {
      const read = f.cloud.revision
      f.cloud.revision = (r, n) => n === (name === 'latest' ? f.aca.revision : name)
        ? { ready: true, image: 'wrong' } : read(r, n)
    }),
  ]) {
    const f = await failedProbeFixture(route)
    corrupt(f)
    assert.equal(await f.retry(), 'needsOperator', String(corrupt))
    assert.equal(f.record.gatewayBuildRequested, undefined)
    assert.equal(f.calls.filter(c => c === 'PUT').length, 1)
  }
})

test('unknown creation and redelivery never repeat PUT or adopt a new registration', async () => {
  const f = automaticFixture()
  f.afterPut = () => { f.present = false; throw Error('lost') }
  assert.equal(await f.first(), 'needsOperator')
  assert.equal(await f.first(), 'needsOperator')
  f.present = true
  f.dev.etag = 'replaced'
  assert.equal(await f.first(), 'needsOperator')
  assert.deepEqual(f.calls, ['intent', 'PUT'])
  f.dev.etag = 'r'
  assert.equal(await f.first(), 'succeeded')
  assert.equal(f.calls.filter(x => x === 'PUT').length, 1)
})

test('queued checkpoint redelivery checks the durable generation before requesting a build', async () => {
  for (const corrupt of [f => { f.intent.generation = id }, f => { f.aca.template.containers[0].image = 'wrong' }]) {
    const f = automaticFixture(), save = f.save
    f.save = async patch => {
      if (patch.status === 'building') throw Error('interrupted')
      await save(patch)
    }
    await assert.rejects(f.first(), /LEASE_LOST/)
    f.save = save
    corrupt(f)
    await runDeployment(f)
    assert.equal(f.record.status, 'needsOperator')
    assert.equal(f.record.gatewayBuildRequested, undefined)
    assert.equal(f.calls.filter(x => x === 'PUT').length, 1)
  }
})

test('missing manual app, same-name collision, failed read and revoked authorization cannot create', async () => {
  for (const setup of [
    f => { f.cloud.automatic = () => false },
    f => { f.present = true },
    f => { f.cloud.app = async () => { throw Error('403') } },
    f => { f.authorize = async () => f.intent ? null : f.dev },
    f => { f.cloud.app = async () => f.intent ? f.aca : null },
  ]) {
    const f = automaticFixture()
    setup(f)
    assert.notEqual(await f.execute('deploy', { autoPrepare: f.cloud.automatic() }), 'succeeded')
    assert.equal(f.calls.includes('PUT'), false)
    assert.equal(f.record.gatewayBuildRequested, undefined)
  }
})

test('bootstrap generation, image, ready revision and traffic mismatches block build', async () => {
  for (const corrupt of [
    f => { f.aca.generation = id },
    f => { f.aca.template.containers[0].image = 'wrong' },
    f => { f.cloud.revision = async () => ({ ready: true, image: 'wrong' }) },
    f => { f.aca.readyRevision = 'demo--other' },
    f => { f.aca.traffic[0].latestRevision = true },
  ]) {
    const f = automaticFixture()
    f.afterPut = () => corrupt(f)
    assert.equal(await f.first(), 'needsOperator')
    assert.equal(f.record.gatewayBuildRequested, undefined)
  }
})

test('Gateway-only build creates a verified STAGE without moving the pinned default', async () => {
  const f = fixture()
  assert.equal(await f.execute(), 'succeeded', f.record.errorCode)
  assert.equal(f.record.gatewayBuildRequested, true)
  assert.equal(f.record.previewUrl, '/app/demo-stage/')
  assert.equal(f.record.appPath, undefined)
  assert.equal(f.dev.staticUpstream, null)
  assert.equal(f.dev.release.stageDigest, digest)
  assert.equal(f.dev.release.stageUpstream, stageUpstream)
  assert.equal(f.dev.release.prodRevision, null)
  assert.equal(await f.execute(), 'succeeded')
  assert.deepEqual(f.aca.traffic, [{ revisionName: 'demo--initial', weight: 100 }, { revisionName: f.aca.revision, label: 'stage', weight: 0 }])
})

test('first approval separates developer policy; promotion swaps roles and rollback preserves a newer STAGE', async () => {
  const f = fixture()
  const ok = async (...args) => assert.equal(await f.execute(...args), 'succeeded', f.record.errorCode)
  await ok()
  const a = f.aca.revision
  await ok('promote', { promotionJson: JSON.stringify(policy) })
  assert.deepEqual(f.aca.traffic, [{ revisionName: a, weight: 100, label: 'prod' }])
  assert.equal(f.dev.stage, 'live'); assert.equal(f.dev.staticUpstream, upstream)
  assert.deepEqual(f.dev.release.development.members, ['developer']); assert.deepEqual(f.dev.release.development.apis, ['todo'])
  assert.equal(f.dev.release.development.release, undefined)
  await ok()
  const b = f.aca.revision
  assert.equal(f.dev.release.prodRevision, a)
  await ok('promote')
  assert.deepEqual([f.dev.release.prodRevision, f.dev.release.stageRevision, f.dev.release.previousRevision], [b, a, a])
  await ok('rollback')
  assert.deepEqual([f.dev.release.prodRevision, f.dev.release.stageRevision, f.dev.release.previousRevision], [a, b, b])
  await ok('promote'); await ok()
  const c = f.aca.revision
  await ok('rollback')
  assert.deepEqual(f.aca.traffic, [{ revisionName: a, weight: 100, label: 'prod' }, { revisionName: c, weight: 0, label: 'stage' }])
  assert.deepEqual([f.dev.release.prodRevision, f.dev.release.stageRevision, f.dev.release.previousRevision], [a, c, b])
  assert.equal(f.dev.staticUpstream, upstream); assert.deepEqual(f.dev.members, []); assert.equal(f.dev.enabled, false)
  assert.equal(f.calls.filter(c => c === 'revision').length, 3)
})

test('promotion pins reviewed settings and rollback restores publication without reverting access or a new draft', async () => {
  const f = fixture()
  f.dev.displayName = 'First'
  await f.execute()
  const generation = f.dev.release.generation
  const approval = { promotionJson: JSON.stringify(policy) }
  f.dev.apis = ['unreviewed']
  assert.equal(await f.execute('promote', approval), 'failed')
  f.dev.apis = ['todo']
  assert.equal(await f.execute('promote', approval), 'succeeded')
  Object.assign(f.dev.release.development, { displayName: 'Second', apis: ['second'] })
  await f.execute()
  assert.equal(await f.execute('promote'), 'succeeded')
  assert.deepEqual(f.dev.apis, ['second'])
  assert.equal(f.dev.displayName, 'Second')
  f.dev.members = ['new-owner']
  f.dev.release.development.apis = ['third']
  await f.execute()
  assert.equal(await f.execute('rollback'), 'succeeded')
  assert.equal(f.dev.displayName, 'First')
  assert.deepEqual(f.dev.apis, ['todo'])
  assert.deepEqual(f.dev.members, ['new-owner'])
  assert.deepEqual(f.dev.release.development.apis, ['third'])
  assert.equal(f.dev.release.generation, generation)
})

test('rollback depends on the recovery target, not the failing PROD or an unrelated broken STAGE', async () => {
  const f = fixture()
  await f.execute()
  await f.execute('promote', { promotionJson: JSON.stringify(policy) })
  const a = f.dev.release.prodRevision
  await f.execute()
  await f.execute('promote')
  await f.execute()
  const c = f.dev.release.stageRevision
  const read = f.cloud.revision
  f.cloud.revision = (r, name) => name === a ? read(r, name) : { ready: false }
  f.cloud.probeRoute = async (_r, { preview }) => { if (preview) throw Error('stage unavailable') }
  assert.equal(await f.execute('rollback'), 'succeeded')
  assert.deepEqual([f.dev.release.prodRevision, f.dev.release.stageRevision], [a, c])
})

test('rollback wakes only the matching inactive revision before draining and switching', async () => {
  const f = fixture()
  await f.execute()
  await f.execute('promote', { promotionJson: JSON.stringify(policy) })
  await f.execute()
  await f.execute('promote')
  const target = f.dev.release.previousRevision
  const read = f.cloud.revision
  let active = false
  f.cloud.revision = async (r, name) => name === target && !active
    ? { ...await read(r, name), active: false, ready: false } : read(r, name)
  f.cloud.activate = async (r, name) => { assert.equal(name, target); active = true; f.calls.push('activate') }
  f.drain = async () => { f.calls.push('drain') }
  f.calls.length = 0
  assert.equal(await f.execute('rollback'), 'succeeded')
  assert.deepEqual(f.calls.slice(0, 4), ['activate', 'probe', 'drain', 'switch'])
})

test('unavailable rollback target leaves production serving without an operator hold', async () => {
  const f = fixture()
  await f.execute()
  await f.execute('promote', { promotionJson: JSON.stringify(policy) })
  await f.execute()
  await f.execute('promote')
  const before = structuredClone(f.aca)
  const read = f.cloud.revision
  f.cloud.revision = (r, name) => name === f.dev.release.previousRevision ? { active: false, ready: false } : read(r, name)
  assert.equal(await f.execute('rollback'), 'failed')
  assert.deepEqual(f.aca, before)
})

test('stale or incomplete approvals and rollback without previous PROD never write', async () => {
  const f = fixture()
  await f.execute(); f.calls.length = 0
  for (const fields of [{}, { promotionJson: '{}' }, { requesterAdmin: false }, { targetRevision: 'demo--other' }, { appEtag: 'stale' }]) {
    const extra = Object.keys(fields).length ? { promotionJson: JSON.stringify(policy), ...fields } : fields
    assert.notEqual(await f.execute('promote', extra), 'succeeded')
  }
  assert.notEqual(await f.execute('rollback'), 'succeeded')
  assert.deepEqual(f.calls, [])
})

test('unknown targets, automatic traffic, unexpected groups, old operations and stale registry rows fail closed', async () => {
  for (const change of [f => { f.cloud.app = async () => null }, f => { f.aca.traffic = [{ latestRevision: true, weight: 100 }] },
    f => { f.dev.release = { resourceId: 'elsewhere' } }, f => { f.dev.staticUpstream = 'https://other' },
    f => { f.aca.traffic.push({ label: 'unknown', revisionName: 'demo--extra', weight: 0 }) }]) {
    const f = fixture(); change(f)
    assert.notEqual(await f.execute(), 'succeeded'); assert.deepEqual(f.calls, [])
  }
  for (const extra of [{ operation: undefined }, { appEtag: 'old' }]) {
    const f = fixture(); assert.notEqual(await f.execute('deploy', extra), 'succeeded'); assert.deepEqual(f.calls, [])
  }
})

test('a matching switch marker cannot hide a concurrent template change', async () => {
  const f = fixture()
  const write = f.cloud.traffic
  f.aca.templateHash = 'original'
  f.cloud.traffic = async (...args) => {
    await write(...args)
    f.aca.templateHash = 'foreign'
  }
  assert.equal(await f.execute(), 'needsOperator')
  assert.equal(f.dev.release, undefined)
  assert.equal(f.calls.includes('restore'), false)
})

test('probe failure leaves routes and app unchanged; lost request response is reconciled without a second PATCH', async () => {
  const f = fixture()
  f.cloud.probe = async () => { throw Error() }
  assert.equal(await f.execute(), 'failed'); assert.equal(f.dev.release, undefined); assert.equal(f.aca.traffic.length, 1)
  const g = fixture(), write = g.cloud.traffic
  g.cloud.traffic = async (...args) => { await write(...args); throw Error('lost') }
  assert.equal(await g.execute(), 'succeeded'); assert.equal(g.calls.filter(c => c === 'switch').length, 1)
})

test('missing Gateway TaskRun or unknown build status retains the active lock', async () => {
  for (const delta of [{ findRun: async () => null }, { getRun: async () => ({ runId: run, status: 'Unknown' }) }]) {
    const f = fixture(); Object.assign(f.cloud, delta)
    assert.equal(await f.execute(), 'needsOperator'); assert.deepEqual(f.calls, [])
  }
})

test('a different pinned default or a changed PROD image stops the next build', async () => {
  for (const approved of [false, true]) {
    const f = fixture()
    await f.execute()
    if (approved) {
      await f.execute('promote', { promotionJson: JSON.stringify(policy) })
      f.cloud.revision = async () => ({ ready: true, image: 'foreign' })
    } else {
      f.aca.traffic[0].revisionName = 'demo--other'
      f.cloud.revision = async () => ({ ready: true })
    }
    assert.equal(await f.execute(), 'needsOperator')
    assert.equal(f.record.gatewayBuildRequested, undefined)
  }
})

test('deploy binds the prepared generation and refuses changed ownership before another build', async () => {
  for (const field of ['change', 'generation']) {
    const f = fixture()
    assert.equal(await f.execute(), 'succeeded')
    assert.equal(f.dev.release.generation, id)
    f.aca[field] = 'foreign'
    f.calls.length = 0
    assert.equal(await f.execute(), 'needsOperator')
    assert.deepEqual(f.calls, [])
  }
})

test('failed label probe restores only a confirmed own switch; changed snapshot retains the lock', async () => {
  for (const concurrent of [false, true]) {
    const f = fixture()
    f.cloud.probeRoute = async () => { if (concurrent) f.aca.snapshot = 'foreign'; throw Error() }
    assert.equal(await f.execute(), concurrent ? 'needsOperator' : 'failed')
    assert.equal(f.aca.traffic.length, concurrent ? 2 : 1)
    if (!concurrent) assert.equal(f.aca.change, `${id}/bootstrap`)
    assert.equal(f.dev.release, undefined)
  }
})

test('redelivered restore observes the original result and never publishes or retries the switch', async () => {
  for (const applied of [false, true]) {
    const f = fixture(), save = f.save, write = f.cloud.traffic
    let lost = false
    f.save = async patch => {
      if (lost) throw Error('lost')
      await save(patch)
    }
    f.cloud.probeRoute = async () => { throw Error('failed') }
    f.cloud.traffic = async (...args) => {
      if (args[3] !== 'restore' || applied) await write(...args)
      if (args[3] === 'restore') lost = true
    }
    await assert.rejects(f.execute(), /LEASE_LOST/)
    assert.equal(f.record.workerState.pending, 'restore')
    f.save = save
    f.cloud.probeRoute = async () => {}
    await runDeployment(f)
    assert.equal(f.record.status, applied ? 'failed' : 'needsOperator')
    assert.equal(f.calls.includes('commit'), false)
    assert.equal(f.calls.filter(c => c === 'restore').length, Number(applied))
  }
})

test('lost revision checkpoint reconciles without issuing a second template update', async () => {
  const f = fixture(), save = f.save
  f.save = async patch => {
    if (f.calls.includes('revision')) throw Error()
    await save(patch)
  }
  await assert.rejects(f.execute(), /LEASE_LOST/)
  f.save = save
  await runDeployment(f)
  assert.equal(f.record.status, 'succeeded')
  assert.equal(f.calls.filter(c => c === 'revision').length, 1)
})

test('a redelivery cannot publish a checkpoint with another upstream or unverified build', async () => {
  for (const change of [s => { s.stageUpstream = 'https://other.internal.example.org' }, s => { delete s.runId }]) {
    const f = fixture(), save = f.save
    f.save = async patch => {
      if (patch.status === 'verifying') throw Error()
      await save(patch)
    }
    await assert.rejects(f.execute(), /LEASE_LOST/)
    f.save = save
    change(f.record.workerState)
    await runDeployment(f)
    assert.equal(f.record.status, 'needsOperator')
    assert.equal(f.dev.release, undefined)
    assert.equal(f.aca.traffic.length, 1)
  }
})

test('revocation while probing precludes ingress writes; ambiguous app commit keeps the active lock', async () => {
  const f = fixture()
  f.cloud.probe = async () => { f.dev.etag = 'newer' }
  assert.equal(await f.execute(), 'failed')
  assert.equal(f.aca.traffic.length, 1)
  const g = fixture()
  g.commit = async () => { throw Error() }
  assert.equal(await g.execute(), 'needsOperator')
  assert.equal(g.aca.traffic.length, 2)
})
