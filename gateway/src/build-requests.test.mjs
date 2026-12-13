import assert from 'node:assert/strict'
import test from 'node:test'
import { submitGatewayBuild } from './build-requests.mjs'

const app = 'test-starter', oid = '11111111-1111-4111-8111-111111111111', id = `${app}.${oid}`
const row = { partitionKey: app, rowKey: id, app, deploymentId: id, status: 'building', gatewayBuildRequested: true,
  requesterOid: oid, sourceEtag: '"0x123"', blobName: `${id}.tar.gz`, leaseUntil: new Date(Date.now() + 60000).toISOString() }
const task = `/subscriptions/${oid}/resourceGroups/rg/providers/Microsoft.ContainerRegistry/registries/registry/tasks/build`
function setup() {
  const lock = { deploymentId: id, etag: '"a"' }, requests = []
  return { row, task, location: 'koreacentral', requests, getApp: async () => ({ app, stage: 'dev', members: [oid] }),
    table: { getEntity: async () => ({ ...lock }), updateEntity: async (delta, _mode, opts) => {
      assert.equal(opts.etag, lock.etag); Object.assign(lock, delta, { etag: '"b"' })
    } }, credential: { getToken: async () => ({ token: 'test' }) }, fetcher: async (url, opts) => {
      requests.push({ url, opts }); return new Response(null, { status: 201 })
    } }
}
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
test('a removed member or a promoted app cannot trigger a Gateway build', async () => {
  for (const appRow of [{ app, stage: 'dev', members: [] }, { app, stage: 'live', members: [oid] }]) {
    const f = setup()
    await submitGatewayBuild({ ...f, getApp: async () => appRow })
    assert.equal(f.requests.length, 0)
  }
})

test('shared builds derive the new app image and source from its locked deployment', async () => {
  const f = setup(), app = 'orders', deploymentId = `${app}.${oid}`
  const other = { ...row, app, partitionKey: app, deploymentId, rowKey: deploymentId, blobName: `${deploymentId}.tar.gz` }
  const opts = { ...f, row: other, table: { ...f.table, getEntity: async () => ({ deploymentId, etag: '"a"' }) },
    getApp: async () => ({ app, stage: 'dev', members: [oid] }) }
  await submitGatewayBuild(opts)
  assert.equal(f.requests.length, 0)
  await submitGatewayBuild({ ...opts, trustedApps: true })
  assert.equal(f.requests.length, 1)
  assert.deepEqual(JSON.parse(f.requests[0].opts.body).properties.runRequest.overrideTaskStepProperties.values.map(v => v.value),
    [other.blobName, '0x123', app])
})
