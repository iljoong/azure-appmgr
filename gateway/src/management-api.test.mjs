import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { rm } from 'node:fs/promises'
import { test } from 'node:test'
import { createDevSessionStore } from './dev-sessions.mjs'
import { createFileStore } from './registry/file-store.mjs'
import { createRegistry } from './registry/registry.mjs'
import { createTableStore } from './registry/table-store.mjs'
import { createGatewayServer } from './server.mjs'
import { createSessionStore } from './sessions.mjs'
import { createMemoryStore } from './test-store.mjs'

const oid = '44444444-4444-4444-4444-444444444444'
const teammate = { oid: '55555555-5555-5555-5555-555555555555', upn: 'teammate@example.org' }
const app = { app: 'own', stage: 'dev', members: [oid], description: 'keep', staticUpstream: 'http://localhost:3001/',
  apis: ['managed'], icon: 'spark', iconColor: 'amber', access: 'members', enabled: false }
const apps = '/gw/api/dev/apps'
const headers = { authorization: 'Bearer good' }
const origin = 'http://localhost:8080'

async function setup(t, enabled = true, suppliedStore, deployments) {
  const store = suppliedStore ?? createMemoryStore({ apps: [app, { ...app, app: 'live', stage: 'live' },
    { ...app, app: 'other', members: ['other-oid'] }, { ...app, app: 'legacy', members: ['user@example.org'] }],
    apis: [{ name: 'managed', auth: 'managed-identity', upstream: 'https://example.org', scopes: ['scope'] }] })
  const registry = createRegistry({ store, knownMembers: [teammate] })
  const sessions = createSessionStore()
  const devSessions = createDevSessionStore()
  const cookie = `gw=${sessions.create({ user: { username: 'user@example.org', oid, roles: ['Gateway.Admin'] } }).id}`
  const logs = []
  const server = createGatewayServer({ registry, sessions, devSessions, deployments, config: { management: { enabled }, publicOrigin: new URL(origin) },
    auth: { logoutUrl: () => 'https://example.org' }, log: entry => logs.push(JSON.parse(entry)),
    verifyManagementToken: async token => {
      if (!['good', 'reader', 'writer', 'visitor', 'named', 'admin', 'other-admin'].includes(token)) throw new Error('invalid')
      return { tenantId: 'tenant', oid: token === 'other-admin' ? teammate.oid : oid, ...(token === 'named' && { username: 'user@example.org' }), clientId: 'cli',
        roles: [token === 'visitor' ? 'Gateway.User' : token.endsWith('admin') ? 'Gateway.Admin' : 'Gateway.Developer'],
        scopes: [token === 'reader' ? 'DevApps.Read' : token === 'writer' ? 'DevApps.Write' : 'Gateway.Management.ReadWrite'] }
    } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const call = (path, method = 'GET', auth = headers, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method, redirect: 'manual', headers: { ...(body && { 'content-type': 'application/json' }), ...auth }, body: JSON.stringify(body),
  })
  return { call, cookie, store, logs, registry, devSessions }
}

test('registry deployment authorization ignores lists and refuses unmigrated releases', async t => {
  const deployments = { policySource: 'registry', managedApps: new Set(['own']), acaVerified: true, autoPrepare: true,
    start: async (...args) => ({ first: args[6] }) }
  const { call, store } = await setup(t, true, undefined, deployments)
  const start = () => call(`${apps}/own/deployments`, 'POST', headers, {})
  const released = { ...app, release: { generation: 'g' } }
  await store.putApp(released)
  assert.equal((await start()).status, 409)
  await store.putApp({ ...app, staticUpstream: null })
  assert.deepEqual(await (await start()).json(), { first: true })
  deployments.autoPrepare = false
  await store.putApp({ ...released, deploymentPolicy: { provisioning: 'automatic', autoCleanup: false } })
  assert.equal((await start()).status, 409)
  deployments.managedApps.clear()
  await store.putApp({ ...released, deploymentPolicy: { provisioning: 'manual', autoCleanup: false } })
  assert.equal((await start()).status, 201)
  deployments.acaVerified = false
  assert.equal((await start()).status, 503)
})

test('only Web admins can edit registry cleanup with a reviewed ETag, settings lock and audit', async t => {
  const locks = []
  const deployments = { policySource: 'registry', acaVerified: true, autoPrepare: true, manualDeactivate: true,
    saveSettings: async (name, etag, write) => { locks.push([name, etag]); return write() } }
  const { call, cookie, store, logs } = await setup(t, true, undefined, deployments)
  const path = '/gw/api/apps/own'
  const policy = { provisioning: 'automatic', autoCleanup: false }
  const release = { generation: 'g', resourceId: 'r', change: 'c', routingVersion: 'v' }
  const base = { ...app, release, staticUpstream: null }
  const etag = await store.putApp({ ...base, deploymentPolicy: policy })
  const auth = { cookie, origin, 'if-match': etag }
  const edit = { deploymentPolicy: { autoCleanup: true } }
  const put = (body, authz = auth) => call(path, 'PUT', authz, { members: [], ...body })
  assert.deepEqual((await (await call(path, 'GET', { cookie })).json()).deploymentPolicy, policy)
  assert.equal((await (await call(`${apps}/own`)).json()).deploymentPolicy, undefined)
  assert.deepEqual((await (await call(`${apps}/own`, 'GET', { cookie })).json()).deploymentInfo, { ...policy, routing: 'legacy' })
  assert.equal((await (await call(`${apps}/own`, 'GET', headers)).json()).deploymentInfo, undefined)
  assert.equal((await put(edit, { cookie, origin })).status, 428)
  assert.equal((await put(edit, { ...auth, 'if-match': '"old"' })).status, 412)
  assert.equal((await put({ deploymentPolicy: { provisioning: 'manual', autoCleanup: true } })).status, 400)
  assert.equal((await put({ deploymentPolicy: { autoCleanup: 'true' } })).status, 400)
  for (const method of ['PATCH', 'PUT']) assert.equal((await call(`${apps}/own`, method, auth, edit)).status, 400)
  assert.equal((await call(`${apps}/own`, 'PATCH', { ...headers, 'if-match': etag }, edit)).status, 400)
  assert.equal((await call(apps, 'POST', { cookie, origin }, { app: 'new', ...edit })).status, 400)
  assert.equal((await put(edit)).status, 200)
  assert.deepEqual(locks, [['own', etag]])
  assert.ok(logs.some(entry => entry.target === 'own' && entry.actor === 'user@example.org' && entry.autoCleanup === true && entry.previousAutoCleanup === false))
  const saved = await store.getApp('own')
  assert.deepEqual(saved.release, release)
  assert.deepEqual(saved.deploymentPolicy, { ...policy, autoCleanup: true })
  assert.equal((await call(`${apps}/own`, 'PUT', { ...auth, 'if-match': saved.etag }, { displayName: 'New' })).status, 200)
  assert.deepEqual((await store.getApp('own')).deploymentPolicy, saved.deploymentPolicy)
  auth['if-match'] = await store.putApp(base)
  assert.equal((await put({})).status, 409)
  assert.equal((await call(`${apps}/own`, 'PATCH', { ...headers, 'if-match': auth['if-match'] }, { description: 'no' })).status, 409)
  auth['if-match'] = await store.putApp(app)
  assert.equal((await put(edit)).status, 400)
})

test('manual policy needs confirmed scoped cleanup rights without the global role', async t => {
  const deployments = { policySource: 'registry', acaVerified: true, manualDeactivate: false,
    saveSettings: async (_app, _etag, write) => write() }
  const { call, cookie, store } = await setup(t, true, undefined, deployments)
  const current = { ...app, release: { generation: 'g' }, deploymentPolicy: { provisioning: 'manual', autoCleanup: false } }
  for (const granted of [false, true]) {
    const etag = await store.putApp({ ...current, release: { ...current.release, cleanupAuthorized: granted } })
    const response = await call('/gw/api/apps/own', 'PUT', { cookie, origin, 'if-match': etag }, { deploymentPolicy: { autoCleanup: true } })
    assert.equal(response.status, granted ? 200 : 403)
  }
})

test('cleanup-only edits keep live and development settings; a disabled global permission cannot be bypassed', async t => {
  const deployments = { policySource: 'registry', acaVerified: true, autoPrepare: true, manualDeactivate: false,
    saveSettings: async (_app, _etag, write) => write() }
  const { call, cookie, store } = await setup(t, true, undefined, deployments)
  const release = { generation: 'g', development: { ...app, staticUpstream: null } }
  const live = { ...app, stage: 'live', release, deploymentPolicy: { provisioning: 'automatic', autoCleanup: false } }
  const etag = await store.putApp(live)
  const request = () => call('/gw/api/apps/own', 'PUT', { cookie, origin, 'if-match': etag }, { deploymentPolicy: { autoCleanup: true } })
  assert.equal((await request()).status, 403)
  deployments.manualDeactivate = true
  assert.equal((await request()).status, 200)
  const saved = await store.getApp('own')
  assert.equal(saved.staticUpstream, live.staticUpstream)
  assert.equal(saved.description, live.description)
  assert.deepEqual(saved.members, app.members)
  assert.deepEqual(saved.release.development.members, app.members)
  assert.equal(saved.release.development.deploymentPolicy, undefined)
})

test('registry manual apps retain explicit delete and cleanup rights without granting them to automatic apps', async t => {
  const deployments = { policySource: 'registry', acaVerified: true, autoPrepare: true, manualDeactivate: false,
    managedApps: new Set(['own']), cleanupApps: new Set(['own']), revisions: async () => ({ items: [] }) }
  const { call, cookie, store } = await setup(t, true, undefined, deployments)
  for (const [provisioning, autoCleanup, canDelete, canDeactivate] of [
    ['automatic', true, false, false], ['manual', true, true, true], ['manual', false, true, false],
  ]) {
    await store.putApp({ ...app, release: { generation: 'g', resourceId: 'r', change: 'c', cleanupAuthorized: true }, deploymentPolicy: { provisioning, autoCleanup } })
    const result = await (await call('/gw/api/apps/own', 'GET', { cookie })).json()
    assert.equal(result.revisions.deleteAllowed, canDelete)
    assert.equal((await (await call(`${apps}/own/revisions`, 'GET', { cookie })).json()).cleanupEnabled, canDeactivate)
  }
})

test('deployment conflicts expose a safe reason only after membership checks', async t => {
  const activity = { kind: 'routing', startedAt: '2026-12-24T02:48:23.089Z' }
  const deployments = { autoPrepare: true, acaVerified: true, activity: async () => activity,
    activities: async () => new Map([['own', activity]]),
    start: async () => { throw Object.assign(Error(), { expose: true, status: 409, code: 'DEPLOYMENT_ACTIVE' }) } }
  const { call, store, cookie } = await setup(t, true, undefined, deployments)
  await store.putApp({ ...app, staticUpstream: null })
  const start = name => call(`${apps}/${name}/deployments`, 'POST', headers, {})
  assert.equal((await start('other')).status, 404)
  assert.deepEqual(await (await start('own')).json(), { code: 'DEPLOYMENT_ACTIVE', activity })
  deployments.blocked = async () => true
  assert.deepEqual(await (await start('own')).json(), { code: 'DEPLOYMENT_ACTIVE', activity })
  const list = await (await call('/gw/api/apps', 'GET', { cookie })).json()
  assert.deepEqual(list.find(row => row.app === 'own').activity, activity)
})

test('automatic admission is limited to unconnected registered OID members and rechecks aliases', async t => {
  const deploymentId = `own.${randomUUID()}`
  const row = { app: 'own', deploymentId, operation: 'deploy', requesterOid: oid, status: 'awaitingUpload' }
  const deployments = { managedApps: new Set(), acaVerified: true, autoPrepare: true, reservedApps: new Set(['own']),
    start: async (...args) => { row.autoPrepare = args[6]; return { deploymentId } }, get: async () => row,
    complete: async () => ({ status: 'queued' }) }
  const { call, store } = await setup(t, true, undefined, deployments)
  const path = `${apps}/own/deployments`
  for (const name of ['missing', 'legacy', 'other', 'live'])
    assert.equal((await call(`${apps}/${name}/deployments`, 'POST', headers, {})).status, 404)
  assert.equal((await call(path, 'POST', headers, {})).status, 409)
  deployments.reservedApps.clear()
  assert.equal((await call(path, 'POST', headers, {})).status, 409)
  row.appEtag = await store.putApp({ ...app, staticUpstream: null })
  assert.equal((await call(path, 'POST', headers, {})).status, 201)
  assert.equal(row.autoPrepare, true)
  await store.putApp({ ...app, app: 'own-stage' })
  assert.equal((await call(`${path}/${deploymentId}/complete`, 'POST', headers, {})).status, 409)
  assert.equal((await call(path, 'POST', headers, {})).status, 409)
})

test('automatic eligibility protects in-progress writes without converting ordinary apps to managed apps', async t => {
  const deployments = { managedApps: new Set(), acaVerified: true, autoPrepare: true,
    saveSettings: async () => { throw Object.assign(Error(), { expose: true, code: 'DEPLOYMENT_ACTIVE', status: 409 }) } }
  const { call, cookie, store } = await setup(t, true, undefined, deployments)
  const etag = await store.putApp({ ...app, staticUpstream: null })
  const auth = { cookie, origin, 'if-match': etag }
  assert.ok(!(await (await call(`${apps}/own`)).json()).managed)
  assert.equal((await call(`${apps}/own`, 'PATCH', { ...headers, 'if-match': etag }, { apis: [] })).status, 409)
  assert.equal((await call('/gw/api/apps/own/promote', 'POST', auth, { access: 'all' })).status, 409)
  assert.equal((await call('/gw/api/apps/own', 'DELETE', auth)).status, 409)
  assert.equal((await store.getApp('own')).etag, etag)
})

test('automatic redeploys do not request creation or change PROD and do not authorize deletion', async t => {
  const commands = []
  const deployments = { managedApps: new Set(), acaVerified: true, autoPrepare: true,
    start: async (...args) => { commands.push(args); return { deploymentId: `own.${randomUUID()}` } },
    transition: async command => { commands.push(command); return { status: 'queued' } } }
  const { call, cookie, store } = await setup(t, true, undefined, deployments)
  const etag = await store.putApp({ ...app, stage: 'live', release: { generation: `own.${randomUUID()}`, resourceId: 'aca', change: 'change',
    development: { ...app, apis: [], staticUpstream: null }, prodRevision: 'own--a', stageRevision: 'own--b' } })
  const auth = { cookie, origin, 'if-match': etag }
  assert.equal((await call(`${apps}/own/deployments`, 'POST', headers, {})).status, 201)
  assert.notEqual(commands[0][6], true)
  assert.deepEqual((await store.getApp('own')).apis, ['managed'])
  assert.equal((await call('/gw/api/apps/own/promote', 'POST', auth, { revision: 'own--b' })).status, 202)
  assert.equal((await call('/gw/api/apps/own', 'DELETE', auth, { confirm: 'own' })).status, 409)
  assert.equal(commands.length, 2)
})

test('deployment start rejects stale settings after authorization and accepts current or omitted If-Match', async t => {
  const started = []
  const { call, store } = await setup(t, true, undefined, {
    managedApps: new Set(['own']), acaVerified: true,
    start: async (_name, _oid, _admin, _commit, _mode, etag) => {
      started.push(etag)
      return { deploymentId: `own.${randomUUID()}` }
    },
  })
  const path = `${apps}/own/deployments`
  const old = (await call(`${apps}/own`)).headers.get('etag')
  const current = await store.putApp({ ...app, staticUpstream: null, apis: [] })
  const stale = { ...headers, 'if-match': old }
  assert.equal((await call(path, 'POST', { ...stale, authorization: 'Bearer other-admin' }, {})).status, 404)
  const conflict = await call(path, 'POST', stale, {})
  assert.equal(conflict.status, 412)
  assert.deepEqual(await conflict.json(), { code: 'RECORD_MODIFIED' })
  assert.deepEqual(started, [])
  assert.equal((await call(path, 'POST', { ...headers, 'if-match': current }, {})).status, 201)
  assert.equal((await call(path, 'POST', headers, {})).status, 201)
  assert.deepEqual(started, [current, current])
})

test('deployment endpoints require current dev app access; completing also binds the requester', async t => {
  const deploymentId = `own.${randomUUID()}`
  const row = { deploymentId, app: 'own', requesterOid: oid, operation: 'deploy', status: 'awaitingUpload', eventsJson: '[]' }
  const deployments = {
    managedApps: new Set(),
    upload: async (_row, req) => {
      let bytes = 0
      for await (const chunk of req) bytes += chunk.length
      assert.ok(bytes > 0)
    },
    start: async () => ({ deploymentId, expiresAt: '2026-01-01T00:00:00.000Z', uploadUrl: 'https://blob.invalid/?sig=private' }),
    get: async (name, id) => name === row.app && id === deploymentId ? row : undefined,
    complete: async () => ({ deploymentId, status: 'queued' }),
  }
  const { call, store, logs } = await setup(t, true, undefined, deployments)
  const start = `${apps}/own/deployments`
  for (const [verified, status, code] of [[false, 503, 'ACA_PRECONDITIONS_UNVERIFIED'], [true, 409, 'APP_NOT_AUTHORIZED']]) {
    deployments.acaVerified = verified
    const denied = await call(start, 'POST', headers, {})
    assert.equal(denied.status, status)
    assert.deepEqual(await denied.json(), { code })
    assert.equal((await call(start, 'POST', { authorization: 'Bearer other-admin' }, {})).status, 404)
  }
  deployments.managedApps.add('own')
  assert.equal((await call(start, 'POST', headers, {})).status, 409)
  row.appEtag = await store.putApp({ ...app, staticUpstream: null })
  assert.equal((await call(start, 'POST', { authorization: 'Bearer other-admin' }, {})).status, 404)
  assert.equal((await call(start, 'POST', {}, {})).status, 401)
  for (const token of ['reader', 'visitor']) assert.equal((await call(start, 'POST', { authorization: `Bearer ${token}` }, {})).status, 403)
  for (const name of ['legacy', 'other', 'live']) assert.equal((await call(`${apps}/${name}/deployments`, 'POST', headers, {})).status, 404)
  const created = await call(start, 'POST', headers, { commit: 'a'.repeat(40) })
  assert.equal(created.status, 201)
  assert.equal(created.headers.get('cache-control'), 'no-store')
  const complete = `${start}/${deploymentId}/complete`
  const source = `${start}/${deploymentId}/source`
  const gzip = { ...headers, 'content-type': 'application/gzip' }
  deployments.acaVerified = false
  assert.equal((await call(start, 'POST', headers, {})).status, 503)
  assert.equal((await call(source, 'PUT', gzip, 'abc')).status, 404)
  assert.equal((await call(complete, 'POST', headers, {})).status, 404)
  deployments.acaVerified = true
  assert.equal((await call(source, 'PUT', { ...gzip, authorization: 'Bearer other-admin' }, 'abc')).status, 404)
  assert.equal((await call(source, 'PUT', headers, 'abc')).status, 415)
  assert.equal((await call(source, 'PUT', gzip, 'abc')).status, 201)
  assert.equal((await call(`${apps}/other/deployments/${deploymentId}/complete`, 'POST', { authorization: 'Bearer admin' }, {})).status, 404)
  assert.equal((await call(complete, 'POST', { authorization: 'Bearer other-admin' }, {})).status, 404)
  assert.equal((await call(complete, 'POST', headers, {})).status, 202)
  const status = `/gw/api/dev/deployments/${deploymentId}`
  assert.deepEqual(await (await call(status)).json(), { deploymentId, status: 'awaitingUpload' })
  assert.equal((await call(`${status}/logs`)).status, 200)
  assert.equal((await call(`${status}/logs?cursor=-1`)).status, 400)
  row.status = 'succeeded'
  assert.deepEqual(await (await call(status)).json(), { deploymentId, status: 'succeeded', previewUrl: '/app/own-stage/' })
  row.appPath = '/app/own/'
  assert.equal((await (await call(status)).json()).appPath, '/app/own/')
  row.status = 'failed'
  row.errorCode = 'https://blob.invalid/?sig=private'
  row.eventsJson = JSON.stringify([{ status: 'failed', at: '2026-01-01T01:00:00.000Z', raw: row.errorCode }])
  assert.deepEqual(await (await call(status)).json(), { deploymentId, status: 'failed', error: 'DEPLOYMENT_FAILED' })
  assert.deepEqual(await (await call(`${status}/logs`)).json(), {
    events: [{ status: 'failed', at: '2026-01-01T01:00:00.000Z' }], nextCursor: '1',
  })
  await store.putApp({ ...app, stage: 'live' })
  for (const path of [status, `${status}/logs`]) assert.equal((await call(path)).status, 404)
  assert.equal((await call(complete, 'POST', headers, {})).status, 404)
  assert.doesNotMatch(JSON.stringify(logs), /sig=private/)
})

test('unverified allowlisted apps cannot fall back to direct promotion or deletion before first release', async t => {
  const { call, cookie, store } = await setup(t, true, undefined, { managedApps: new Set(['own']), acaVerified: false })
  const auth = { cookie, origin, 'if-match': await store.putApp({ ...app, staticUpstream: null }) }
  const path = '/gw/api/apps/own'
  assert.equal((await call(`${path}/promote`, 'POST', auth, { access: 'all' })).status, 403)
  assert.equal((await call(path, 'DELETE', auth)).status, 409)
  assert.equal((await store.getApp('own')).stage, 'dev')
})

test('first deploy cannot lose the registration to a direct admin delete before release commit', async t => {
  const deployments = { managedApps: new Set(['own']), acaVerified: true, blocked: async () => false }
  const { call, cookie, store } = await setup(t, true, undefined, deployments)
  const auth = { cookie, origin, 'if-match': await store.putApp({ ...app, staticUpstream: null }) }
  assert.equal((await call('/gw/api/apps/own', 'DELETE', auth, { confirm: 'own' })).status, 409)
  assert.equal((await store.getApp('own')).etag, auth['if-match'])
})

test('managed promotion is pinned to the reviewed revision and cannot silently publish as a legacy app', async t => {
  const commands = []
  const deployments = { managedApps: new Set(['own']), transition: async command => {
    commands.push(command)
    return { deploymentId: `own.${randomUUID()}`, status: 'queued' }
  } }
  const { call, cookie, store } = await setup(t, true, undefined, deployments)
  const auth = { cookie, origin, 'if-match': await store.putApp({ ...app, staticUpstream: null, release: {
    stageRevision: 'own--a', stageDigest: `sha256:${'a'.repeat(64)}`,
  } }) }
  const path = '/gw/api/apps/own/promote'
  deployments.acaVerified = false
  assert.equal((await call(path, 'POST', auth, { access: 'all', revision: 'own--a' })).status, 403)
  assert.equal((await (await call('/gw/api/apps/own', 'GET', auth)).json()).revisions.allowed, false)
  deployments.acaVerified = true
  assert.equal((await call(path, 'POST', auth, { access: 'all', revision: 'own--old' })).status, 412)
  assert.equal((await call(path, 'POST', auth, { access: 'all', revision: 'own--a', enabled: false })).status, 202)
  assert.equal(JSON.parse(commands[0].promotionJson).enabled, false)
  assert.equal(commands.length, 1)
  assert.equal(commands[0].targetRevision, 'own--a')
  assert.equal(commands[0].appEtag, auth['if-match'])
  assert.equal((await store.getApp('own')).stage, 'dev')
  auth['if-match'] = await store.putApp({ ...app, staticUpstream: null, stage: 'live',
    release: { development: { members: [oid] }, prodRevision: 'own--b', previousRevision: 'own--a', stageRevision: 'own--c' } })
  const rollback = '/gw/api/apps/own/rollback'
  assert.equal((await call(rollback, 'POST', auth, { revision: 'own--c' })).status, 412)
  assert.equal((await call(rollback, 'POST', auth, { revision: 'own--a' })).status, 409)
  const live = await store.getApp('own')
  live.release.historyId = `own.${randomUUID()}`
  auth['if-match'] = await store.putApp(live)
  deployments.acaVerified = false
  assert.equal((await call(rollback, 'POST', auth, { revision: 'own--a' })).status, 403)
  deployments.acaVerified = true
  assert.equal((await call(rollback, 'POST', auth, { revision: 'own--a' })).status, 202)
  assert.equal(commands[1].operation, 'rollback')
  assert.equal(commands[1].targetRevision, 'own--a')
})

test('Web admin deactivation pins only confirmed active unprotected names on a ready inventory', async t => {
  const accepted = { deploymentId: `own.${randomUUID()}`, status: 'queued' }
  const commands = []
  const items = ['own--a', 'own--b', 'own--c'].map((name, i) => ({ name, active: true, canDeactivate: i !== 2 }))
  const snapshot = { status: 'ready', items }
  const deployments = { managedApps: new Set(['own']), acaVerified: true, cleanupApps: new Set(),
    revisions: async () => snapshot, transition: async command => { commands.push(command); return accepted },
    get: async () => ({ ...commands[0], ...accepted }) }
  const { call, cookie, store } = await setup(t, true, undefined, deployments)
  const etag = await store.putApp({ ...app, staticUpstream: null, release: {
    generation: 'g', resourceId: 'resource', stageRevision: 'own--c', change: 'change',
  } })
  const path = '/gw/api/apps/own/deactivate'
  const auth = { cookie, origin, 'if-match': etag }
  const revisions = ['own--b', 'own--a']
  const post = (body = { revisions }, headers = auth) => call(path, 'POST', headers, body)
  assert.equal((await post()).status, 403)
  deployments.cleanupApps.add('own')
  assert.equal((await (await call(`${apps}/own/revisions`, 'GET', { cookie })).json()).cleanupEnabled, true)
  assert.equal((await post(undefined, { authorization: 'Bearer admin' })).status, 403)
  assert.equal((await post(undefined, { cookie, origin })).status, 428)
  assert.equal((await post(undefined, { ...auth, 'if-match': '"old"' })).status, 412)
  for (const invalid of [[], 'own--a', ['own--a', 'own--a'], ['other--a'], [null]]) {
    assert.equal((await post({ revisions: invalid })).status, 400)
  }
  assert.equal((await post({ revisions, operation: 'cleanup' })).status, 400)
  assert.equal((await post({ revisions: Array.from({ length: 51 }, (_, i) => `own--r${i}`) })).status, 413)
  assert.equal((await post({ revisions: ['own--c'] })).status, 409)
  assert.equal((await post({ revisions: ['own--missing'] })).status, 409)
  snapshot.status = 'stale'
  assert.equal((await post()).status, 409)
  assert.equal(commands.length, 0)
  snapshot.status = 'ready'
  assert.equal((await post()).status, 202)
  assert.deepEqual(commands[0], { app: 'own', operation: 'deactivate', requesterOid: oid, appEtag: etag,
    generation: 'g', targetsJson: JSON.stringify(revisions) })
  assert.deepEqual(await (await call(`/gw/api/apps/own/operations/${accepted.deploymentId}`, 'GET', { cookie })).json(),
    { ...accepted, operation: 'deactivate' })
})

test('manual mode enables Web admin single and bulk actions for released automatic and explicit apps only', async t => {
  const commands = []
  const items = ['own--a', 'own--b'].map(name => ({ name, active: true, canDeactivate: true }))
  const deployments = { managedApps: new Set(), acaVerified: true, autoPrepare: true, manualDeactivate: true,
    reservedApps: new Set(), revisions: async () => ({ status: 'ready', items }),
    transition: async command => { commands.push(command); return { status: 'queued' } } }
  const { call, cookie, store } = await setup(t, true, undefined, deployments)
  const list = () => call(`${apps}/own/revisions`, 'GET', { cookie })
  const auth = { cookie, origin, 'if-match': await store.putApp(app) }
  const post = (...revisions) => call('/gw/api/apps/own/deactivate', 'POST', auth, { revisions })
  assert.equal((await list()).status, 404)
  assert.equal((await post('own--a')).status, 404)
  const release = { generation: 'g', resourceId: 'r', change: 'c', stageRevision: 'own--stage' }
  auth['if-match'] = await store.putApp({ ...app, staticUpstream: null, release })
  assert.equal((await (await list()).json()).cleanupEnabled, true)
  assert.equal((await post('own--a')).status, 202)
  deployments.managedApps.add('own')
  assert.equal((await (await list()).json()).cleanupEnabled, true)
  assert.equal((await post('own--a', 'own--b')).status, 202)
  assert.deepEqual(commands.map(command => JSON.parse(command.targetsJson)), [['own--a'], ['own--a', 'own--b']])
  items[0].protectedReason = '현재 PROD'
  assert.equal((await post('own--a', 'own--b')).status, 409)
  deployments.reservedApps.add('own')
  assert.equal((await list()).status, 404)
  assert.equal((await post('own--b')).status, 403)
  assert.equal(commands.length, 2)
})

test('admin operation reports the phase and only allowlisted failure codes', async t => {
  const deploymentId = `own.${randomUUID()}`
  const row = { deploymentId, operation: 'rollback', status: 'verifying', errorCode: 'secret detail', workerStateJson: 'private' }
  const { call, cookie } = await setup(t, true, undefined, { get: async () => row })
  const read = async () => (await call(`/gw/api/apps/own/operations/${deploymentId}`, 'GET', { cookie })).json()
  assert.deepEqual(await read(), { deploymentId, operation: 'rollback', status: 'verifying' })
  row.status = 'failed'
  assert.equal((await read()).error, 'DEPLOYMENT_FAILED')
  row.errorCode = 'REVISION_PROBE_FAILED'
  assert.equal((await read()).error, row.errorCode)
  row.operation = 'deactivate'
  row.errorCode = 'DEACTIVATION_PENDING'
  assert.equal((await read()).error, row.errorCode)
})

test('automatic managed deletion is separately authorized for the admin UI and DELETE', async t => {
  const commands = []
  const deployments = { managedApps: new Set(), autoPrepare: true, acaVerified: true,
    transition: async command => { commands.push(command); return { status: 'queued' } } }
  const { call, cookie, store } = await setup(t, true, undefined, deployments)
  const path = '/gw/api/apps/own'
  const release = { generation: 'g', resourceId: 'resource', change: 'change', stageRevision: 'own--a' }
  const auth = { cookie, origin, 'if-match': await store.putApp({ ...app, staticUpstream: null, release }) }
  const revisions = async () => (await (await call(path, 'GET', auth)).json()).revisions
  const remove = async () => (await call(path, 'DELETE', auth, { confirm: 'own' })).status
  assert.equal((await revisions()).allowed, true)
  for (const policy of [{}, { autoDelete: true, autoPrepare: false }, { autoDelete: true, acaVerified: false },
    { autoDelete: true, reservedApps: new Set(['own']) }]) {
    Object.assign(deployments, { autoPrepare: true, acaVerified: true }, policy)
    assert.equal((await revisions()).deleteAllowed, false)
    assert.equal(await remove(), 409)
  }
  deployments.reservedApps.clear()
  assert.equal((await revisions()).deleteAllowed, true)
  assert.equal((await call(path, 'DELETE', auth, { confirm: 'other' })).status, 409)
  assert.equal((await call(path, 'DELETE', { ...auth, 'if-match': '"old"' }, { confirm: 'own' })).status, 412)
  assert.equal(await remove(), 202)
  assert.deepEqual(commands, [{ app: 'own', operation: 'delete', generation: 'g', appEtag: auth['if-match'], requesterOid: oid }])
  auth['if-match'] = await store.putApp({ ...app, staticUpstream: null, release: { ...release, generation: null } })
  assert.equal((await revisions()).deleteAllowed, false)
  assert.equal(await remove(), 409)
  auth['if-match'] = await store.putApp(app)
  assert.equal(await remove(), 204)
  assert.equal(commands.length, 1)
})

test('managed delete needs explicit admin confirmation and pins the reviewed generation', async t => {
  const commands = []
  const deployments = { managedApps: new Set(['own']), transition: async command => {
    commands.push(command)
    return { deploymentId: `own.${randomUUID()}`, status: 'queued' }
  } }
  const { call, cookie, store } = await setup(t, true, undefined, deployments)
  const auth = { cookie, origin, 'if-match': await store.putApp({ ...app, staticUpstream: null, release: {
    generation: 'g', resourceId: 'resource', stageRevision: 'own--a', change: 'change',
  } }) }
  const path = '/gw/api/apps/own'
  deployments.acaVerified = false
  assert.equal((await call(path, 'DELETE', auth, { confirm: 'own' })).status, 409)
  deployments.acaVerified = true
  assert.equal((await (await call(path, 'GET', auth)).json()).revisions.deleteAllowed, true)
  assert.equal((await call(path, 'DELETE', auth)).status, 409)
  assert.equal((await call(path, 'DELETE', { ...auth, 'if-match': '"old"' }, { confirm: 'own' })).status, 412)
  assert.equal(commands.length, 0)
  assert.equal((await call(path, 'DELETE', auth, { confirm: 'own' })).status, 202)
  assert.equal(commands[0].operation, 'delete')
  assert.equal(commands[0].generation, 'g')
  assert.equal((await store.getApp('own')).release.stageRevision, 'own--a')
})

test('managed delete preserves development sessions on rejection and blocks both instances on acceptance', async t => {
  let status, blocked = false
  const deployments = { managedApps: new Set(['own']), acaVerified: true, blocked: async () => blocked,
    transition: async () => {
      if (status) throw Object.assign(new Error(), { status, expose: true, code: status === 409 ? 'DEPLOYMENT_ACTIVE' : 'RECORD_MODIFIED' })
      blocked = true
      return { deploymentId: `own.${randomUUID()}`, status: 'queued' }
    } }
  const first = await setup(t, true, undefined, deployments)
  const other = await setup(t, true, first.store, deployments)
  const etag = await first.store.putApp({ ...app, enabled: true, staticUpstream: null, release: {
    generation: 'g', resourceId: 'resource', stageRevision: 'own--a', change: 'change',
  } })
  function pair({ cookie, devSessions }) {
    const challenge = createHash('sha256').update('verifier').digest('base64url')
    const code = devSessions.issueCode({ app: 'own', generation: 'g', sessionId: cookie.slice(3), challenge,
      user: { oid, roles: ['Gateway.Developer'] } })
    return devSessions.redeem(code, 'verifier').credential
  }
  const local = pair(first), remote = pair(other)
  const me = (instance, token) => instance.call('/auth/me', 'GET', { 'x-gateway-dev-session': token })
  const remove = () => first.call('/gw/api/apps/own', 'DELETE', { cookie: first.cookie, origin, 'if-match': etag }, { confirm: 'own' })
  assert.equal((await me(first, local)).status, 200)
  for (status of [409, 412]) {
    assert.equal((await remove()).status, status)
    assert.equal((await me(first, local)).status, 200)
  }
  blocked = true
  assert.equal((await me(other, remote)).status, 401)
  blocked = false
  assert.equal((await me(other, remote)).status, 200)
  status = undefined
  assert.equal((await remove()).status, 202)
  assert.equal(first.devSessions.get(local), undefined)
  assert.equal((await me(other, remote)).status, 401)
})

test('default disabled deployment service never issues uploads, even to administrators', async t => {
  const { call, cookie } = await setup(t)
  for (const auth of [{ authorization: 'Bearer admin' }, { cookie, origin }]) {
    assert.equal((await call(`${apps}/own/deployments`, 'POST', auth, {})).status, 404)
  }
})
for (const enabled of [false, true]) {
  test(`auth selection never falls back to cookies; cookie CRUD works with Bearer ${enabled ? 'on' : 'off'}`, async t => {
    const { call, cookie } = await setup(t, enabled)
    assert.equal((await call(apps)).status, enabled ? 200 : 401)
    for (const authorization of ['Bearer bad', 'Basic invalid', 'Bearer good']) {
      const mixed = await call(apps, 'GET', { authorization, cookie, accept: 'text/html' })
      assert.equal(mixed.status, 401)
      assert.equal(mixed.headers.get('www-authenticate'), 'Bearer')
    }
    for (const authorization of ['Bearer bad', 'Bearer good, Bearer good', '']) {
      assert.equal((await call(apps, 'GET', { authorization, accept: 'text/html' })).status, 401)
    }
    assert.equal((await call(apps, 'GET', { ...headers, 'x-gateway-dev-session': 'pair' })).status, 403)
    const create = await call(apps, 'POST', { cookie, origin }, { app: 'new-app' })
    assert.equal(create.status, 201)
    assert.deepEqual((await create.json()).members, ['user@example.org'])
    const path = `${apps}/new-app`
    assert.equal((await call(path, 'GET', { authorization: 'Bearer admin' })).status, enabled ? 200 : 401)
    const match = { cookie, origin, 'if-match': create.headers.get('etag') }
    assert.equal((await call(path, 'PATCH', { ...match, origin: 'https://other.invalid' }, { displayName: 'new' })).status, 403)
    const patched = await call(path, 'PATCH', match, { apis: ['managed'] })
    assert.equal(patched.status, 200)
    const put = await call(path, 'PUT', { ...match, 'if-match': patched.headers.get('etag') }, { description: 'updated' })
    assert.equal(put.status, 200)
    assert.equal((await call(path, 'DELETE', { ...match, 'if-match': put.headers.get('etag') })).status, 204)
  })
}

test('one delegated ReadWrite scope still requires a Web role and an allowed operation', async t => {
  const { call, cookie } = await setup(t)
  const list = await call(apps)
  assert.equal(list.status, 200)
  assert.deepEqual((await list.json()).map(row => row.app), ['own'])
  for (const name of ['other', 'legacy', 'live']) {
    assert.equal((await call(`${apps}/${name}`)).status, 404)
    assert.equal((await call(`${apps}/${name}/app.config.json`)).status, 404)
    assert.equal((await call(`${apps}/${name}`, 'PATCH', { ...headers, 'if-match': '"current"' }, { description: 'blocked' })).status, 404)
  }
  const config = `${apps}/own/app.config.json`
  const download = await call(config)
  assert.ok(download.headers.get('etag'))
  assert.equal(download.headers.get('etag'), (await call(`${apps}/own`)).headers.get('etag'))
  assert.deepEqual(await download.json(), await (await call(config, 'GET', { cookie })).json())
  for (const [path, method] of [['/gw/api/apis', 'GET'], ['/gw/dev', 'GET'], [`${apps}/own`, 'PUT'], [`${apps}/own`, 'DELETE'],
    [`${apps}/own/dev-sessions`, 'GET'], [`${apps}/own/dev-sessions`, 'DELETE'], ['/gw/api/dev/apis', 'GET']]) {
    assert.equal((await call(path, method)).status, 403, `${method} ${path}`)
  }
  assert.equal((await call(apps, 'GET', { authorization: 'Bearer visitor' })).status, 403)
  assert.equal((await call(apps, 'POST', { authorization: 'Bearer visitor' }, { app: 'new-app' })).status, 403)
  for (const token of ['reader', 'writer']) {
    const auth = { authorization: `Bearer ${token}` }
    assert.equal((await call(apps, 'GET', auth)).status, 403)
    assert.equal((await call(apps, 'POST', auth, { app: 'new-app' })).status, 403)
  }
})

test('Gateway admins can manage nonmember dev apps and attach restricted APIs through either channel', async t => {
  const { call, cookie } = await setup(t)
  const admin = { authorization: 'Bearer admin' }
  const web = { cookie, origin }
  const list = async auth => {
    const result = await call(apps, 'GET', auth)
    assert.equal(result.status, 200)
    return (await result.json()).map(row => row.app).sort()
  }
  assert.deepEqual(await list(admin), await list(web))
  assert.deepEqual(await list(admin), ['legacy', 'other', 'own'])
  for (const [name, auth] of [['other', admin], ['legacy', web]]) {
    const path = `${apps}/${name}`
    const etag = (await call(path, 'GET', auth)).headers.get('etag')
    const clear = await call(path, 'PATCH', { ...auth, 'if-match': etag }, { apis: [] })
    assert.equal(clear.status, 200)
    const attach = await call(path, 'PATCH', { ...auth, 'if-match': clear.headers.get('etag') }, { apis: ['managed'] })
    assert.equal(attach.status, 200)
    assert.deepEqual((await attach.json()).apis, ['managed'])
  }
  assert.equal((await call(`${apps}/live`, 'GET', admin)).status, 404)
  assert.equal((await call('/gw/api/apis', 'GET', admin)).status, 403)
})

test('POST forces OID membership, rejects forbidden fields and new managed or missing APIs', async t => {
  const { call, logs, store } = await setup(t)
  for (const [fields, status] of [[{ members: [teammate] }, 400], [{ enabled: false }, 400], [{ apis: ['managed'] }, 403], [{ apis: ['missing'] }, 400]]) {
    assert.equal((await call(apps, 'POST', headers, { app: 'new-app', ...fields })).status, status)
  }
  const create = await call(apps, 'POST', headers, { app: 'new-app', description: 'private draft' })
  assert.equal(create.status, 201)
  const row = await create.json()
  assert.equal(create.headers.get('etag'), row.etag)
  assert.deepEqual([row.stage, row.enabled, row.access, row.members], ['dev', true, 'members', []])
  assert.deepEqual(store.data.apps.find(item => item.app === 'new-app').members, [{ oid, upn: null }])
  assert.equal((await call(`${apps}/new-app`)).status, 200)
  assert.equal((await call(apps, 'POST', headers, { app: 'new-app' })).status, 409)
  assert.ok(logs.some(log => log.actor === oid && log.clientId === 'cli' && log.result === 201 && log.target === 'new-app'))
  assert.doesNotMatch(JSON.stringify(logs), /Bearer|private draft|user@example/i)
})

test('Bearer preferred username labels new membership but does not authorize by a legacy email', async t => {
  const { call, store } = await setup(t)
  const auth = { authorization: 'Bearer named' }
  assert.equal((await call(`${apps}/legacy`, 'GET', auth)).status, 404)
  const res = await call(apps, 'POST', auth, { app: 'named-app' })
  assert.equal(res.status, 201)
  assert.deepEqual((await res.json()).members, ['user@example.org'])
  assert.deepEqual(store.data.apps.find(item => item.app === 'named-app').members, [{ oid, upn: 'user@example.org' }])
})

test('conditional PATCH preserves stored fields, distinguishes clearing, rejects overposting and stale ETags', async t => {
  const { call, store } = await setup(t)
  const path = `${apps}/own`
  const etag = (await call(path)).headers.get('etag')
  const patch = (body, tag = etag) => call(path, 'PATCH', { ...headers, ...(tag && { 'if-match': tag }) }, body)
  assert.equal((await call(path, 'PATCH', { ...headers, 'if-match': etag, 'content-type': 'application/jsonp' }, { displayName: 'no' })).status, 415)
  for (const tag of ['', '*']) assert.equal((await patch({ displayName: 'Changed' }, tag)).status, 428)
  for (const body of [{}, { app: 'own' }, { stage: 'live' }, { allowDevAttach: true }, { members: [teammate] }, { description: null }]) {
    assert.equal((await patch(body)).status, 400)
  }
  const change = await patch({ displayName: 'Changed' })
  assert.equal(change.status, 200)
  const next = change.headers.get('etag')
  assert.notEqual(next, etag)
  const saved = store.data.apps.find(row => row.app === 'own')
  for (const key of Object.keys(app)) assert.deepEqual(saved[key], app[key], key)
  assert.equal((await patch({ displayName: 'stale' })).status, 412)
  const cleared = await patch({ staticUpstream: null, apis: [], description: '' }, next)
  assert.equal(cleared.status, 200)
  const row = await cleared.json()
  assert.deepEqual([row.staticUpstream, row.apis, row.description], [null, [], ''])
  assert.equal((await patch({ apis: ['managed'] }, row.etag)).status, 403)
})

for (const concurrent of [{ members: [] }, { stage: 'live' }]) {
  test(`conditional store write rejects concurrent ${Object.keys(concurrent)[0]} change`, async t => {
    const { call, store, cookie } = await setup(t)
    const path = `${apps}/own`
    const etag = (await call(path, 'GET', { cookie })).headers.get('etag')
    const update = store.updateApp
    store.updateApp = async (...args) => {
      await store.putApp({ ...app, ...concurrent })
      return update(...args)
    }
    assert.equal((await call(path, 'PATCH', { ...headers, 'if-match': etag }, { displayName: 'stale' })).status, 412)
    assert.deepEqual(store.data.apps.find(row => row.app === 'own'), { ...app, ...concurrent })
    assert.equal((await call(path)).status, 404)
  })
}

for (const revoked of [{ members: [] }, { stage: 'live' }]) {
  test(`Bearer sees authoritative ${Object.keys(revoked)[0]} before serving apps or authorizing writes`, async t => {
    const { call, store, cookie } = await setup(t)
    const path = `${apps}/own`
    assert.equal((await call(path, 'GET', { cookie })).status, 200)
    const etag = await store.putApp({ ...app, ...revoked })
    assert.deepEqual(await (await call(apps)).json(), [])
    for (const resource of [path, `${path}/app.config.json`]) assert.equal((await call(resource)).status, 404)
    assert.equal((await call(path, 'PATCH', { ...headers, 'if-match': etag }, { description: 'no' })).status, 404)
    assert.equal((await call(path, 'GET', { cookie })).status, 200)
  })
}

test('Bearer catalog checks detect reclassification and deletion despite a warm user-mode cache', async t => {
  const { call, store, cookie } = await setup(t)
  const api = { name: 'new-api', auth: 'user', scopes: ['scope'], upstream: 'https://example.org' }
  await store.putApi(api)
  const etag = (await call(`${apps}/own`, 'GET', { cookie })).headers.get('etag')
  const patch = () => call(`${apps}/own`, 'PATCH', { ...headers, 'if-match': etag }, { apis: ['new-api'] })
  const post = () => call(apps, 'POST', headers, { app: 'new-app', apis: ['new-api'] })
  await store.putApi({ ...api, auth: 'managed-identity' })
  assert.equal((await post()).status, 403)
  assert.equal((await patch()).status, 403)
  store.data.apis = []
  assert.equal((await post()).status, 400)
  assert.equal((await patch()).status, 400)
  assert.ok(!store.data.apps.some(row => row.app === 'new-app'))
  assert.deepEqual(store.data.apps.find(row => row.app === 'own'), app)
})

test('Bearer developer can attach catalog-approved managed identity APIs only to member dev apps', async t => {
  const { call, store } = await setup(t)
  const openai = { name: 'openai', auth: 'managed-identity', upstream: 'https://ai.example.org/openai/v1',
    scopes: ['https://ai.azure.com/.default'], operations: ['POST /responses'], allowDevAttach: true }
  await store.putApi(openai)
  const auth = { authorization: 'Bearer named' }
  const body = { apis: ['openai'] }
  const created = await call(apps, 'POST', auth, { app: 'with-openai', ...body })
  assert.equal(created.status, 201)
  assert.deepEqual((await created.json()).apis, ['openai'])

  for (const name of ['other', 'live']) {
    assert.equal((await call(`${apps}/${name}`, 'PATCH', { ...auth, 'if-match': '"any"' }, body)).status, 404)
  }
  const path = `${apps}/own`
  const tag = (await call(path, 'GET', auth)).headers.get('etag')
  const updated = await call(path, 'PATCH', { ...auth, 'if-match': tag }, body)
  assert.equal(updated.status, 200)
  assert.deepEqual((await updated.json()).apis, ['openai'])

  await store.putApi({ ...openai, allowDevAttach: false })
  assert.equal((await call(apps, 'POST', auth, { app: 'denied', ...body })).status, 403)
})

test('Bearer developer edits app appearance and verified members and revokes removed sessions', async t => {
  const { call, devSessions } = await setup(t)
  const auth = { authorization: 'Bearer named' }
  const created = await call(apps, 'POST', auth, { app: 'team-app', icon: 'spark', members: [teammate.upn] })
  assert.equal(created.status, 201)
  assert.deepEqual((await created.json()).members, [teammate.upn, 'user@example.org'])
  const path = `${apps}/team-app`
  const match = { ...auth, 'if-match': created.headers.get('etag') }
  const send = body => call(path, 'PATCH', match, body)
  for (const [members, code] of [[[teammate.upn], 'MEMBER_REQUIRED'], [['unknown@example.org'], 'INVALID_APP']]) {
    const denied = await send({ members })
    assert.equal(denied.status, 400)
    assert.equal((await denied.json()).code, code)
  }
  const verifier = 'test-verifier'
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const code = devSessions.issueCode({ sessionId: 'session', app: 'team-app', user: teammate, challenge })
  const { credential } = devSessions.redeem(code, verifier)
  const updated = await send({ members: ['user@example.org'], iconColor: 'blue' })
  assert.equal(updated.status, 200)
  const row = await updated.json()
  assert.deepEqual([row.members, row.icon, row.iconColor], [['user@example.org'], 'spark', 'blue'])
  assert.equal(devSessions.get(credential), undefined)
})

test('Bearer never falls back to cached authorization when the relevant store fails', async t => {
  const { call, store, cookie, registry } = await setup(t)
  const path = `${apps}/own`
  const etag = (await call(path, 'GET', { cookie })).headers.get('etag')
  const outage = async () => { throw new Error('offline') }
  store.listApis = outage
  assert.equal((await call(path)).status, 200)
  assert.equal((await call(apps, 'POST', headers, { app: 'new-app', apis: ['new-api'] })).status, 503)
  assert.equal((await call(path, 'PATCH', { ...headers, 'if-match': etag }, { apis: ['new-api'] })).status, 503)
  store.listApps = store.getApp = outage
  registry.invalidate()
  await registry.listApps()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(registry.lastError(), 'REGISTRY_UNAVAILABLE')
  assert.equal((await call(`${apps}/bad%2Fname`)).status, 404)
  for (const resource of [apps, path, `${path}/app.config.json`]) assert.equal((await call(resource)).status, 503)
  assert.equal((await call(path, 'PATCH', { ...headers, 'if-match': etag }, { description: 'no' })).status, 503)
  assert.equal((await call(path, 'GET', { cookie })).status, 200)
  assert.deepEqual(store.data.apps.find(row => row.app === 'own'), app)
})

for (const backend of ['file', 'table']) {
  test(`display-only PATCH round-trips the complete authorized record through the ${backend} store`, async t => {
    let store
    if (backend === 'file') {
      const path = `.registry-${randomUUID()}.json`
      t.after(() => rm(path, { force: true }))
      store = createFileStore(path)
    } else {
      const createClient = () => {
        let row
        return {
          async *listEntities() { if (row) yield row },
          async getEntity(partition, key) {
            if (row?.rowKey === key && row.partitionKey === partition) return row
            throw Object.assign(new Error('missing'), { statusCode: 404 })
          },
          async createEntity(entity) { return row = { ...entity, etag: 'W/"one"' } },
          async updateEntity(entity, mode, { etag }) {
            assert.equal(mode, 'Replace')
            assert.equal(etag, row.etag)
            return row = { ...entity, etag: 'W/"two"' }
          },
        }
      }
      store = createTableStore({ createClient })
    }
    const storedApp = { ...app, members: [{ oid, upn: 'dev@example.org' }, '55555555-5555-5555-5555-555555555555'] }
    await store.createApp(storedApp)
    const { call } = await setup(t, true, store)
    const path = `${apps}/own`
    const etag = (await call(path)).headers.get('etag')
    const res = await call(path, 'PATCH', { ...headers, 'if-match': etag }, { displayName: 'Renamed' })
    assert.equal(res.status, 200)
    assert.deepEqual((await res.json()).members, ['dev@example.org'])
    const [saved] = await store.listApps()
    assert.equal(saved.displayName, 'Renamed')
    assert.equal(saved.etag, res.headers.get('etag'))
    for (const key of Object.keys(storedApp)) assert.deepEqual(saved[key], storedApp[key], key)
  })
}
