import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { loadConfig } from './config.mjs'
import { createRegistry } from './registry/registry.mjs'
import { createGatewayServer } from './server.mjs'
import { cookieName, createSessionStore } from './sessions.mjs'
import { createMemoryStore } from './test-store.mjs'

const origin = 'http://localhost:8080'
const ann = { username: 'ann@example.org', oid: '11111111-1111-1111-1111-111111111111' }
const bob = { upn: 'bob@example.org', oid: '22222222-2222-2222-2222-222222222222' }
const path = '/gw/api/member-directory'

async function setup(t, { knownMembers = [], lookupMember, data = { apps: [], apis: [] } } = {}) {
  const config = loadConfig({ GATEWAY_PUBLIC_ORIGIN: origin, ENTRA_TENANT_ID: 'tenant', ENTRA_CLIENT_ID: 'client',
    ENTRA_CLIENT_AUTH_MODE: 'secret', ENTRA_CLIENT_SECRET: 'test-secret', REGISTRY_STORE: 'file', REGISTRY_FILE: 'test.json' })
  config.memberGraphEnabled = Boolean(lookupMember)
  const store = createMemoryStore(data)
  const registry = createRegistry({ store, knownMembers })
  const sessions = createSessionStore({})
  const logs = []
  const server = createGatewayServer({ config, registry, sessions, lookupMember, auth: { logoutUrl: () => 'https://login.microsoftonline.com/tenant/logout' }, log: line => logs.push(line) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const cookie = role => `${cookieName(false)}=${sessions.create({ user: { ...ann, roles: role ? [role] : [] } }).id}`
  const admin = cookie('Gateway.Admin')
  const dev = cookie('Gateway.Developer')
  const user = cookie('Gateway.User')
  const base = `http://127.0.0.1:${server.address().port}`
  const call = (url = path, { method = 'GET', body, tag, headers = {}, identity = admin } = {}) => fetch(base + url, {
    method, headers: { cookie: identity, accept: 'application/json', origin, ...(tag && { 'if-match': tag }),
      ...(body && { 'content-type': 'application/json' }), ...headers }, body: body && JSON.stringify(body), redirect: 'manual',
  })
  const directory = async () => (await call()).json()
  return { call, directory, registry, store, logs, dev, user }
}

test('administrator directory CRUD immediately resolves new app members and persists an empty override', async t => {
  const { call, directory, registry, store, logs } = await setup(t, { knownMembers: [bob] })
  const initial = await directory()
  assert.deepEqual(initial.members, [bob])
  assert.equal(initial.etag, '"empty"')
  const added = await call(path, { method: 'POST', tag: initial.etag, body: { oid: ann.oid, upn: ann.username } })
  assert.equal(added.status, 201)
  const next = await added.json()
  const app = await call('/gw/api/apps/sample', { method: 'PUT', body: { members: [bob.upn], access: 'members' } })
  assert.equal(app.status, 200)
  assert.deepEqual((await registry.authoritative.getApp('sample')).members, [bob])
  const renamed = await call(`${path}/${ann.oid}`, { method: 'PUT', tag: next.etag, body: { upn: 'renamed@example.org' } })
  assert.equal(renamed.status, 200)
  let current = await renamed.json()
  for (const member of current.members) {
    const removed = await call(`${path}/${member.oid}`, { method: 'DELETE', tag: current.etag })
    assert.equal(removed.status, 200)
    current = await removed.json()
  }
  assert.deepEqual((await createRegistry({ store, knownMembers: [bob] }).getMemberDirectory()).members, [])
  assert.ok(logs.some(line => line.includes('create-member-directory')))
  assert.ok(!logs.some(line => line.includes('renamed@example.org')))
})

test('directory options are UPN-only and management is restricted to administrator cookies', async t => {
  const { call, dev, user } = await setup(t, { knownMembers: [bob] })
  assert.deepEqual(await (await call(`${path}/options`, { identity: dev })).json(), { members: [{ upn: bob.upn }] })
  for (const identity of [dev, user]) assert.equal((await call(path, { identity })).status, 403)
  assert.equal((await call(`${path}/options`, { identity: user })).status, 403)
  assert.equal((await call(path, { identity: '' })).status, 401)
  assert.equal((await call(path, { headers: { 'x-gateway-dev-session': 'bad' } })).status, 403)
  assert.equal((await call(path, { headers: { authorization: 'Bearer bad' } })).status, 401)
  assert.equal((await call(path, { method: 'POST', tag: '"empty"', body: bob, headers: { origin: 'https://other.example' } })).status, 403)
})

test('directory rejects stale writes, duplicate identities, invalid inputs and OID replacement', async t => {
  const { call, directory } = await setup(t)
  const write = options => call(path, { method: 'POST', body: bob, ...options })
  assert.equal((await write({})).status, 428)
  assert.equal((await write({ tag: '*' })).status, 428)
  assert.equal((await write({ tag: '"stale"' })).status, 412)
  const results = await Promise.all([write({ tag: '"empty"' }), write({ tag: '"empty"' })])
  assert.deepEqual(results.map(r => r.status).sort(), [201, 412])
  const { etag } = await directory()
  for (const body of [{ ...bob, upn: 'other@example.org' }, { oid: ann.oid, upn: bob.upn.toUpperCase() }]) {
    assert.equal((await write({ tag: etag, body })).status, 409)
  }
  for (const body of [{ upn: 'bad', oid: bob.oid }, { upn: bob.upn, oid: 'bad' }, { ...bob, extra: true }]) {
    assert.equal((await write({ tag: etag, body })).status, 400)
  }
  assert.equal((await call(`${path}/${bob.oid}`, { method: 'PUT', tag: etag, body: { upn: bob.upn, oid: ann.oid } })).status, 400)
})

test('OID-less registration uses optional Graph and distinguishes missing setup and lookup errors', async t => {
  const manual = await setup(t)
  const missing = await manual.call(path, { method: 'POST', tag: '"empty"', body: { upn: bob.upn } })
  assert.equal(missing.status, 400)
  assert.equal((await missing.json()).code, 'MEMBER_OID_REQUIRED')
  const automatic = await setup(t, { lookupMember: async () => bob })
  assert.equal((await automatic.call(path, { method: 'POST', tag: '"empty"', body: { upn: bob.upn } })).status, 201)
  const forbidden = await setup(t, { lookupMember: async () => { throw Object.assign(new Error('secret'), { code: 'MEMBER_LOOKUP_FORBIDDEN', status: 403, expose: true }) } })
  const res = await forbidden.call(path, { method: 'POST', tag: '"empty"', body: { upn: bob.upn } })
  assert.equal(res.status, 403)
  assert.deepEqual(await res.json(), { code: 'MEMBER_LOOKUP_FORBIDDEN' })
})

test('directory outages block only new mappings and do not change existing app identities', async t => {
  const data = { apps: [{ app: 'sample', stage: 'dev', access: 'members', members: [{ oid: ann.oid, upn: ann.username }, bob] }], apis: [] }
  const { call, store, dev, registry } = await setup(t, { data })
  store.getMemberDirectory = async () => { throw new Error('offline') }
  assert.equal((await call()).status, 503)
  const appPath = '/gw/api/dev/apps/sample'
  const tag = (await (await call(appPath, { identity: dev })).json()).etag
  const kept = await call(appPath, { identity: dev, method: 'PATCH', tag, body: { displayName: 'Still works' } })
  assert.equal(kept.status, 200)
  const newTag = (await kept.json()).etag
  const rejected = await call(appPath, { identity: dev, method: 'PATCH', tag: newTag, body: { members: [ann.username, bob.upn, 'new@example.org'] } })
  assert.equal(rejected.status, 503)
  assert.deepEqual((await registry.authoritative.getApp('sample')).members, data.apps[0].members)
})

test('selecting a renamed directory member consolidates the same OID without replacing recycled UPN identity', async t => {
  const renamed = { ...bob, upn: 'new-bob@example.org' }
  const { registry } = await setup(t, { knownMembers: [renamed] })
  assert.deepEqual(await registry.reconcileMembers([bob.upn, renamed.upn], [bob], ann), [renamed])
  const recycled = { oid: ann.oid, upn: bob.upn }
  const other = await setup(t, { knownMembers: [recycled] })
  assert.deepEqual(await other.registry.reconcileMembers([bob.upn], [bob], ann), [bob])
})
