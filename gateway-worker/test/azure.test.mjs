import test from 'node:test'
import assert from 'node:assert/strict'
import { createAzureCloud, verifySite } from '../azure.mjs'

const group = '/subscriptions/12345678-0000-4000-8000-0123456789ab/resourceGroups/dev'
const env = { DEPLOYMENT_APPS_RESOURCE_GROUP_ID: group + '-apps', DEPLOYMENT_MANAGED_APPS: 'other, demo',
  DEPLOYMENT_ACA_CONDITIONS_VERIFIED: 'true', DEPLOYMENT_ACR_TASK_ID: `${group}/providers/Microsoft.ContainerRegistry/registries/images/tasks/build`,
  DEPLOYMENT_ACR_LOGIN_SERVER: 'images.azurecr.io', DEPLOYMENT_ACA_ENVIRONMENT_ID: `${group}/providers/Microsoft.App/managedEnvironments/dev`,
  DEPLOYMENT_ACA_LOCATION: 'westus', DEPLOYMENT_ACA_DOMAIN: 'sample.westus.azurecontainerapps.io',
  DEPLOYMENT_PULL_IDENTITY_ID: `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/pull` }
const id = 'demo.12345678-0000-4000-8000-0123456789ab'
const record = { app: 'demo', deploymentId: id, blobName: `${id}.tar.gz`, sourceEtag: '"0xABC123"' }
const client = (handler, extra = {}) => createAzureCloud({ env, credential: { getToken: async () => ({ token: 'test' }) },
  fetcher: handler, ...extra })

test('reads every revision page including inactive and failed revisions and rejects foreign continuations', async () => {
  let next, calls = 0
  const cloud = client(async url => {
    calls++
    const page = new URL(url)
    assert.equal(page.pathname, `${cloud.targetId('demo')}/revisions`)
    if (!page.searchParams.has('skip')) {
      assert.equal(page.searchParams.has('$filter'), false)
      return Response.json({ value: ['a', 'b'].map(x => ({ name: `demo--${x}`, properties: { active: true } })),
        nextLink: next ?? `${url}&skip=2` })
    }
    return Response.json({ value: ['c', 'd', 'e'].map(x => ({ name: `demo--${x}`,
      properties: { active: false, replicas: 0, provisioningState: 'Failed' } })) })
  })
  const items = await cloud.listRevisions(record)
  assert.equal(items.length, 5)
  assert.equal(items[4].properties.active, false)
  next = 'https://example.org/revisions'
  await assert.rejects(cloud.listRevisions(record))
  assert.equal(calls, 3)
})

test('requires an explicit same-subscription group, verified conditions and allowlisted fixed app', () => {
  for (const delta of [{ DEPLOYMENT_APPS_RESOURCE_GROUP_ID: undefined }, { DEPLOYMENT_APPS_RESOURCE_GROUP_ID: group.replace('1234','9876') },
    { DEPLOYMENT_MANAGED_APPS: ' ' }, { DEPLOYMENT_MANAGED_APPS: '*' }, { DEPLOYMENT_ACA_CONDITIONS_VERIFIED: 'false' }])
    assert.throws(() => client(fetch, { env: { ...env, ...delta } }))
  const cloud = client(fetch)
  assert.equal(cloud.targetId('demo'), `${group}-apps/providers/Microsoft.App/containerApps/demo`)
  assert.throws(() => cloud.targetId('elsewhere'))
  assert.equal(cloud.startRun, undefined)
})

test('revision actions require independent exclusive-writer verification', async () => {
  const cloud = client(async () => { throw Error('unexpected Azure request') })
  await assert.rejects(cloud.activate({ ...record, operation: 'rollback', requesterAdmin: true, targetRevision: 'demo--a' },
    'demo--a', 'e'), /SINGLE_WRITER_REQUIRED/)
  await assert.rejects(cloud.deactivate(record, 'demo--a', 'e'), /SINGLE_WRITER_REQUIRED/)
})

test('revision update only patches the template of the verified existing ACA with its ETag', async () => {
  const calls = [], pull = env.DEPLOYMENT_PULL_IDENTITY_ID
  const cloud = client(async (url, init) => {
    calls.push(init)
    assert.equal(new URL(url).pathname, `${group}-apps/providers/Microsoft.App/containerApps/demo`)
    if (init.method === 'PATCH') return new Response(null, { status: 202 })
    return Response.json({ id: new URL(url).pathname, etag: 'abc', identity: { type: 'UserAssigned', userAssignedIdentities: { [pull]: {} } },
      properties: { environmentId: env.DEPLOYMENT_ACA_ENVIRONMENT_ID, provisioningState: 'Succeeded', configuration: {
        activeRevisionsMode: 'Multiple', registries: [{ server: env.DEPLOYMENT_ACR_LOGIN_SERVER, identity: pull }],
        ingress: { external: false, targetPort: 8080, fqdn: `demo.internal.${env.DEPLOYMENT_ACA_DOMAIN}`, traffic: [{revisionName:'demo--a', weight:100}] } },
        template: { containers: [{ name: 'demo', image: 'old', env: [{ name: 'KEEP', value: 'yes' }] }] } } })
  })
  const digest = `sha256:${'b'.repeat(64)}`
  await cloud.createRevision(record, digest, 'demo--rev', 'abc')
  assert.deepEqual(calls.map(c => c.method), ['GET', 'PATCH'])
  assert.equal(calls[1].headers['If-Match'], 'abc')
  const body = JSON.parse(calls[1].body)
  assert.equal(body.properties.configuration, undefined)
  assert.equal(body.properties.template.containers[0].image, `images.azurecr.io/demo@${digest}`)
  assert.equal(body.properties.template.containers[0].env[0].value, 'yes')
})

test('an ACA without a concrete ETag cannot receive a traffic PATCH', async () => {
  let calls = 0
  const cloud = client(async () => { calls++; throw Error() })
  await assert.rejects(cloud.traffic(record, [{ revisionName: 'demo--old', weight: 100 }], undefined))
  assert.equal(calls, 0)
})

test('rejects a matching remote task run name with different source ETag', async () => {
  const cloud = client(async url => Response.json({ id: new URL(url).pathname, properties: {
    runRequest: { type: 'TaskRunRequest', taskId: env.DEPLOYMENT_ACR_TASK_ID, overrideTaskStepProperties: { values: [
      { name: 'image_name', value: 'demo' }, { name: 'blob_name', value: record.blobName }, { name: 'source_etag', value: '0x123' },
    ] } }, runResult: { properties: { runId: 'aa' } },
  } }))
  await assert.rejects(cloud.findRun(record), /RUN_MISMATCH/)
})

test('internal label verifies the public stage path, including when PROD also serves STAGE', async () => {
  const urls = []
  const cloud = client(async url => {
    urls.push(url)
    return url.endsWith('.js')
      ? new Response('export {}', { headers: { 'content-type': 'text/javascript' } })
      : new Response('<script src="main.js"></script>', { headers: { 'content-type': 'text/html' } })
  })
  await cloud.probeRoute(record, { preview: true, label: true })
  await cloud.probeRoute(record, { preview: true, label: false })
  assert.equal(urls[1], `https://demo---stage.internal.${env.DEPLOYMENT_ACA_DOMAIN}/app/demo-stage/main.js`)
  assert.equal(urls[3], `https://demo.internal.${env.DEPLOYMENT_ACA_DOMAIN}/app/demo-stage/main.js`)
})

test('revision probe rejects redirects, off-origin assets and HTML fallback for a JS asset', async () => {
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
