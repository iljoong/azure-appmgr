import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { loadConfig } from './config.mjs'
import { createRegistry } from './registry/registry.mjs'
import { createGatewayServer } from './server.mjs'
import { cookieName, createSessionStore } from './sessions.mjs'
import { createMemoryStore } from './test-store.mjs'

const origin = 'http://localhost:8080'
const ann = { name: 'Ann', username: 'ann@example.io', oid: '11111111-1111-1111-1111-111111111111' }
const bob = { name: 'Bob', username: 'bob@example.io', oid: '22222222-2222-2222-2222-222222222222' }
const alpha = { app: 'alpha', displayName: 'A', access: 'all', enabled: true }
const pgapi = { name: 'pgapi', upstream: 'https://pg.example.com', scopes: ['api://pg/.default'] }

async function setup(t, { seed = {}, env = {}, deploymentEnv, deployments } = {}) {
  const store = createMemoryStore({ apps: seed.apps ?? [], apis: seed.apis ?? [] })
  const config = loadConfig({
    GATEWAY_PUBLIC_ORIGIN: origin,
    ENTRA_TENANT_ID: 't1',
    ENTRA_CLIENT_ID: 'c1',
    ENTRA_CLIENT_AUTH_MODE: 'secret', ENTRA_CLIENT_SECRET: 'client-secret-value',
    REGISTRY_STORE: 'file',
    REGISTRY_FILE: 'registry.json',
    ...env,
  }, deploymentEnv)
  const registry = createRegistry({ store, knownMembers: [{ oid: bob.oid, upn: bob.username }], staticUpstreamSuffix: config.staticUpstreamSuffix })
  const sessions = createSessionStore({})
  const logs = []
  const revoked = []
  const revokedWhere = []
  const devSessions = { list: () => [], revokeApp: app => revoked.push(app), revokeWhere: (app, predicate) => revokedWhere.push({ app, predicate }) }
  const server = createGatewayServer({ config, deployments, auth: { logoutUrl: () => 'https://login.microsoftonline.com/t1/oauth2/v2.0/logout' }, sessions, devSessions, registry, releaseId: 'r1', log: message => logs.push(message) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const cookieFor = (roles, user = ann) => {
    const session = sessions.create({ client: {}, account: {}, user: { ...user, roles } })
    return `${cookieName(config.secureCookies)}=${session.id}`
  }
  const dev = cookieFor(['Gateway.Developer'])
  const call = (path, { cookie = dev, method = 'GET', body, headers = {} } = {}) => fetch(base + path, {
    method,
    redirect: 'manual',
    headers: { cookie, ...(method === 'GET' ? {} : { origin }), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const etagFor = async (path, cookie = dev) => (await call(path, { cookie })).headers.get('etag')
  return { call, cookieFor, dev, logs, revoked, revokedWhere, etagFor, registry, devSessions }
}

const create = (call, cookie, app = 'beta') => call('/gw/api/dev/apps', { cookie, method: 'POST', body: { app, displayName: 'B', access: 'all', enabled: false, stage: 'live' } })

const orders = {
  app: 'orders', stage: 'live', staticUpstream: 'https://orders.internal.example.com',
  members: [bob.username], apis: ['prod'],
  release: {
    stageRevision: 'orders--b', prodRevision: 'orders--a', stageUpstream: 'https://orders---stage.internal.example.com',
    stageDigest: `sha256:${'b'.repeat(64)}`, previousRevision: null,
    development: { app: 'orders', displayName: 'Draft', members: [ann.username], apis: ['pgapi'] },
  },
}
const managed = {
  env: { GATEWAY_STATIC_UPSTREAM_SUFFIX: '.internal.example.com' },
  deployments: { acaVerified: true, managedApps: new Set(['orders']) },
  seed: { apps: [orders] },
}

test('unverified managed apps cannot enqueue a revision refresh', async t => {
  const { call } = await setup(t, { ...managed, deployments: { ...managed.deployments,
    acaVerified: false, refresh: async () => assert.fail('queued refresh'),
  } })
  assert.equal((await call('/gw/api/dev/apps/orders/revisions/refresh', { method: 'POST' })).status, 404)
})

test('only development members can read and refresh the published app revision inventory', async t => {
  let request
  const { call, cookieFor } = await setup(t, { ...managed, deployments: { ...managed.deployments,
    autoPrepare: true, manualDeactivate: true, cleanupApps: new Set(['orders']),
    revisions: async () => ({ status: 'empty', items: [], observedAt: null }),
    refresh: async input => { request = input },
  } })
  const path = '/gw/api/dev/apps/orders/revisions'
  const cookie = cookieFor(['Gateway.Developer'], bob)
  assert.equal((await call(path, { cookie })).status, 404)
  assert.equal((await call(`${path}/refresh`, { cookie, method: 'POST' })).status, 404)
  assert.equal(request, undefined)
  assert.deepEqual(await (await call(path)).json(), { status: 'empty', items: [], observedAt: null, cleanupEnabled: false })
  assert.equal((await call('/gw/api/apps/orders/deactivate', { method: 'POST', body: { revisions: ['orders--a'] } })).status, 403)
  assert.equal((await call(`${path}/refresh`, { method: 'POST' })).status, 202)
  assert.equal(request.requesterOid, ann.oid)
  assert.equal(request.app, 'orders')
  const admin = cookieFor(['Gateway.Admin'], bob)
  assert.equal((await call(path, { cookie: admin })).status, 200)
  assert.equal((await call(`${path}/refresh`, { cookie: admin, method: 'POST' })).status, 202)
  assert.equal(request.requesterOid, bob.oid)
})

test('published app retains a separately editable development projection and one ETag', async t => {
  const { call, registry, cookieFor } = await setup(t, managed)
  const path = '/gw/api/dev/apps/orders'
  const [app] = await (await call('/gw/api/dev/apps')).json()
  assert.equal(app.previewPath, '/app/orders-stage/')
  assert.equal(app.stage, 'dev')
  assert.equal(app.etag, (await registry.authoritative.getApp('orders')).etag)
  assert.doesNotMatch(JSON.stringify(app), /internal\.example|bob@example/)
  assert.deepEqual((await (await call(`${path}/app.config.json`)).json()).apis, ['pgapi'])
  assert.equal((await call(path, { cookie: cookieFor(['Gateway.Developer'], bob) })).status, 404)
  const headers = { 'if-match': app.etag }
  for (const body of [{ release: {} }, { staticUpstream: 'https://other.internal.example.com' }]) {
    assert.equal((await call(path, { method: 'PUT', headers, body })).status, 400)
  }
  assert.equal((await call(path, { method: 'DELETE', headers })).status, 403)
  assert.equal((await call(path, { method: 'PATCH', headers, body: { displayName: 'Draft 2' } })).status, 200)
  const saved = await registry.authoritative.getApp('orders')
  assert.equal(saved.release.development.displayName, 'Draft 2')
  assert.equal(saved.release.stageUpstream, orders.release.stageUpstream)
  assert.equal(saved.stage, 'live')
  assert.deepEqual(saved.apis, ['prod'])
  assert.deepEqual(saved.members, [bob.username])
  assert.equal(saved.staticUpstream.hostname, 'orders.internal.example.com')
})

test('reserved aliases and injected release data cannot be registered; real legacy aliases win', async t => {
  const { call } = await setup(t, { ...managed, seed: { apps: [orders, { app: 'orders-stage', apis: [] }] } })
  assert.equal((await create(call, undefined, 'new-stage')).status, 400)
  assert.equal((await call('/gw/api/dev/apps', { method: 'POST', body: { app: 'new', release: orders.release } })).status, 400)
  assert.equal((await call('/app/orders-stage/api/pgapi/')).status, 403)
  assert.equal((await (await call('/gw/api/dev/apps')).json())[0].previewPath, null)
})

test('a developer session uses the STAGE target during first approval before PROD exists', async t => {
  const release = { ...orders.release, prodRevision: null, generation: 'g', routing: { mode: 'revision', generation: 'g', version: 1 } }
  const { call, devSessions, dev } = await setup(t, { ...managed,
    seed: { apps: [{ ...orders, stage: 'dev', members: [ann.username], staticUpstream: null, release }] },
    deployments: { ...managed.deployments, blocked: async (name, route) => route?.revision !== 'orders--b' } })
  devSessions.get = () => ({ sessionId: dev.split('=')[1], user: { ...ann, roles: ['Gateway.Developer'] }, generation: 'g', app: 'orders' })
  assert.equal((await call('/auth/me', { headers: { 'x-gateway-dev-session': 'test' } })).status, 200)
})

test('revision routing pins the selected role and rechecks authorization on an ETag race', async t => {
  const routing = { mode: 'revision', generation: 'g', version: 1 }
  const release = { ...orders.release, generation: 'g', routing }
  const routes = []
  const { call, registry } = await setup(t, { ...managed, seed: { apps: [{ ...orders, release }] },
    deployments: { ...managed.deployments, enter: async (name, abort, route) => {
      routes.push(route)
      if (routes.length === 1) {
        const original = registry.authoritative.getApp
        registry.authoritative.getApp = async app => ({ ...await original(app), etag: 'changed', enabled: false })
      }
      return Object.assign(async () => {}, { valid: () => true })
    } } })
  assert.equal((await call('/app/orders/')).status, 404)
  assert.equal(routes[0].revision, 'orders--a')
  assert.equal(routes[0].target.hostname, 'orders--a.internal.example.com')
})

test('only hashed asset GET leases include live candidates for the requested role', async t => {
  const entry = revision => ({ revision, expiresAt: Date.now() + 60_000 })
  const release = { ...orders.release, generation: 'g', routing: { mode: 'revision', generation: 'g', version: 1 },
    previousRevision: 'orders--ancient', assetHistory: {
      stage: [entry('orders--d'), entry('orders--c'), entry('other--e'), { revision: 'orders--old', expiresAt: Date.now() }],
      prod: [entry('orders--f')],
    } }
  const routes = []
  const { call } = await setup(t, { ...managed, seed: { apps: [{ ...orders, release }] },
    deployments: { ...managed.deployments, enter: async (name, abort, route) => { routes.push(route); return null } } })
  for (const path of ['/app/orders-stage/assets/main-12345678.css', '/app/orders/assets/app-12345678.js', '/app/orders/'])
    assert.equal((await call(path)).status, 503)
  assert.deepEqual(routes.map(r => r.assetRevisions), [['orders--d', 'orders--c'], ['orders--f'], undefined])
})

test('legacy rollback keeps role-specific live assets and pins only the current revision for ordinary requests', async t => {
  const release = { ...orders.release, generation: 'g', routing: { mode: 'legacy', generation: 'g', version: 2 },
    assetHistory: { prod: [{ revision: 'orders--f', expiresAt: Date.now() + 60_000 }],
      stage: [{ revision: 'orders--d', expiresAt: Date.now() + 600_001 + 60_000 }, { revision: 'orders--c', expiresAt: Date.now() + 60_000 }] } }
  const routes = []
  const { call } = await setup(t, { ...managed, seed: { apps: [{ ...orders, release }] },
    deployments: { ...managed.deployments, enter: async (name, abort, route) => { routes.push(route); return null } } })
  for (const path of ['/app/orders-stage/assets/main-12345678.css', '/app/orders/assets/app-12345678.js', '/app/orders/'])
    assert.equal((await call(path)).status, 503)
  assert.deepEqual(routes.map(r => [r.revision, r.target, r.assetTargets?.map(a => a.target.hostname)]), [
    ['orders--b', undefined, ['orders--c.internal.example.com']],
    ['orders--a', undefined, ['orders--f.internal.example.com']],
    ['orders--a', undefined, undefined],
  ])
})

test('missing lease support disables historical asset targets', async t => {
  const release = { ...orders.release, generation: 'g', routing: { mode: 'revision', generation: 'g', version: 1 },
    assetHistory: { prod: [{ revision: 'orders--f', expiresAt: Date.now() + 60_000 }], stage: [] } }
  let seen
  const { call } = await setup(t, { ...managed, seed: { apps: [{ ...orders, release }] },
    deployments: { ...managed.deployments, blocked: async (name, route) => { seen = route; return true } } })
  assert.equal((await call('/app/orders/assets/app-12345678.js')).status, 503)
  assert.equal(seen.revision, 'orders--a')
  assert.equal(seen.assetTargets, undefined)
})

test('preview pins STAGE and rejects a revision belonging to another app', async t => {
  for (const stageRevision of ['orders--b', 'other--b']) {
    const release = { ...orders.release, generation: 'g', stageRevision, routing: { mode: 'revision', generation: 'g', version: 1 } }
    let seen
    const { call } = await setup(t, { ...managed, seed: { apps: [{ ...orders, release }] },
      deployments: { ...managed.deployments, enter: async (name, abort, route) => { seen = route; return null } } })
    assert.equal((await call('/app/orders-stage/')).status, 503)
    assert.equal(seen?.target.hostname, stageRevision === 'orders--b' ? 'orders--b.internal.example.com' : undefined)
  }
})

test('STAGE checks development role, membership and API list independently of PROD', async t => {
  const { call, cookieFor } = await setup(t, managed)
  assert.equal((await call('/app/orders-stage/api/pgapi/')).status, 404) // allowed, absent catalog entry
  assert.equal((await call('/app/orders-stage/api/prod/')).status, 403)
  assert.equal((await call('/app/orders/api/pgapi/')).status, 403)
  for (const cookie of [cookieFor([]), cookieFor(['Gateway.Developer'], bob)]) {
    assert.equal((await call('/app/orders-stage/', { cookie })).status, 403)
  }
  assert.equal((await call('/app/orders-stage?x=1')).headers.get('location'), '/app/orders-stage/?x=1')
})

test('managed dev blocks PROD even before a release exists', async t => {
  const { call } = await setup(t, { ...managed, seed: { apps: [{ app: 'orders', stage: 'dev', members: [ann.username] }] } })
  assert.equal((await call('/app/orders/')).status, 404)
  assert.equal((await call('/app/orders/api/prod/')).status, 404)
  assert.equal((await (await call('/gw/api/dev/apps')).json())[0].previewPath, null)
})

test('managed developer responses hide legacy addresses while preserving release fields on PUT', async t => {
  const dev = { ...orders, stage: 'dev', members: [ann.username] }
  const { call, registry } = await setup(t, { ...managed, seed: { apps: [dev] } })
  const path = '/gw/api/dev/apps/orders'
  const current = await call(path)
  assert.equal((await current.json()).staticUpstream, null)
  const updated = await call(path, {
    method: 'PUT', headers: { 'if-match': current.headers.get('etag') }, body: { displayName: 'Changed', staticUpstream: null },
  })
  assert.equal(updated.status, 200)
  assert.doesNotMatch(await updated.text(), /internal\.example/)
  const saved = await registry.authoritative.getApp('orders')
  assert.equal(saved.staticUpstream.hostname, 'orders.internal.example.com')
  assert.deepEqual(saved.release, dev.release)
})

test('STAGE and pairing recheck the development projection even with a warm registry', async t => {
  const { call, registry, cookieFor } = await setup(t, managed)
  const pair = `/dev/pair?app=orders&port=5173&challenge=${'a'.repeat(43)}&state=${'x'.repeat(16)}`
  assert.equal((await call(pair)).status, 200)
  assert.equal((await call(pair, { cookie: cookieFor(['Gateway.Developer'], bob) })).status, 403)
  assert.equal((await call(pair, { cookie: cookieFor([]) })).status, 403)
  await registry.listApps()
  registry.authoritative.getApp = async () => { throw Object.assign(new Error(), { code: 'REGISTRY_UNAVAILABLE' }) }
  for (const path of [pair, '/app/orders-stage/', '/app/orders/']) assert.equal((await call(path)).status, 503)
})

test('non developer gets 403', async t => {
  const { call, cookieFor } = await setup(t)
  const res = await call('/gw/api/dev/apps', { cookie: cookieFor([]) })
  assert.equal(res.status, 403)
  assert.equal((await res.json()).code, 'DEVELOPER_REQUIRED')
})

test('developer creates dev app with forced fields', async t => {
  const { call, logs, registry } = await setup(t)
  const res = await create(call)
  assert.equal(res.status, 201)
  const body = await res.json()
  assert.equal(body.stage, 'dev')
  assert.equal(body.access, 'members')
  assert.equal(body.enabled, true)
  assert.ok(body.members.includes('ann@example.io'))
  assert.deepEqual((await registry.authoritative.getApp('beta')).members, [{ oid: ann.oid, upn: ann.username }])
  assert.ok(body.etag)
  assert.equal(res.headers.get('etag'), body.etag)
  assert.ok(logs.some(line => line.includes('create-dev-app')))
})

test('developer cannot introduce an unverified UPN or inject an identity pair', async t => {
  const { call, etagFor } = await setup(t)
  const path = '/gw/api/dev/apps'
  await create(call)
  const tag = await etagFor(`${path}/beta`)
  for (const members of [['unknown@example.io'], [{ oid: ann.oid, upn: bob.username }], [bob.oid]]) {
    const post = await call(path, { method: 'POST', body: { app: 'new-app', members } })
    const put = await call(`${path}/beta`, { method: 'PUT', headers: { 'if-match': tag }, body: { members: [ann.username, ...members] } })
    for (const res of [post, put]) {
      assert.equal(res.status, 400)
      assert.equal((await res.json()).field, 'members')
    }
  }
})

test('name collision and reserved names are rejected', async t => {
  const { call, registry } = await setup(t, { seed: { apps: [alpha] } })
  const res = await create(call, undefined, 'alpha')
  assert.equal(res.status, 409)
  assert.equal((await res.json()).code, 'APP_EXISTS')
  assert.equal((await registry.getApp('alpha')).stage, 'live')
  const reserved = await create(call, undefined, 'gw')
  assert.equal(reserved.status, 400)
  assert.equal((await reserved.json()).code, 'INVALID_APP')
})

test('list is scoped to own dev apps; admin sees all', async t => {
  const { call, cookieFor } = await setup(t, { seed: { apps: [alpha] } })
  const a = cookieFor(['Gateway.Developer'], ann)
  const b = cookieFor(['Gateway.Developer'], bob)
  const admin = cookieFor(['Gateway.Admin'], { name: 'Root', username: 'root@example.io', oid: 'oid-9' })
  await create(call, a, 'aaa')
  await create(call, b, 'bbb')
  const names = async cookie => (await (await call('/gw/api/dev/apps', { cookie })).json()).map(app => app.app).sort()
  assert.deepEqual(await names(a), ['aaa'])
  assert.deepEqual(await names(b), ['bbb'])
  assert.deepEqual(await names(admin), ['aaa', 'bbb'])
})

test("other developer's and live apps are 404", async t => {
  const { call, cookieFor, etagFor } = await setup(t, { seed: { apps: [alpha] } })
  const a = cookieFor(['Gateway.Developer'], ann)
  const b = cookieFor(['Gateway.Developer'], bob)
  await create(call, a)
  const etag = await etagFor('/gw/api/dev/apps/beta', a)
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const res = await call('/gw/api/dev/apps/beta', { cookie: b, method, body: method === 'PUT' ? { displayName: 'x' } : undefined, headers: { 'if-match': etag } })
    assert.equal(res.status, 404, method)
  }
  const live = await call('/gw/api/dev/apps/alpha', { cookie: a, method: 'PUT', body: { displayName: 'x' }, headers: { 'if-match': 'x' } })
  assert.equal(live.status, 404)
})

test('developer downloads saved app settings with deployment metadata as an attachment', async t => {
  const { call } = await setup(t, {
    seed: { apis: [pgapi] },
    env: {
      RESOURCE_GROUP_NAME: ' app-rg ',
      ACA_ENVIRONMENT_NAME: 'app-env',
      CONTAINER_REGISTRY_NAME: 'appregistry',
      APP_PULL_IDENTITY_ID: '/subscriptions/sub/resourceGroups/identities/providers/Microsoft.ManagedIdentity/userAssignedIdentities/app-pull',
      APP_PULL_IDENTITY_RESOURCE_GROUP: 'identities',
      APP_WORKLOAD_PROFILE_NAME: 'apps',
      AZURE_CLIENT_ID: 'gateway-identity-client-id',
      GATEWAY_STATIC_UPSTREAM_SUFFIX: '.internal.example.com',
    },
    deploymentEnv: { RESOURCE_GROUP_NAME: 'local-rg', PREFIX: 'local' },
  })
  const created = await call('/gw/api/dev/apps', {
    method: 'POST',
    body: { app: 'beta', displayName: '베타', description: '할 일 관리', apis: ['pgapi'], staticUpstream: 'https://beta.internal.example.com' },
  })
  assert.equal(created.status, 201)
  const res = await call('/gw/api/dev/apps/beta/app.config.json', { headers: { host: 'different.example.com' } })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /^application\/json/)
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="app.config.json"')
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await res.json(), {
    app: 'beta',
    displayName: '베타',
    description: '할 일 관리',
    port: 5175,
    apis: ['pgapi'],
    gatewayUrl: origin,
    deploy: {
      resourceGroup: 'app-rg',
      environmentName: 'app-env',
      registryName: 'appregistry',
      pullIdentityId: '/subscriptions/sub/resourceGroups/identities/providers/Microsoft.ManagedIdentity/userAssignedIdentities/app-pull',
      pullIdentityResourceGroup: 'identities',
      workloadProfileName: 'apps',
      fqdn: 'beta.internal.example.com',
    },
  })
})

test('download uses local deployment settings, leaving unknown fields empty', async t => {
  const { call } = await setup(t, {
    deploymentEnv: {
      RESOURCE_GROUP_NAME: 'local-rg', ACA_ENVIRONMENT_NAME: 'local-env', CONTAINER_REGISTRY_NAME: 'localregistry', PREFIX: 'local',
    },
  })
  await create(call)
  const res = await call('/gw/api/dev/apps/beta/app.config.json')
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), {
    app: 'beta', displayName: 'B', description: '', port: 5175, apis: [], gatewayUrl: origin,
    deploy: {
      resourceGroup: 'local-rg', environmentName: 'local-env', registryName: 'localregistry', pullIdentityId: 'local-acr-pull-mi',
      pullIdentityResourceGroup: '', workloadProfileName: '', fqdn: '',
    },
  })
})

test('download requires access to the development app and does not change it', async t => {
  const { call, cookieFor, etagFor } = await setup(t, { seed: { apps: [alpha] }, env: { AZURE_CLIENT_ID: 'gateway-only' } })
  await create(call)
  const path = '/gw/api/dev/apps/beta/app.config.json'
  assert.equal((await call(path, { cookie: '' })).status, 401)
  assert.equal((await call(path, { cookie: cookieFor([]) })).status, 403)
  assert.equal((await call(path, { cookie: cookieFor(['Gateway.Developer'], bob) })).status, 404)
  assert.equal((await call('/gw/api/dev/apps/alpha/app.config.json')).status, 404)
  assert.equal((await call(path, { method: 'DELETE', headers: { 'if-match': await etagFor('/gw/api/dev/apps/beta') } })).status, 405)
  const res = await call(path, { cookie: cookieFor(['Gateway.Admin']) })
  assert.equal(res.status, 200)
  assert.deepEqual((await res.json()).deploy, {
    resourceGroup: '', environmentName: '', registryName: '', pullIdentityId: '',
    pullIdentityResourceGroup: '', workloadProfileName: '', fqdn: '',
  })
})

test('developer PUT requires current If-Match and keeps forced fields', async t => {
  const { call, etagFor, logs } = await setup(t)
  await create(call)
  const old = await etagFor('/gw/api/dev/apps/beta')
  const body = { displayName: 'B2', access: 'all', enabled: false, stage: 'live', members: ['ann@example.io'] }
  assert.equal((await call('/gw/api/dev/apps/beta', { method: 'PUT', body })).status, 428)
  const ok = await call('/gw/api/dev/apps/beta', { method: 'PUT', body, headers: { 'if-match': old } })
  assert.equal(ok.status, 200)
  const saved = await ok.json()
  assert.equal(saved.displayName, 'B2')
  assert.equal(saved.access, 'members')
  assert.equal(saved.enabled, true)
  assert.equal(saved.stage, 'dev')
  assert.ok(logs.some(line => line.includes('put-dev-app')))
  assert.equal((await call('/gw/api/dev/apps/beta', { method: 'PUT', body, headers: { 'if-match': old } })).status, 412)
})

test('developer cannot remove self; admin can', async t => {
  const { call, cookieFor, etagFor } = await setup(t)
  await create(call)
  const admin = cookieFor(['Gateway.Admin'], { name: 'Root', username: 'root@example.io', oid: 'oid-9' })
  const send = (cookie, etag) => call('/gw/api/dev/apps/beta', { cookie, method: 'PUT', body: { displayName: 'B', members: [] }, headers: { 'if-match': etag } })
  const res = await send(undefined, await etagFor('/gw/api/dev/apps/beta'))
  assert.equal(res.status, 400)
  assert.equal((await res.json()).code, 'MEMBER_REQUIRED')
  assert.equal((await send(admin, await etagFor('/gw/api/dev/apps/beta', admin))).status, 200)
})

test('only admins attach unapproved managed-identity APIs; developers keep ones already attached', async t => {
  const openai = { name: 'openai', upstream: 'https://ai.example.com/openai/v1', scopes: ['https://ai.azure.com/.default'], auth: 'managed-identity' }
  const { call, cookieFor, etagFor } = await setup(t, { seed: { apis: [pgapi, openai] } })
  const admin = cookieFor(['Gateway.Admin'], { name: 'Root', username: 'root@example.io', oid: '99999999-9999-9999-9999-999999999999' })
  const post = (cookie, app, apis) => call('/gw/api/dev/apps', { cookie, method: 'POST', body: { app, displayName: 'B', apis } })
  const put = async (cookie, apis, displayName = 'B') => call('/gw/api/dev/apps/beta', {
    cookie, method: 'PUT', body: { displayName, apis, members: ['ann@example.io'] }, headers: { 'if-match': await etagFor('/gw/api/dev/apps/beta', cookie) },
  })

  const denied = await post(undefined, 'beta', ['pgapi', 'openai'])
  assert.equal(denied.status, 403)
  assert.deepEqual(await denied.json(), { code: 'API_REQUIRES_ADMIN', field: 'apis' })
  assert.equal((await post(undefined, 'beta', ['pgapi'])).status, 201)
  const added = await put(undefined, ['pgapi', 'openai'])
  assert.equal(added.status, 403)
  assert.equal((await added.json()).code, 'API_REQUIRES_ADMIN')

  assert.equal((await put(admin, ['pgapi', 'openai'])).status, 200)
  const kept = await put(undefined, ['pgapi', 'openai'], 'B2')
  assert.equal(kept.status, 200)
  assert.deepEqual((await kept.json()).apis, ['pgapi', 'openai'])
  assert.equal((await post(admin, 'gamma', ['openai'])).status, 201)
})

test('developer creates and edits apps with a catalog-approved managed-identity API', async t => {
  const { call, cookieFor } = await setup(t)
  const admin = cookieFor(['Gateway.Admin'])
  const apiPath = '/gw/api/apis/openai'
  const api = { upstream: 'https://ai.example.com/openai/v1', scopes: ['https://ai.azure.com/.default'], auth: 'managed-identity', allowDevAttach: true }
  const bounded = { ...api, operations: ['POST /responses'] }
  assert.equal((await call(apiPath, { method: 'PUT', body: bounded })).status, 403)
  const unbounded = await call(apiPath, { cookie: admin, method: 'PUT', body: api })
  assert.equal(unbounded.status, 400)
  assert.equal((await unbounded.json()).field, 'allowDevAttach')
  const saved = await call(apiPath, { cookie: admin, method: 'PUT', body: bounded })
  assert.equal(saved.status, 200)
  assert.equal((await (await call(apiPath, { cookie: admin })).json()).allowDevAttach, true)

  const created = await call('/gw/api/dev/apps', { method: 'POST', body: { app: 'beta', apis: ['openai'] } })
  assert.equal(created.status, 201)
  assert.deepEqual((await created.json()).apis, ['openai'])
  const other = await create(call, undefined, 'gamma')
  const headers = { 'if-match': other.headers.get('etag') }
  const body = { apis: ['openai'] }
  const stranger = cookieFor(['Gateway.Developer'], bob)
  assert.equal((await call('/gw/api/dev/apps/gamma', { cookie: stranger, method: 'PUT', headers, body })).status, 404)
  const updated = await call('/gw/api/dev/apps/gamma', { method: 'PUT', headers, body })
  assert.equal(updated.status, 200)
  assert.deepEqual((await updated.json()).apis, ['openai'])
})

test('promoted app leaves developer scope', async t => {
  const { call, cookieFor, etagFor } = await setup(t)
  await create(call)
  const admin = cookieFor(['Gateway.Admin'], { name: 'Root', username: 'root@example.io', oid: 'oid-9' })
  const promote = await call('/gw/api/apps/beta/promote', { cookie: admin, method: 'POST', body: { access: 'all' }, headers: { 'if-match': await etagFor('/gw/api/dev/apps/beta', admin) } })
  assert.equal(promote.status, 200)
  assert.equal((await call('/gw/api/dev/apps/beta')).status, 404)
  assert.deepEqual(await (await call('/gw/api/dev/apps')).json(), [])
})

test('developer icon settings survive editing and promotion into the home catalog', async t => {
  const { call, cookieFor } = await setup(t)
  const appPath = '/gw/api/dev/apps/beta'
  const created = await call('/gw/api/dev/apps', {
    method: 'POST', body: { app: 'beta', icon: 'document', iconColor: 'blue' },
  })
  assert.equal(created.status, 201)
  const { icon, iconColor } = await created.json()
  assert.deepEqual({ icon, iconColor }, { icon: 'document', iconColor: 'blue' })
  const updated = await call(appPath, {
    method: 'PUT', headers: { 'if-match': created.headers.get('etag') }, body: { iconColor: 'slate' },
  })
  assert.equal(updated.status, 200)
  const admin = cookieFor(['Gateway.Admin'])
  const promoted = await call('/gw/api/apps/beta/promote', {
    cookie: admin, method: 'POST', headers: { 'if-match': updated.headers.get('etag') }, body: { access: 'all' },
  })
  assert.equal(promoted.status, 200)
  assert.match(await (await call('/')).text(), /href="\/app\/beta\/"[^>]*>\s*<span class="app-icon icon-document icon-color-slate"/)
})

test('delete requires If-Match and revokes dev sessions', async t => {
  const { call, etagFor, logs, revoked } = await setup(t)
  await create(call)
  assert.equal((await call('/gw/api/dev/apps/beta', { method: 'DELETE' })).status, 428)
  const res = await call('/gw/api/dev/apps/beta', { method: 'DELETE', headers: { 'if-match': await etagFor('/gw/api/dev/apps/beta') } })
  assert.equal(res.status, 204)
  assert.deepEqual(revoked, ['beta'])
  assert.ok(logs.some(line => line.includes('delete-dev-app')))
})

test('developer lists and revokes dev sessions of own app only', async t => {
  const { call, cookieFor, logs, revoked } = await setup(t, { seed: { apps: [alpha] } })
  await create(call)
  const path = '/gw/api/dev/apps/beta/dev-sessions'
  const list = await call(path)
  assert.equal(list.status, 200)
  assert.deepEqual(await list.json(), [])
  assert.equal((await call(path, { method: 'DELETE' })).status, 204)
  assert.deepEqual(revoked, ['beta'])
  assert.ok(logs.some(line => line.includes('revoke-dev-sessions')))
  const b = cookieFor(['Gateway.Developer'], bob)
  for (const method of ['GET', 'DELETE']) assert.equal((await call(path, { cookie: b, method })).status, 404, method)
  assert.equal((await call('/gw/api/dev/apps/alpha/dev-sessions')).status, 404)
  assert.equal((await call('/gw/api/dev/apis/pgapi/dev-sessions')).status, 404)
  assert.deepEqual(revoked, ['beta'])
})

test('apis list exposes names only', async t => {
  const { call } = await setup(t, { seed: { apis: [pgapi] } })
  const res = await call('/gw/api/dev/apis')
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), [{ name: 'pgapi' }])
})

test('cross origin write is rejected', async t => {
  const { call } = await setup(t)
  const res = await call('/gw/api/dev/apps', { method: 'POST', body: { app: 'beta', displayName: 'B' }, headers: { origin: 'http://evil.example' } })
  assert.equal(res.status, 403)
  assert.equal((await res.json()).code, 'ORIGIN_NOT_ALLOWED')
})

test('developer page renders developer mode without admin controls', async t => {
  const { call, cookieFor } = await setup(t)
  const res = await call('/gw/dev')
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/)
  assert.match(res.headers.get('content-security-policy'), /form-action 'self' https:\/\/login\.microsoftonline\.com;/)
  const html = await res.text()
  assert.match(html, /data-mode="developer"/)
  assert.match(html, /id="apps"/)
  assert.match(html, /src="\/gw\/dev\.js"/)
  assert.match(html, /id="dev-sessions"/)
  assert.match(html, /<a class="button" href="https:\/\/github\.com\/iljoong\/azure-appmgr\/releases\/latest\/download\/starter-template\.zip" rel="noopener noreferrer">스타터 ZIP 다운로드<\/a>/)
  assert.doesNotMatch(html, /<a[^>]*\sdownload\b/)
  assert.ok(html.includes('새 앱은 스타터 ZIP을 받은 뒤 앱의 설정 다운로드로 받은 app.config.json을 넣어 시작합니다.'))
  assert.doesNotMatch(res.headers.get('content-security-policy'), /github\.com/)
  for (const absent of ['apis-tab', 'name="access"', 'name="enabled"']) assert.ok(!html.includes(absent), absent)
  assert.equal((await call('/gw/dev', { cookie: cookieFor([]) })).status, 403)
  const script = await call('/gw/dev.js')
  assert.equal(script.status, 200)
  assert.match(script.headers.get('content-type'), /^text\/javascript/)
})

test('admin page has unified app filters and promote dialog without developer sessions', async t => {
  const { call, cookieFor } = await setup(t)
  const html = await (await call('/gw/admin', { cookie: cookieFor(['Gateway.Admin']) })).text()
  for (const text of ['id="app-filters"', 'id="promote-dialog"', 'data-mode="admin"']) assert.ok(html.includes(text), text)
  assert.doesNotMatch(html, /dev-apps-tab|앱\(개발\)|id="dev-sessions"/)
})

test('both app editors place named icon and color selects before basic information', async t => {
  const { call, cookieFor } = await setup(t)
  const admin = cookieFor(['Gateway.Admin'])
  for (const [page, cookie] of [['dev', undefined], ['admin', admin]]) {
    const html = await (await call(`/gw/${page}`, { cookie })).text()
    const row = html.match(/<fieldset[^>]+id="app-icon-fields"[^>]*>([\s\S]*?)<\/fieldset>\s*<section[^>]*>\s*<h3>기본 정보<\/h3>/)?.[1]
    assert.ok(row, page)
    assert.match(row, /<span[^>]+role="img" aria-label="아이콘 미리보기"><svg[^>]+>[\s\S]*?<\/svg><\/span>\s*<select[^>]+name="icon"/)
    assert.match(row, /<select[^>]+name="icon"[^>]*><option value="auto">.*?<option value="database">.*?<\/select>/)
    assert.match(row, /<select[^>]+name="iconColor"[^>]*><option value="auto">.*?<option value="rose">.*?<\/select>/)
  }
})

test('editor close and registration submit are accessible icon-only controls', async t => {
  const { call, cookieFor } = await setup(t)
  const admin = cookieFor(['Gateway.Admin'])
  for (const [page, cookie] of [['dev', undefined], ['admin', admin]]) {
    const html = await (await call(`/gw/${page}`, { cookie })).text()
    assert.match(html, /<button [^>]*id="cancel-edit"[^>]*aria-label="닫기"[^>]*><svg [^>]*aria-hidden="true"[^>]*>.*<\/svg><\/button>/)
    if (page === 'admin') {
      assert.match(html, /<button [^>]*id="promote-submit"[^>]*aria-label="등록"[^>]*><svg [^>]*aria-hidden="true"[^>]*>.*<\/svg><\/button>/)
    }
  }
})

test('header links follow roles', async t => {
  const { call, cookieFor } = await setup(t)
  const dev = await (await call('/')).text()
  assert.ok(dev.includes('href="/gw/dev"') && !dev.includes('href="/gw/admin"'))
  const admin = await (await call('/', { cookie: cookieFor(['Gateway.Admin']) })).text()
  assert.ok(admin.includes('href="/gw/dev"') && admin.includes('href="/gw/admin"'))
  const user = await (await call('/', { cookie: cookieFor([]) })).text()
  assert.ok(!user.includes('href="/gw/dev"') && !user.includes('href="/gw/admin"'))
})

test('wildcard If-Match is not a precondition', async t => {
  const { call, etagFor } = await setup(t)
  await create(call)
  const body = { displayName: 'Changed', members: ['ann@example.io'] }
  assert.equal((await call('/gw/api/dev/apps/beta', { method: 'PUT', body, headers: { 'if-match': '*' } })).status, 428)
  assert.equal((await call('/gw/api/dev/apps/beta', { method: 'DELETE', headers: { 'if-match': '*' } })).status, 428)
  assert.equal((await (await call('/gw/api/dev/apps/beta')).json()).displayName, 'B')
  assert.ok(await etagFor('/gw/api/dev/apps/beta'))
})

test('non-string members are rejected with 400', async t => {
  const { call, etagFor } = await setup(t)
  const post = await call('/gw/api/dev/apps', { method: 'POST', body: { app: 'beta', displayName: 'B', members: [1] } })
  assert.equal(post.status, 400)
  assert.deepEqual(await post.json(), { code: 'INVALID_APP', field: 'members' })
  await create(call)
  const put = await call('/gw/api/dev/apps/beta', { method: 'PUT', body: { displayName: 'B', members: [1] }, headers: { 'if-match': await etagFor('/gw/api/dev/apps/beta') } })
  assert.equal(put.status, 400)
  assert.deepEqual(await put.json(), { code: 'INVALID_APP', field: 'members' })
})

test('developer PUT revokes dev sessions of removed members', async t => {
  const { call, etagFor, cookieFor, revokedWhere } = await setup(t)
  const created = await call('/gw/api/dev/apps', { method: 'POST', body: { app: 'beta', displayName: 'B', members: ['bob@example.io'] } })
  assert.equal(created.status, 201)
  const cookie = cookieFor(['Gateway.Developer'], { ...bob, username: 'renamed@example.io' })
  assert.equal((await call('/gw/api/dev/apps/beta', { cookie })).status, 200)
  const res = await call('/gw/api/dev/apps/beta', { method: 'PUT', body: { displayName: 'B', members: ['ann@example.io'] }, headers: { 'if-match': await etagFor('/gw/api/dev/apps/beta') } })
  assert.equal(res.status, 200)
  assert.equal(revokedWhere.length, 1)
  assert.equal(revokedWhere[0].app, 'beta')
  assert.equal(revokedWhere[0].predicate(bob), true)
  assert.equal(revokedWhere[0].predicate(ann), false)
  assert.equal((await call('/gw/api/dev/apps/beta', { cookie })).status, 404)
})
