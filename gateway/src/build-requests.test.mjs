import assert from 'node:assert/strict'
import test from 'node:test'
import { submitGatewayBuild } from './build-requests.mjs'
import { createDeployments } from './deployments.mjs'

const app = 'test-starter', oid = '11111111-1111-4111-8111-111111111111', id = `${app}.${oid}`
const row = { partitionKey: app, rowKey: id, app, deploymentId: id, status: 'building', gatewayBuildRequested: true, operation: 'deploy', appEtag: '"app"',
  requesterOid: oid, sourceEtag: '"0x123"', blobName: `${id}.tar.gz`, leaseUntil: new Date(Date.now() + 60000).toISOString() }
const task = `/subscriptions/${oid}/resourceGroups/rg/providers/Microsoft.ContainerRegistry/registries/registry/tasks/build`
function setup() {
  const lock = { deploymentId: id, etag: '"a"' }, requests = []
  return { row, task, acaVerified: true, managedApps: new Set([app]), location: 'koreacentral', requests, getApp: async (name = app) => name === app ? { app, stage: 'dev', members: [oid], etag: '"app"' } : undefined,
    table: { getEntity: async () => ({ ...lock }), updateEntity: async (delta, _mode, opts) => {
      assert.equal(opts.etag, lock.etag); Object.assign(lock, delta, { etag: '"b"' })
    } }, credential: { getToken: async () => ({ token: 'test' }) }, fetcher: async (url, opts) => {
      requests.push({ url, opts }); return new Response(null, { status: 201 })
    } }
}
test('new Git uploads bind the Task tag prefix to the first seven HEAD digits', async () => {
  const f = setup(), commit = '85391e0' + 'a'.repeat(33)
  let saved
  const service = createDeployments({ table: { createEntity: async data => { saved = data } } })
  await service.start(app, oid, false, commit, 'gateway')
  await submitGatewayBuild({ ...f, row: { ...row, commit: saved.commit, tagPrefix: saved.tagPrefix } })
  const values = JSON.parse(f.requests[0].opts.body).properties.runRequest.overrideTaskStepProperties.values
  assert.equal(values.find(v => v.name === 'tag_prefix')?.value, 'git-85391e0-')
})

test('registry builds check current provisioning before claiming the Task', async () => {
  for (const [provisioning, count] of [[undefined, 0], ['automatic', 0], ['manual', 1]]) {
    const f = setup()
    const current = { ...await f.getApp(), release: {}, ...(provisioning && { deploymentPolicy: { provisioning, autoCleanup: false } }) }
    await submitGatewayBuild({ ...f, policySource: 'registry', getApp: async name => name === app ? current : undefined })
    assert.equal(f.requests.length, count)
  }
})

test('automatic builds distinguish first admission from a released app and recheck target eligibility', async () => {
  for (const [first, current, alias, count] of [
    [true, {}, false, 1], [false, { stage: 'live', release: { development: { members: [oid] } } }, false, 1],
    [false, {}, false, 0], [true, { staticUpstream: 'https://legacy.invalid' }, false, 0],
    [true, {}, true, 0], [true, { members: [] }, false, 0],
  ]) {
    const f = setup()
    await submitGatewayBuild({ ...f, managedApps: new Set(), autoPrepare: true, row: { ...row, ...(first && { autoPrepare: true }) },
      getApp: async name => name === app ? { ...await f.getApp(), ...current } : alias ? { app: name } : undefined })
    assert.equal(f.requests.length, count)
  }
})

test('unverified allowlisted apps cannot claim a build or submit a Task', async () => {
  for (const acaVerified of [undefined, false]) {
    const f = setup()
    await submitGatewayBuild({ ...f, acaVerified, table: { ...f.table, updateEntity: () => assert.fail('claimed build') } })
    assert.equal(f.requests.length, 0)
  }
})
test('Gateway submits the fixed Task once, even if its ARM reply is lost', async () => {
  const f = setup()
  await assert.rejects(submitGatewayBuild({ ...f, fetcher: async (...args) => { await f.fetcher(...args); throw Error('lost') } }))
  await submitGatewayBuild(f)
  assert.equal(f.requests.length, 1)
  assert.match(f.requests[0].url, /\/taskRuns\/d11111111111141118111111111111111\?/)
  const request = JSON.parse(f.requests[0].opts.body).properties.runRequest
  assert.equal(request.taskId, task)
  assert.deepEqual(request.overrideTaskStepProperties.values.map(v => v.value), [row.blobName, '0x123', app])
})
test('removed membership, stale version and unmanaged live apps cannot trigger builds', async () => {
  for (const appRow of [{ app, stage: 'dev', members: [] }, { app, stage: 'live', members: [oid] }]) {
    const f = setup()
    await submitGatewayBuild({ ...f, getApp: async () => ({ ...appRow, etag: '"app"' }) })
    assert.equal(f.requests.length, 0)
  }
  const f = setup()
  await submitGatewayBuild({ ...f, row: { ...row, appEtag: '"old"' } })
  await submitGatewayBuild({ ...f, managedApps: new Set() })
  assert.equal(f.requests.length, 0)
})

test('published apps build only from the managed development membership', async () => {
  const f = setup(), app = 'orders', deploymentId = `${app}.${oid}`
  const other = { ...row, app, partitionKey: app, deploymentId, rowKey: deploymentId, blobName: `${deploymentId}.tar.gz` }
  const opts = { ...f, row: other, table: { ...f.table, getEntity: async () => ({ deploymentId, etag: '"a"' }) },
    getApp: async name => name === app ? { app, stage: 'live', etag: '"app"', members: [], release: { development: { members: [oid] } } } : undefined }
  await submitGatewayBuild(opts)
  assert.equal(f.requests.length, 0)
  await submitGatewayBuild({ ...opts, managedApps: new Set([app]) })
  assert.equal(f.requests.length, 1)
  assert.deepEqual(JSON.parse(f.requests[0].opts.body).properties.runRequest.overrideTaskStepProperties.values.map(v => v.value),
    [other.blobName, '0x123', app])
})
