import test from 'node:test'
import assert from 'node:assert/strict'
import { createAzureCloud, verifySite } from '../azure.mjs'

const group = '/subscriptions/12345678-0000-4000-8000-0123456789ab/resourceGroups/dev'
const env = { DEPLOYMENT_POLICY_SOURCE: 'env', DEPLOYMENT_AUTO_PREPARE: 'false',
  DEPLOYMENT_APPS_RESOURCE_GROUP_ID: group + '-apps', DEPLOYMENT_MANAGED_APPS: 'other, demo',
  DEPLOYMENT_ACA_TAGS_VERIFIED: 'true', DEPLOYMENT_SINGLE_WRITER_VERIFIED: 'true',
  DEPLOYMENT_ACR_TASK_ID: `${group}/providers/Microsoft.ContainerRegistry/registries/images/tasks/build`,
  DEPLOYMENT_ACR_LOGIN_SERVER: 'images.azurecr.io', DEPLOYMENT_ACA_ENVIRONMENT_ID: `${group}/providers/Microsoft.App/managedEnvironments/dev`,
  DEPLOYMENT_ACA_LOCATION: 'westus', DEPLOYMENT_ACA_DOMAIN: 'sample.westus.azurecontainerapps.io',
  DEPLOYMENT_PULL_IDENTITY_ID: `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/pull` }
const id = 'demo.12345678-0000-4000-8000-0123456789ab'
const record = { app: 'demo', deploymentId: id, blobName: `${id}.tar.gz`, sourceEtag: '"0xABC123"' }
const client = (handler, extra = {}) => createAzureCloud({ env, credential: { getToken: async () => ({ token: 'test' }) },
  fetcher: handler, platformNames: 'gateway,dev,job,platform/image', ...extra })

const automatic = { ...env, DEPLOYMENT_MANAGED_APPS: '', DEPLOYMENT_AUTO_PREPARE: 'true',
  DEPLOYMENT_BOOTSTRAP_IMAGE: `images.azurecr.io/bootstrap@sha256:${'a'.repeat(64)}` }

test('new Worker defaults to automatic registry policy and protects platform names', () => {
  const options = { env: { ...automatic, DEPLOYMENT_POLICY_SOURCE: undefined, DEPLOYMENT_AUTO_PREPARE: undefined },
    policy: { app: 'demo', provisioning: 'automatic', autoCleanup: false } }
  assert.equal(client(fetch, options).automatic('demo'), true)
  assert.throws(() => client(fetch, { ...options, policy: { ...options.policy, app: 'job' } }))
  assert.throws(() => client(fetch, { ...options, platformNames: '' }))
})

test('site comparison includes the JS build even when HTML and paths match', async () => {
  const site = (host, body) => verifySite(`https://${host}`, 'demo', async url => url.endsWith('.js')
    ? new Response(body, { headers: { 'content-type': 'application/javascript' } })
    : new Response('<script src="index.js"></script>', { headers: { 'content-type': 'text/html' } }))
  assert.equal(await site('one.test', 'a'), await site('two.test', 'a'))
  assert.notEqual(await site('one.test', 'a'), await site('two.test', 'b'))
})

test('registry revocation after authorization blocks the actual ACA write', async () => {
  const writes = []
  const cloud = client(async (_, request) => { writes.push(request.method); return new Response() }, {
    env: { ...automatic, DEPLOYMENT_POLICY_SOURCE: 'registry' },
    policy: { app: 'demo', provisioning: 'automatic', autoCleanup: false },
    verifyPolicy: async () => false,
  })
  await assert.rejects(cloud.createApp({ ...record, operation: 'deploy', autoPrepare: true }, id), /TARGET_CHANGED/)
  assert.deepEqual(writes, [])
})

test('registry source scopes each Worker to one authoritative policy, not the legacy lists', () => {
  const registry = { ...automatic, DEPLOYMENT_POLICY_SOURCE: 'registry', DEPLOYMENT_MANAGED_APPS: 'demo,other', DEPLOYMENT_CLEANUP_APPS: 'demo' }
  const scoped = (provisioning, autoCleanup, extra = {}) => client(fetch, {
    env: { ...registry, ...extra }, policy: { app: 'demo', provisioning, autoCleanup },
  })
  const auto = scoped('automatic', false)
  assert.equal(auto.automatic('demo'), true)
  assert.equal(auto.cleanupAllowed('demo'), false)
  assert.equal(auto.deleteAllowed('demo'), false)
  assert.throws(() => auto.targetId('other'))
  assert.equal(scoped('automatic', true).cleanupAllowed('demo'), true)
  assert.equal(scoped('automatic', true, { DEPLOYMENT_MANUAL_DEACTIVATE: 'false' }).cleanupAllowed('demo'), false)
  const isolated = { ...registry, DEPLOYMENT_AUTO_PREPARE: 'false' }
  assert.equal(scoped('manual', true, isolated).cleanupAllowed('demo'), false)
  const manual = client(fetch, { env: isolated, policy: { app: 'demo', provisioning: 'manual', autoCleanup: true, cleanupAuthorized: true } })
  assert.equal(manual.automatic('demo'), false)
  assert.equal(manual.cleanupAllowed('demo'), true)
  assert.throws(() => client(fetch, { env: registry }))
  assert.throws(() => scoped('automatic', true, { DEPLOYMENT_AUTO_PREPARE: 'false' }))
  assert.throws(() => scoped('manual', 'true'))
  assert.throws(() => scoped('manual', true, { DEPLOYMENT_POLICY_SOURCE: 'unknown' }))
})

test('automatic scope requires an isolated group, fixed bootstrap digest and reserved names, not destructive rights', async () => {
  const cloud = client(async () => assert.fail(), { env: automatic })
  assert.equal(cloud.targetId('demo'), `${group}-apps/providers/Microsoft.App/containerApps/demo`)
  const operator = client(fetch, { env: { ...automatic, MAINTENANCE_CLIENT_ID: 'operator', DEPLOYMENT_MANAGED_APPS: 'other' } })
  assert.throws(() => operator.targetId('demo'))
  for (const name of ['bootstrap', 'gateway', 'demo-stage', 'ikgw-build-input', 'bad--name', 'bad/name'])
    assert.throws(() => cloud.targetId(name))
  for (const delta of [{ DEPLOYMENT_APPS_RESOURCE_GROUP_ID: group.toUpperCase() },
    { DEPLOYMENT_MANAGED_APPS: 'gateway' }, { DEPLOYMENT_BOOTSTRAP_IMAGE: 'images.azurecr.io/bootstrap:latest' },
    { DEPLOYMENT_BOOTSTRAP_IMAGE: automatic.DEPLOYMENT_BOOTSTRAP_IMAGE.replace('images', 'other') },
    { DEPLOYMENT_ACA_LOCATION: '' }, { DEPLOYMENT_ACR_LOGIN_SERVER: 'other.azurecr.io',
      DEPLOYMENT_BOOTSTRAP_IMAGE: automatic.DEPLOYMENT_BOOTSTRAP_IMAGE.replace('images', 'other') }])
    assert.throws(() => client(fetch, { env: { ...automatic, ...delta } }))
  await assert.rejects(cloud.removeApp(record, 'snapshot'), /APP_NOT_AUTHORIZED/)
  await assert.rejects(cloud.deactivate(record, 'demo--old', 'snapshot'), /APP_NOT_AUTHORIZED/)
  await assert.rejects(cloud.activate({ ...record, operation: 'rollback', requesterAdmin: true, targetRevision: 'demo--old' },
    'demo--old', 'snapshot'), /APP_NOT_AUTHORIZED/)
})

test('automatic deletion requires separate opt-in, an admin command and unchanged switched generation', async () => {
  const enabled = { ...automatic, DEPLOYMENT_AUTO_DELETE: 'true' }
  for (const delta of [{ DEPLOYMENT_AUTO_DELETE: 'yes' }, { DEPLOYMENT_AUTO_PREPARE: 'false', DEPLOYMENT_MANAGED_APPS: 'other' },
    { DEPLOYMENT_ACA_TAGS_VERIFIED: 'false' }, { DEPLOYMENT_SINGLE_WRITER_VERIFIED: 'false' },
    { DEPLOYMENT_APPS_RESOURCE_GROUP_ID: group }])
    assert.throws(() => client(fetch, { env: { ...enabled, ...delta } }))
  const command = { ...record, operation: 'delete', requesterAdmin: true, generation: id }
  const denied = client(() => assert.fail(), { env: automatic })
  await assert.rejects(denied.removeApp(command, 'snapshot'), /APP_NOT_AUTHORIZED/)
  let body, deletes = 0
  const cloud = client(async (url, init) => {
    if (init.method === 'PUT') body = { ...JSON.parse(init.body), id: new URL(url).pathname }
    if (init.method === 'DELETE') deletes++
    return Response.json(body)
  }, { env: enabled })
  await cloud.createApp({ ...record, operation: 'deploy', autoPrepare: true }, id)
  body.properties.provisioningState = 'Succeeded'
  const ingress = body.properties.configuration.ingress
  ingress.fqdn = `demo.internal.${env.DEPLOYMENT_ACA_DOMAIN}`
  await assert.rejects(cloud.removeApp(command, (await cloud.app(command)).snapshot), /TARGET_CHANGED/)
  body.tags['appmgr-change'] = `${id}/switch`
  ingress.traffic.push({ label: 'stage', weight: 0, revisionName: 'demo--a' })
  const { snapshot } = await cloud.app(command)
  await assert.rejects(cloud.removeApp({ ...command, requesterAdmin: false }, snapshot), /APP_NOT_AUTHORIZED/)
  await assert.rejects(cloud.removeApp({ ...command, generation: id.replace('1234', '4321') }, snapshot), /TARGET_CHANGED/)
  await assert.rejects(cloud.activate(command, 'demo--a', snapshot), /APP_NOT_AUTHORIZED/)
  await assert.rejects(cloud.deactivate(command, 'demo--a', snapshot), /APP_NOT_AUTHORIZED/)
  await cloud.removeApp(command, snapshot)
  ingress.traffic[0].weight = 90
  await assert.rejects(cloud.removeApp(command, snapshot), /TARGET_CHANGED/)
  assert.equal(deletes, 1)
})

test('automatic ARM bootstrap uses only configured resources and distinguishes missing from pending and errors', async () => {
  let response, body
  const cloud = client(async (url, init) => {
    assert.equal(new URL(url).pathname, `${group}-apps/providers/Microsoft.App/containerApps/demo`)
    if (init.method === 'PUT') { body = JSON.parse(init.body); return new Response(null, { status: 202 }) }
    return response
  }, { env: automatic })
  const r = { ...record, operation: 'deploy', autoPrepare: true }
  for (const status of [403, 500]) {
    response = new Response(null, { status })
    await assert.rejects(cloud.app(r, { provisioning: true }), /REMOTE_INDETERMINATE/)
  }
  response = new Response(null, { status: 404 })
  assert.equal(await cloud.app(r, { provisioning: true }), null)
  await cloud.createApp(r, id)
  const pull = env.DEPLOYMENT_PULL_IDENTITY_ID
  assert.deepEqual(body, { location: 'westus',
    tags: { 'appmgr-app': 'demo', 'appmgr-managed': 'true', 'appmgr-generation': id, 'appmgr-change': `${id}/bootstrap` },
    identity: { type: 'UserAssigned', userAssignedIdentities: { [pull]: {} } },
    properties: { environmentId: env.DEPLOYMENT_ACA_ENVIRONMENT_ID, configuration: {
      activeRevisionsMode: 'Multiple', registries: [{ server: 'images.azurecr.io', identity: pull }],
      ingress: { external: false, allowInsecure: false, targetPort: 8080, traffic: [{ revisionName: 'demo--bootstrap', weight: 100 }] },
    }, template: { revisionSuffix: 'bootstrap', scale: { minReplicas: 1, maxReplicas: 2 },
      containers: [{ name: 'demo', image: automatic.DEPLOYMENT_BOOTSTRAP_IMAGE, resources: { cpu: 0.25, memory: '0.5Gi' } }] } } })
  body.id = cloud.targetId('demo')
  response = Response.json({ id: body.id, properties: { provisioningState: 'Creating' } })
  assert.equal((await cloud.app(r, { provisioning: true })).ready, false)
  body.properties.configuration.ingress.fqdn = `demo.internal.${env.DEPLOYMENT_ACA_DOMAIN}`
  Object.assign(body.properties, { provisioningState: 'Succeeded', latestRevisionName: 'demo--bootstrap', latestReadyRevisionName: 'demo--bootstrap' })
  response = Response.json(body)
  assert.equal((await cloud.app(r, { provisioning: true })).ready, true)
  delete body.tags['appmgr-managed']
  response = Response.json(body)
  await assert.rejects(cloud.app(r, { provisioning: true }), /TARGET_CHANGED/)
})

test('online deactivation is opt-in within the managed set', async () => {
  await assert.rejects(client(async () => Response.json({})).deactivate({ ...record, operation: 'cleanup' }, 'demo--old', 'snapshot'), /APP_NOT_AUTHORIZED/)
  assert.throws(() => client(fetch, { env: { ...env, DEPLOYMENT_CLEANUP_APPS: 'foreign' } }))
  const enabled = client(fetch, { env: { ...env, DEPLOYMENT_CLEANUP_APPS: 'demo' } })
  assert.equal(enabled.cleanupAllowed('demo'), true)
  assert.equal(enabled.cleanupAllowed('other'), false)
  assert.equal(enabled.manualDeactivateAllowed('demo'), true)
  assert.equal(enabled.manualDeactivateAllowed('other'), false)
})

test('manual deactivation requires verified auto preparation and excludes reserved and offline targets', () => {
  const enabled = { ...automatic, DEPLOYMENT_MANUAL_DEACTIVATE: 'true' }
  for (const delta of [{ DEPLOYMENT_MANUAL_DEACTIVATE: 'yes' },
    { DEPLOYMENT_AUTO_PREPARE: 'false', DEPLOYMENT_MANAGED_APPS: 'demo' },
    { DEPLOYMENT_ACA_TAGS_VERIFIED: 'false' }, { DEPLOYMENT_SINGLE_WRITER_VERIFIED: 'false' }])
    assert.throws(() => client(fetch, { env: { ...enabled, ...delta } }))
  assert.equal(client(fetch, { env: automatic }).manualDeactivateAllowed('demo'), true)
  assert.equal(client(fetch, { env: { ...automatic, DEPLOYMENT_MANUAL_DEACTIVATE: 'false' } }).manualDeactivateAllowed('demo'), false)
  const cloud = client(fetch, { env: enabled })
  for (const app of ['gateway', 'bootstrap', 'demo-stage', 'bad--name'])
    assert.equal(cloud.manualDeactivateAllowed(app), false)
  const offline = client(fetch, { env: { ...enabled, MAINTENANCE_CLIENT_ID: 'operator' } })
  assert.equal(offline.manualDeactivateAllowed('demo'), false)
})

test('manual default permits admin ARM writes for managed and automatic apps only, never cleanup', async () => {
  let body
  const writes = []
  const fetcher = async (url, init) => {
    if (init.method === 'PUT') body = { ...JSON.parse(init.body), id: new URL(url).pathname }
    if (init.method === 'POST') writes.push(new URL(url).pathname)
    return Response.json(body)
  }
  await client(fetcher, { env: automatic }).createApp({ ...record, operation: 'deploy', autoPrepare: true }, id)
  body.properties.provisioningState = 'Succeeded'
  body.properties.configuration.ingress.fqdn = `demo.internal.${env.DEPLOYMENT_ACA_DOMAIN}`
  body.tags['appmgr-change'] = `${id}/switch`
  const command = { ...record, operation: 'deactivate', requesterAdmin: true, generation: id }
  for (const managed of ['', 'demo']) {
    const cloud = client(fetcher, { env: { ...automatic, DEPLOYMENT_MANAGED_APPS: managed } })
    const { snapshot } = await cloud.app(command)
    assert.equal(cloud.cleanupAllowed('demo'), false)
    for (const patch of [{ requesterAdmin: false }, { operation: 'cleanup', requesterAdmin: false }])
      await assert.rejects(cloud.deactivate({ ...command, ...patch }, 'demo--old', snapshot), /APP_NOT_AUTHORIZED/)
    await assert.rejects(cloud.deactivate(command, 'demo--bootstrap', snapshot), /TARGET_CHANGED/)
    await cloud.deactivate(command, 'demo--old', snapshot)
    body.tags['appmgr-managed'] = 'false'
    await assert.rejects(cloud.deactivate(command, 'demo--old', snapshot), /TARGET_CHANGED/)
    body.tags['appmgr-managed'] = 'true'
  }
  assert.deepEqual(writes, Array(2).fill(`${body.id}/revisions/demo--old/deactivate`))
})

test('a healthy active revision scaled to zero can be probed without waiting for a running replica', async () => {
  const name = 'demo--bootstrap'
  const properties = { active: true, replicas: 0, runningState: 'ScaledToZero', healthState: 'Healthy',
    provisioningState: 'Provisioned', fqdn: `${name}.internal.${env.DEPLOYMENT_ACA_DOMAIN}`, template: { containers: [{ image: 'bootstrap' }] } }
  const cloud = client(async url => Response.json({ id: new URL(url).pathname, name, properties }))
  assert.equal((await cloud.revision(record, name)).ready, true)
  properties.active = false
  assert.equal((await cloud.revision(record, name)).ready, false)
  properties.active = true
  properties.healthState = 'Unhealthy'
  assert.equal((await cloud.revision(record, name)).ready, false)
})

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
    { DEPLOYMENT_MANAGED_APPS: ' ' }, { DEPLOYMENT_MANAGED_APPS: '*' }, { DEPLOYMENT_ACA_TAGS_VERIFIED: 'false' }])
    assert.throws(() => client(fetch, { env: { ...env, ...delta } }))
  const cloud = client(fetch)
  assert.equal(cloud.targetId('demo'), `${group}-apps/providers/Microsoft.App/containerApps/demo`)
  assert.throws(() => cloud.targetId('elsewhere'))
  assert.equal(cloud.startRun, undefined)
})

test('all operations require independent exclusive-writer verification', () => {
  assert.throws(() => client(fetch, { env: { ...env, DEPLOYMENT_SINGLE_WRITER_VERIFIED: undefined } }), /SINGLE_WRITER_REQUIRED/)
})

test('tagged ACA without ETag preserves tags and rejects changed traffic and replaced apps before writing', async () => {
  const calls = [], pull = env.DEPLOYMENT_PULL_IDENTITY_ID
  const tags = { owner: 'ops', 'appmgr-managed': 'true', 'appmgr-app': 'demo', 'appmgr-generation': id, 'appmgr-change': `${id}/bootstrap` }
  const traffic = [{ revisionName: 'demo--a', weight: 100 }]
  let scale
  const cloud = client(async (url, init) => {
    calls.push(init)
    assert.equal(new URL(url).pathname, `${group}-apps/providers/Microsoft.App/containerApps/demo`)
    if (init.method === 'PATCH') return new Response(null, { status: 202 })
    return Response.json({ id: new URL(url).pathname, tags, identity: { type: 'UserAssigned', userAssignedIdentities: { [pull]: {} } },
      properties: { environmentId: env.DEPLOYMENT_ACA_ENVIRONMENT_ID, provisioningState: 'Succeeded', configuration: {
        activeRevisionsMode: 'Multiple', registries: [{ server: env.DEPLOYMENT_ACR_LOGIN_SERVER, identity: pull }],
        ingress: { external: false, targetPort: 8080, fqdn: `demo.internal.${env.DEPLOYMENT_ACA_DOMAIN}`, traffic } },
        template: { scale, containers: [{ name: 'demo', image: 'old', env: [{ name: 'KEEP', value: 'yes' }] }] } } })
  })
  const digest = `sha256:${'b'.repeat(64)}`
  const { snapshot } = await cloud.app(record)
  await cloud.createRevision(record, digest, 'demo--rev', snapshot)
  assert.deepEqual(calls.map(c => c.method), ['GET', 'GET', 'PATCH'])
  assert.equal(calls[2].headers['If-Match'], undefined)
  const body = JSON.parse(calls[2].body)
  assert.equal(body.tags.owner, 'ops')
  assert.equal(body.tags['appmgr-operation'], `${id}/revision`)
  traffic[0].revisionName = 'demo--other'
  await assert.rejects(cloud.traffic(record, [], snapshot, 'switch'), /TARGET_CHANGED/)
  traffic[0].revisionName = 'demo--a'
  tags['appmgr-generation'] = id.replace('1234', '4321')
  await assert.rejects(cloud.removeApp({ ...record, operation: 'delete', requesterAdmin: true, generation: id }, snapshot), /TARGET_CHANGED/)
  delete tags['appmgr-managed']
  await assert.rejects(cloud.app(record))
  assert.equal(calls.filter(c => c.method !== 'GET').length, 1)
  assert.equal(body.properties.configuration, undefined)
  assert.equal(body.properties.template.containers[0].image, `images.azurecr.io/demo@${digest}`)
  assert.equal(body.properties.template.containers[0].env[0].value, 'yes')
  assert.deepEqual(body.properties.template.scale, { minReplicas: 1, maxReplicas: 2 })
  tags['appmgr-managed'] = 'true'
  tags['appmgr-generation'] = id
  for (const [min, max, expected] of [[null, 10, [1, 2]], [0, 10, [1, 2]], [2, 5, [2, 5]]]) {
    scale = { minReplicas: min, maxReplicas: max, rules: [{ name: 'custom' }] }
    await cloud.createRevision(record, digest, 'demo--next', (await cloud.app(record)).snapshot)
    assert.deepEqual(JSON.parse(calls.at(-1).body).properties.template.scale,
      { ...scale, minReplicas: expected[0], maxReplicas: expected[1] })
  }
})

test('a traffic PATCH requires a prior snapshot', async () => {
  let calls = 0
  const cloud = client(async () => { calls++; throw Error() })
  await assert.rejects(cloud.traffic(record, [{ revisionName: 'demo--old', weight: 100 }], undefined))
  assert.equal(calls, 0)
})

test('Git TaskRun must include the exact requested tag prefix', async () => {
  const values = [{ name: 'image_name', value: 'demo' }, { name: 'blob_name', value: record.blobName },
    { name: 'source_etag', value: '0xABC123' }, { name: 'tag_prefix', value: 'git-85391e0-' }]
  const cloud = client(async url => Response.json({ id: new URL(url).pathname, properties: {
    runRequest: { type: 'TaskRunRequest', taskId: env.DEPLOYMENT_ACR_TASK_ID, overrideTaskStepProperties: { values } },
    runResult: { properties: { runId: 'aa' } },
  } }))
  const request = { ...record, tagPrefix: 'git-85391e0-' }
  assert.equal(await cloud.findRun(request), 'aa')
  values[3].value = 'git-aaaaaaa-'
  await assert.rejects(cloud.findRun(request), /RUN_MISMATCH/)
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

test('promotion tolerates one cold HTML timeout on the former PROD now serving STAGE', async () => {
  const base = `https://demo---stage.internal.${env.DEPLOYMENT_ACA_DOMAIN}/app/demo-stage/`
  const urls = []
  const cloud = client(async url => {
    urls.push(url)
    if (urls.length === 1) throw new DOMException('cold start', 'TimeoutError')
    return url.endsWith('.js')
      ? new Response('export {}', { headers: { 'content-type': 'text/javascript' } })
      : new Response('<script src="main.js"></script>', { headers: { 'content-type': 'text/html' } })
  })
  await cloud.probeRoute({ ...record, operation: 'promote' }, { preview: true, label: true })
  assert.deepEqual(urls, [base, base, `${base}main.js`])
})

test('promotion route retry never masks repeated timeouts, HTTP errors or asset failures', async () => {
  for (const [failure, expected] of [['timeout', 2], ['http', 1], ['asset', 2], ['prod', 1]]) {
    let calls = 0
    const cloud = client(async url => {
      calls++
      if (failure === 'http') return new Response('', { status: 503 })
      if (failure === 'asset' && !url.endsWith('.js'))
        return new Response('<script src="main.js"></script>', { headers: { 'content-type': 'text/html' } })
      throw new DOMException('timeout', 'TimeoutError')
    })
    const stage = failure !== 'prod'
    await assert.rejects(cloud.probeRoute({ ...record, operation: 'promote' }, { preview: stage, label: stage }),
      failure === 'http' ? /INVALID_ASSET/ : { name: 'TimeoutError' })
    assert.equal(calls, expected, failure)
  }
})

test('revision probe retries a cold start once and still checks both paths and scripts', async () => {
  const paths = []
  const cloud = client(async url => {
    paths.push(new URL(url).pathname)
    if (paths.length === 1) throw new DOMException('cold start', 'TimeoutError')
    return url.endsWith('.js')
      ? new Response('export {}', { headers: { 'content-type': 'text/javascript' } })
      : new Response('<script src="main.js"></script>', { headers: { 'content-type': 'text/html' } })
  })
  await cloud.probe(record, 'demo--b')
  assert.deepEqual(paths, ['/app/demo/', '/app/demo/', '/app/demo/main.js', '/app/demo-stage/', '/app/demo-stage/main.js'])
})

test('revision probe stops on a second timeout or the first invalid response', async () => {
  for (const timeout of [true, false]) {
    let calls = 0
    const cloud = client(async () => {
      calls++
      if (timeout && calls <= 2) throw new DOMException('cold start', 'TimeoutError')
      return new Response('unavailable', { status: 503 })
    })
    await assert.rejects(cloud.probe(record, 'demo--b'), timeout ? { name: 'TimeoutError' } : /INVALID_ASSET/)
    assert.equal(calls, timeout ? 2 : 1)
  }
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
