import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canAccess, canDevelop, canManageDevApp, createRegistry, isAdmin, isDeveloper, isMember, projectDevelopment } from './registry.mjs'
import { validateApp } from './validate.mjs'

test('managed live membership is independent from development and session revocation', () => {
  const dev = { username: 'dev@example.io', roles: ['Gateway.Developer'] }
  const prod = { username: 'prod@example.io', roles: ['Gateway.Developer'] }
  const app = { app: 'orders', stage: 'live', access: 'members', enabled: true, members: [prod.username] }
  assert.equal(projectDevelopment(app), undefined)
  app.release = { development: { members: [dev.username] } }
  assert.equal(canDevelop(app, dev), true)
  assert.equal(canDevelop(app, prod), false)
  assert.equal(canAccess(app, dev), false)
  assert.equal(canAccess(app, prod), true)
})

function fakeStore(apps = [], apis = []) {
  const store = {
    apps,
    apis,
    etags: {},
    received: [],
    calls: 0,
    fail: false,
    async listApps() {
      store.calls += 1
      if (store.fail) throw new Error('secret connection string')
      return store.apps.map(a => ({ ...a, etag: store.etags[a.app] ?? a.etag }))
    },
    async listApis() { return store.apis.map(a => ({ ...a, etag: store.etags[a.name] ?? a.etag })) },
    async putApp(obj) { store.apps = [...store.apps.filter(a => a.app !== obj.app), obj]; return 'e-put' },
    async updateApp(obj) {
      if (store.conflict) throw Object.assign(new Error('modified'), { code: 'RECORD_MODIFIED' })
      store.apps = [...store.apps.filter(a => a.app !== obj.app), obj]
      store.etags[obj.app] = 'e-new'
      return 'e-new'
    },
    async createApp(obj) {
      store.received.push({ op: 'createApp', obj })
      if (store.apps.some(a => a.app === obj.app)) throw Object.assign(new Error('exists'), { code: 'APP_EXISTS' })
      store.apps = [...store.apps, obj]
      store.etags[obj.app] = 'e-created'
      return 'e-created'
    },
    async deleteApp(name, etag) {
      store.received.push({ op: 'deleteApp', name, etag })
      store.apps = store.apps.filter(a => a.app !== name)
    },
    async updateApi(obj, etag) {
      store.received.push({ op: 'updateApi', obj, etag })
      store.apis = [...store.apis.filter(a => a.name !== obj.name), obj]
      store.etags[obj.name] = 'e-api'
      return 'e-api'
    },
    async putApi(obj) { store.apis = [...store.apis.filter(a => a.name !== obj.name), obj] },
    async deleteApi(name) { store.apis = store.apis.filter(a => a.name !== name) },
  }
  return store
}

function setup(apps, apis) {
  const store = fakeStore(apps, apis)
  const clock = { time: 1_000_000 }
  const logs = []
  const registry = createRegistry({ store, now: () => clock.time, log: message => logs.push(message) })
  return { store, clock, logs, registry }
}

const appOf = (displayName, extra = {}) => ({ app: 'todos', displayName, ...extra })

const settle = () => new Promise(resolve => setImmediate(resolve))

test('caches within ttl and refreshes in the background after', async () => {
  const { store, clock, registry } = setup([appOf('one')])
  assert.equal((await registry.getApp('todos')).displayName, 'one')
  store.apps = [appOf('two')]
  clock.time += 29_999
  assert.equal((await registry.getApp('todos')).displayName, 'one')
  clock.time += 1
  assert.equal((await registry.getApp('todos')).displayName, 'one')
  await settle()
  assert.equal((await registry.getApp('todos')).displayName, 'two')
  assert.equal(store.calls, 2)
})

test('a hung store does not block a warm cache and refreshes once', async () => {
  const { store, clock, registry } = setup([appOf('one')])
  await registry.getApp('todos')
  store.listApps = () => { store.calls += 1; return new Promise(() => {}) }
  clock.time += 30_000
  const results = await Promise.all([registry.getApp('todos'), registry.getApp('todos'), registry.listApps()])
  assert.equal(results[0].displayName, 'one')
  assert.equal(store.calls, 2)
})

test('a cold cache with a hung store fails as unavailable after the load timeout', async () => {
  const store = fakeStore([appOf('one')])
  store.listApps = () => new Promise(() => {})
  const registry = createRegistry({ store, loadTimeoutMs: 20 })
  await assert.rejects(registry.getApp('todos'), { code: 'REGISTRY_UNAVAILABLE' })
})

test('shares one in-flight load between concurrent requests', async () => {
  const { store, registry } = setup([appOf('one')])
  await Promise.all([registry.getApp('todos'), registry.getApp('todos'), registry.listApps()])
  assert.equal(store.calls, 1)
})

test('put invalidates immediately', async () => {
  const { registry } = setup([appOf('one')])
  await registry.getApp('todos')
  await registry.putApp(appOf('two'), 'admin@example.com')
  const app = await registry.getApp('todos')
  assert.equal(app.displayName, 'two')
  assert.equal(app.updatedBy, 'admin@example.com')
  await registry.deleteApp('todos', 'admin@example.com')
  assert.equal(await registry.getApp('todos'), undefined)
})

test('serves stale cache when store fails', async () => {
  const { store, clock, logs, registry } = setup([appOf('one')])
  await registry.getApp('todos')
  store.fail = true
  clock.time += 30_000
  assert.equal((await registry.getApp('todos')).displayName, 'one')
  await settle()
  assert.equal(registry.lastError(), 'REGISTRY_UNAVAILABLE')
  assert.ok(logs.length > 0)
  assert.ok(logs.every(message => !message.includes('secret')))
  store.fail = false
  clock.time += 30_000
  await registry.getApp('todos')
  await settle()
  assert.equal(registry.lastError(), undefined)
})

test('a written change survives a failing store reload', async () => {
  const { store, clock, registry } = setup([appOf('one')])
  await registry.getApp('todos')
  store.fail = true
  await registry.putApp(appOf('two'), 'admin@example.com')
  assert.equal((await registry.getApp('todos')).displayName, 'two')
  clock.time += 30_000
  assert.equal((await registry.getApp('todos')).displayName, 'two')
  await registry.deleteApp('todos', 'admin@example.com')
  assert.equal(await registry.getApp('todos'), undefined)
  clock.time += 30_000
  assert.equal(await registry.getApp('todos'), undefined)
})

test('backs off for a full ttl after a failed reload', async () => {
  const { store, clock, registry } = setup([appOf('one')])
  await registry.getApp('todos')
  store.fail = true
  clock.time += 30_000
  await registry.getApp('todos')
  await settle()
  assert.equal(store.calls, 2)
  clock.time += 29_999
  await registry.getApp('todos')
  await settle()
  assert.equal(store.calls, 2)
  clock.time += 1
  await registry.getApp('todos')
  await settle()
  assert.equal(store.calls, 3)
})

test('throws when the first load fails', async () => {
  const { store, registry } = setup([appOf('one')])
  store.fail = true
  await assert.rejects(registry.getApp('todos'), { code: 'REGISTRY_UNAVAILABLE' })
})

test('drops invalid stored records with a log line', async () => {
  const { logs, registry } = setup([appOf('one'), { app: 'broken', displayName: 'x', access: 'nope' }])
  assert.equal((await registry.listApps()).length, 1)
  assert.equal(await registry.getApp('broken'), undefined)
  assert.ok(logs.some(message => message.includes('broken')))
})

test('access rules', () => {
  const app = overrides => ({ app: 'todos', enabled: true, access: 'all', members: ['oid-1', 'Dev@Example.com'], ...overrides })
  const stranger = { oid: 'oid-9', username: 'x@example.com', roles: [] }
  const member = { oid: 'oid-1', username: 'm@example.com', roles: [] }
  const byName = { oid: 'oid-8', username: 'dev@example.COM', roles: [] }
  const admin = { oid: 'oid-7', username: 'a@example.com', roles: ['Gateway.Admin'] }

  assert.equal(isAdmin(admin), true)
  assert.equal(isAdmin(member), false)
  assert.equal(isMember(app(), byName), true)
  assert.equal(canAccess(app({ enabled: false }), admin), false)
  assert.equal(canAccess(app(), stranger), true)
  assert.equal(canAccess(app({ access: 'members' }), stranger), false)
  assert.equal(canAccess(app({ access: 'members' }), member), true)
  assert.equal(canAccess(app({ access: 'members' }), byName), true)
  assert.equal(canAccess(app({ access: 'members' }), admin), true)
  assert.equal(canDevelop(app(), stranger), false)
  assert.equal(canDevelop(app(), member), true)
  assert.equal(canDevelop(app(), admin), true)
})

test('developer rules', () => {
  const dev = { oid: 'o2', username: 'd@example.com', roles: ['Gateway.Developer'] }
  const other = { oid: 'o3', username: 'x@example.com', roles: ['Gateway.Developer'] }
  const admin = { oid: 'o1', username: 'a@example.com', roles: ['Gateway.Admin'] }
  const app = validateApp({ app: 'abc', stage: 'dev', access: 'all', members: ['D@example.com'] }, { now: () => new Date() })

  assert.equal(isDeveloper(dev), true)
  assert.equal(isDeveloper(admin), true)
  assert.equal(isDeveloper({ roles: [] }), false)
  assert.equal(canManageDevApp(app, dev), true)
  assert.equal(canManageDevApp(app, other), false)
  assert.equal(canManageDevApp(app, admin), true)
  assert.equal(canManageDevApp({ ...app, stage: 'live' }, dev), false)
  assert.equal(canManageDevApp(app, { ...dev, roles: [] }), false)
  assert.equal(canAccess(app, other), false)
  assert.equal(canAccess(app, dev), true)
})

test('registry update keeps cache etag', async () => {
  const { store, registry } = setup([appOf('one', { etag: 'e1' })])
  assert.equal((await registry.getApp('todos')).etag, 'e1')
  const updated = await registry.updateApp(appOf('two'), 'admin@example.com', 'e1')
  assert.equal(updated.etag, 'e-new')
  assert.equal((await registry.getApp('todos')).etag, 'e-new')
  assert.ok(!('etag' in store.apps[0]))
  store.conflict = true
  await assert.rejects(registry.updateApp(appOf('three'), 'admin@example.com', 'e-new'), { code: 'RECORD_MODIFIED' })
  const cached = await registry.getApp('todos')
  assert.equal(cached.displayName, 'two')
  assert.equal(cached.etag, 'e-new')
})

test('stale cache is reloaded after a rejected conditional write', async () => {
  const { store, registry } = setup([appOf('one', { etag: 'e1' })])
  assert.equal((await registry.getApp('todos')).etag, 'e1')
  store.etags.todos = 'e9'
  store.conflict = true
  await assert.rejects(registry.updateApp(appOf('two'), 'admin@example.com', 'e1'), { code: 'RECORD_MODIFIED' })
  assert.equal((await registry.getApp('todos')).etag, 'e9')
})

test('createApp stores a record without etag and caches the returned etag', async () => {
  const { store, registry } = setup()
  const record = await registry.createApp(appOf('one', { etag: 'client' }), 'dev@example.com')
  assert.equal(record.etag, 'e-created')
  assert.ok(!('etag' in store.received[0].obj))
  assert.equal((await registry.getApp('todos')).etag, 'e-created')
})

test('createApp rethrows APP_EXISTS and reloads the existing record', async () => {
  const { store, registry } = setup([appOf('one', { etag: 'e1' })])
  await registry.getApp('todos')
  await assert.rejects(registry.createApp(appOf('two'), 'dev@example.com'), { code: 'APP_EXISTS' })
  assert.equal(store.apps.length, 1)
  assert.equal((await registry.getApp('todos')).displayName, 'one')
})

test('deleteApp passes the etag to the store and drops the cache entry', async () => {
  const { store, registry } = setup([appOf('one', { etag: 'e1' })])
  await registry.getApp('todos')
  await registry.deleteApp('todos', 'e1')
  assert.deepEqual(store.received[0], { op: 'deleteApp', name: 'todos', etag: 'e1' })
  assert.equal(await registry.getApp('todos'), undefined)
})

test('updateApi passes the caller etag to the store and caches the new one', async () => {
  const { store, registry } = setup()
  const record = await registry.updateApi({ name: 'todo', upstream: 'https://x.example.com', scopes: ['api://x/.default'] }, 'e1')
  assert.equal(store.received[0].etag, 'e1')
  assert.ok(!('etag' in store.received[0].obj))
  assert.equal(record.etag, 'e-api')
  assert.equal((await registry.getApi('todo')).etag, 'e-api')
})

test('api auth and operations survive a store round trip', async () => {
  const { store, clock, registry } = setup()
  await registry.updateApi({ name: 'openai', upstream: 'https://ai.example.com/openai/v1', scopes: ['https://ai.azure.com/.default'], auth: 'managed-identity', operations: ['POST /responses'] }, 'e1')
  assert.equal(store.received[0].obj.auth, 'managed-identity')
  assert.deepEqual(store.received[0].obj.operations, ['POST /responses'])
  clock.time += 60_000
  registry.invalidate()
  await registry.listApis()
  await settle()
  const reloaded = await registry.getApi('openai')
  assert.equal(reloaded.auth, 'managed-identity')
  assert.deepEqual(reloaded.operations, ['POST /responses'])
})

test('conflict waits out a load that started before the write and reloads fresh data', async () => {
  const { store, registry } = setup([appOf('one', { etag: 'e1' })])
  await registry.getApp('todos')
  const originalList = store.listApps
  let release
  const gate = new Promise(resolve => { release = resolve })
  store.listApps = async () => {
    const stale = await originalList()
    await gate
    return stale
  }
  registry.invalidate()
  registry.getApp('todos')
  store.etags.todos = 'e9'
  store.conflict = true
  const write = assert.rejects(registry.updateApp(appOf('two'), 'admin@example.com', 'e1'), { code: 'RECORD_MODIFIED' })
  release()
  await write
  assert.equal((await registry.getApp('todos')).etag, 'e9')
})
