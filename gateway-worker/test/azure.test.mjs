import test from 'node:test'
import assert from 'node:assert/strict'
import { createAzureCloud, verifySite } from '../azure.mjs'

const group = '/subscriptions/12345678-0000-4000-8000-0123456789ab/resourceGroups/dev'
const env = { DEPLOYMENT_ACR_TASK_ID: `${group}/providers/Microsoft.ContainerRegistry/registries/images/tasks/build`,
  DEPLOYMENT_ACR_LOGIN_SERVER: 'images.azurecr.io', DEPLOYMENT_ACA_ENVIRONMENT_ID: `${group}/providers/Microsoft.App/managedEnvironments/dev`,
  DEPLOYMENT_ACA_LOCATION: 'westus', DEPLOYMENT_ACA_DOMAIN: 'sample.westus.azurecontainerapps.io',
  DEPLOYMENT_PULL_IDENTITY_ID: `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/pull` }
const id = 'demo.12345678-0000-4000-8000-0123456789ab'
const record = { app: 'demo', deploymentId: id, blobName: `${id}.tar.gz`, sourceEtag: '"0xABC123"' }
const client = (handler, extra = {}) => createAzureCloud({ env, credential: { getToken: async () => ({ token: 'test' }) },
  fetcher: handler, ...extra })

test('named TaskRun overrides contain only fixed source name, ETag and repository', async () => {
  const calls = []
  await client(async (u, init) => {
    calls.push({ u, init })
    return Response.json({ location: 'westus', properties: { loginServer: env.DEPLOYMENT_ACR_LOGIN_SERVER } })
  }).startRun(record)
  const put = calls.find(c => c.init.method === 'PUT')
  assert.match(put.u, /\/taskRuns\/d123456780000400080000123456789ab\?/)
  const req = JSON.parse(put.init.body).properties.runRequest
  assert.equal(req.taskId, env.DEPLOYMENT_ACR_TASK_ID)
  assert.deepEqual(Object.fromEntries(req.overrideTaskStepProperties.values.map(x => [x.name, x.value])),
    { blob_name: record.blobName, source_etag: '0xABC123', image_name: 'demo' })
  assert.equal(put.init.headers['If-None-Match'], '*')
})

test('an ACA without a concrete ETag cannot receive a traffic PATCH', async () => {
  let calls = 0
  const cloud = client(async () => { calls++; throw Error() })
  await assert.rejects(cloud.traffic(record, [{ revisionName: 'demo--old', weight: 100 }], undefined))
  assert.equal(calls, 0)
})

test('pilot targets a reserved name in a separate resource group, never the logical app', async () => {
  const config = { ...env, DEPLOYMENT_CANDIDATE_RESOURCE_GROUP_ID: group.replace('/dev', '/candidates'),
    DEPLOYMENT_PILOT_ENABLED: 'true' }
  const r = { ...record, app: 'test-starter', deploymentId: id.replace('demo.', 'test-starter.') }
  let url, init
  const cloud = client(async (u, i) => { url = u; init = i; return new Response(null, {status:201}) }, {env:config})
  const a = cloud.pilot.address(r.deploymentId)
  await cloud.pilot.create(r, `sha256:${'a'.repeat(64)}`)
  assert.equal(init.method, 'PUT')
  assert.equal(new URL(url).pathname, a.id)
  assert.match(a.id, /\/resourceGroups\/candidates\/providers\/Microsoft.App\/containerApps\/gwc-[0-9a-f]{27}$/)
  assert.equal(JSON.parse(init.body).tags['appmgr-origin'], r.deploymentId)
  assert.throws(() => client(fetch, { env: { ...config, DEPLOYMENT_CANDIDATE_RESOURCE_GROUP_ID: group } }))
  assert.throws(() => client(fetch, { env: { ...config, DEPLOYMENT_PILOT_ENABLED: 'false' } }))
})

test('trusted apps write only to test-app-rg and can recognize a previous group slot', async () => {
  const dest = group.replace('/dev', '/test-app-rg'), old = group.replace('/dev', '/pilot')
  const config = { ...env, DEPLOYMENT_ACA_ENVIRONMENT_ID: `${dest}/providers/Microsoft.App/managedEnvironments/dev`,
    DEPLOYMENT_CANDIDATE_RESOURCE_GROUP_ID: dest, DEPLOYMENT_PREVIOUS_RESOURCE_GROUP_ID: old,
    DEPLOYMENT_PILOT_ENABLED: 'true', DEPLOYMENT_TRUSTED_APPS: 'true', DEPLOYMENT_BUILD_SUBMITTER: 'gateway' }
  const writes = []
  const { pilot } = client(async (u, init) => { writes.push([init.method, new URL(u).pathname]); return new Response(null, {status:201}) }, {env:config})
  const current = pilot.address(id).id, previous = current.replace(dest, old)
  assert.ok(pilot.matchesPriorTarget(id, previous))
  assert.ok(pilot.matchesPriorTarget(id, current))
  assert.ok(!pilot.matchesPriorTarget(id, previous + '0'))
  assert.ok(!pilot.matchesPriorTarget(id, current.replace(dest, group)))
  assert.ok(!client(fetch, { env: { ...config, DEPLOYMENT_PREVIOUS_RESOURCE_GROUP_ID: '' } }).pilot.matchesPriorTarget(id, previous))
  for (const app of ['demo', 'test-app']) {
    const deploymentId = id.replace('demo.', `${app}.`)
    await pilot.create({ app, deploymentId }, `sha256:${'a'.repeat(64)}`)
    const [method, path] = writes.at(-1)
    assert.equal(method, 'PUT')
    assert.ok(path.startsWith(`${dest}/providers/Microsoft.App/containerApps/gwc-`))
  }
  assert.throws(() => client(fetch, { env: { ...config, DEPLOYMENT_CANDIDATE_RESOURCE_GROUP_ID: old } }))
  assert.throws(() => client(fetch, { env: { ...config, DEPLOYMENT_TRUSTED_APPS: 'false' } }))
})

test('creates an internal, revision-isolated ACA using create-only and the dedicated identity', async () => {
  let request
  const cloud = client(async (_url, init) => { request = init; return new Response(null, { status: 201 }) },
    { env: { ...env, DEPLOYMENT_ACA_CONDITIONS_VERIFIED: 'true' } })
  const digest = `sha256:${'b'.repeat(64)}`
  await cloud.candidate(record, digest, 'demo--rev', null)
  assert.equal(request.method, 'PUT')
  assert.equal(request.headers['If-None-Match'], '*')
  const body = JSON.parse(request.body)
  assert.equal(body.tags['appmgr-origin'], id)
  assert.deepEqual(Object.keys(body.identity.userAssignedIdentities), [env.DEPLOYMENT_PULL_IDENTITY_ID])
  assert.equal(body.properties.template.containers[0].image, `images.azurecr.io/demo@${digest}`)
  assert.equal(body.properties.configuration.ingress.external, false)
  assert.equal(body.properties.configuration.activeRevisionsMode, 'Multiple')
})

test('rejects a matching remote task run name with different source ETag', async () => {
  const cloud = client(async url => Response.json({ id: new URL(url).pathname, properties: {
    runRequest: { type: 'TaskRunRequest', taskId: env.DEPLOYMENT_ACR_TASK_ID, overrideTaskStepProperties: { values: [
      { name: 'image_name', value: 'demo' }, { name: 'blob_name', value: record.blobName }, { name: 'source_etag', value: '0x123' },
    ] } }, runResult: { properties: { runId: 'aa' } },
  } }))
  await assert.rejects(cloud.findRun(record), /RUN_MISMATCH/)
})

test('candidate probe rejects redirects, off-origin assets and HTML fallback for a JS asset', async () => {
  const origin = 'https://demo--d1.internal.sample.westus.azurecontainerapps.io'
  for (const [source, type, status] of [['https://outside.test/a.js', 'text/javascript', 200],
    ['/app/demo/main.js', 'text/html', 200], ['/app/demo/main.js', 'text/javascript', 302]]) {
    const calls = []
    await assert.rejects(verifySite(origin, 'demo', async (url, init) => {
      calls.push(url)
      assert.equal(init.redirect, 'error')
      return calls.length === 1 ? new Response(`<html><script src="${source}"></script></html>`,
        { headers: { 'content-type': 'text/html' } }) : new Response('body', { status, headers: { 'content-type': type } })
    }))
    assert.ok(calls.every(u => new URL(u).origin === origin))
  }
})

test('HTML fallback is not accepted as a JS asset even if served with a script MIME', async () => {
  await assert.rejects(verifySite('https://candidate.test', 'demo', async url => url.endsWith('.js')
    ? new Response('<!doctype html><html></html>', { headers: { 'content-type': 'text/javascript' } })
    : new Response('<script src="main.js"></script>', { headers: { 'content-type': 'text/html' } })))
})
