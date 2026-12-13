import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTableStore } from './table-store.mjs'

function fakeClients() {
  const tables = { apps: new Map(), apis: new Map() }
  const upserts = []
  const createClient = table => ({
    async *listEntities() { yield* tables[table].values() },
    async upsertEntity(entity, mode) {
      upserts.push({ table, entity, mode })
      tables[table].set(entity.rowKey, entity)
    },
    async deleteEntity(partitionKey, rowKey) {
      if (!tables[table].delete(rowKey)) throw Object.assign(new Error('missing'), { statusCode: 404 })
    },
  })
  return { tables, upserts, createClient }
}

test('stores records as JSON entities', async () => {
  const { tables, upserts, createClient } = fakeClients()
  const store = createTableStore({ endpoint: 'https://x', credential: {}, createClient })
  await store.putApp({ app: 'todos', displayName: 'a' })
  await store.putApi({ name: 'todo', upstream: 'https://x.example.com' })
  assert.deepEqual(upserts[0], {
    table: 'apps',
    entity: { partitionKey: 'v1', rowKey: 'todos', data: JSON.stringify({ app: 'todos', displayName: 'a' }) },
    mode: 'Replace',
  })
  assert.ok(tables.apis.has('todo'))
  assert.deepEqual(await store.listApps(), [{ app: 'todos', displayName: 'a', etag: undefined }])
  assert.equal((await store.listApis())[0].name, 'todo')
})

test('skips corrupt entities and logs only the row key', async () => {
  const { tables, createClient } = fakeClients()
  const logs = []
  const store = createTableStore({ endpoint: 'https://x', credential: {}, createClient, log: message => logs.push(message) })
  await store.putApp({ app: 'todos' })
  tables.apps.set('bad', { partitionKey: 'v1', rowKey: 'bad', data: '{not json secret' })
  assert.deepEqual(await store.listApps(), [{ app: 'todos', etag: undefined }])
  assert.equal(logs.length, 1)
  assert.ok(logs[0].includes('bad'))
  assert.ok(!logs[0].includes('secret'))
})

test('delete removes entities and ignores 404', async () => {
  const { tables, createClient } = fakeClients()
  const store = createTableStore({ endpoint: 'https://x', credential: {}, createClient })
  await store.putApp({ app: 'todos' })
  await store.deleteApp('todos')
  assert.equal(tables.apps.size, 0)
  await store.deleteApp('todos')
  await store.deleteApi('missing')
})

test('delete rethrows other errors', async () => {
  const createClient = () => ({ async deleteEntity() { throw Object.assign(new Error('boom'), { statusCode: 500 }) } })
  const store = createTableStore({ endpoint: 'https://x', credential: {}, createClient })
  await assert.rejects(store.deleteApp('todos'), { statusCode: 500 })
})

const rejecting = statusCode => Object.assign(new Error('x'), { statusCode })

test('member directory is separate from apps and conditionally persisted in the existing table', async () => {
  let entity
  const client = {
    async *listEntities() {
      yield { partitionKey: 'v1', data: JSON.stringify({ app: 'todos' }) }
      if (entity) yield entity
    },
    async getEntity(partition, row) {
      assert.equal(partition, 'member-directory-v1')
      assert.equal(row, 'directory')
      if (!entity) throw Object.assign(rejecting(404), { code: 'ResourceNotFound' })
      return entity
    },
    async createEntity(input) {
      if (entity) throw rejecting(409)
      entity = { ...input, etag: 'e1' }
      return entity
    },
    async updateEntity(input, mode, { etag }) {
      assert.equal(mode, 'Replace')
      if (etag !== entity.etag) throw rejecting(412)
      entity = { ...input, etag: 'e2' }
      return entity
    },
  }
  const store = createTableStore({ createClient: () => client })
  assert.equal(await store.getMemberDirectory(), undefined)
  const members = [{ oid: '11111111-1111-1111-1111-111111111111', upn: 'ann@example.org' }]
  assert.equal(await store.saveMemberDirectory({ members }, '"empty"'), 'e1')
  assert.deepEqual(await store.getMemberDirectory(), { members, etag: 'e1' })
  assert.deepEqual(await store.listApps(), [{ app: 'todos', etag: undefined }])
  await assert.rejects(store.saveMemberDirectory({ members: [] }, '"empty"'), { code: 'RECORD_MODIFIED' })
  assert.equal(await store.saveMemberDirectory({ members: [] }, 'e1'), 'e2')
  await assert.rejects(store.saveMemberDirectory({ members }, 'e1'), { code: 'RECORD_MODIFIED' })
})

test('app point read distinguishes absent entities from a missing table or unavailable storage', async () => {
  let code = 'ResourceNotFound'
  let statusCode = 404
  const store = createTableStore({ createClient: () => ({ getEntity: async () => { throw Object.assign(new Error(code), { code, statusCode }) } }) })
  assert.equal(await store.getApp('alpha'), undefined)
  code = 'TableNotFound'
  await assert.rejects(store.getApp('alpha'), { code })
  statusCode = 503
  code = 'ServerBusy'
  await assert.rejects(store.getApp('alpha'), { code })
})

test('table createApp conflict', async () => {
  const createClient = () => ({
    createEntity: async entity => {
      if (entity.rowKey === 'dup') throw rejecting(409)
      return { etag: 'e1' }
    },
  })
  const store = createTableStore({ endpoint: 'https://x', credential: {}, createClient })
  assert.equal(await store.createApp({ app: 'todos' }), 'e1')
  await assert.rejects(store.createApp({ app: 'dup' }), { code: 'APP_EXISTS' })
  await assert.rejects(store.createApi({ name: 'dup' }), { code: 'API_EXISTS' })
})

test('table updateApp conditional', async () => {
  const calls = []
  let status
  const createClient = () => ({
    updateEntity: async (entity, mode, options) => {
      calls.push({ entity, mode, options })
      if (status) throw rejecting(status)
      return { etag: 'e2' }
    },
  })
  const store = createTableStore({ endpoint: 'https://x', credential: {}, createClient })
  assert.equal(await store.updateApp({ app: 'todos', etag: 'e1' }, 'e1'), 'e2')
  assert.deepEqual(calls[0], {
    entity: { partitionKey: 'v1', rowKey: 'todos', data: JSON.stringify({ app: 'todos' }) },
    mode: 'Replace',
    options: { etag: 'e1' },
  })
  for (status of [412, 404]) await assert.rejects(store.updateApp({ app: 'todos' }, 'e1'), { code: 'RECORD_MODIFIED' })
})

test('table deleteApp conditional', async () => {
  const calls = []
  let status
  const createClient = () => ({
    deleteEntity: async (...args) => {
      calls.push(args)
      if (status) throw rejecting(status)
    },
  })

  test('a normal app edit invalidates the worker-only deployment marker without exposing it', async () => {
    let entity = { partitionKey: 'v1', rowKey: 'todos', data: '{"app":"todos","staticUpstream":"https://candidate"}',
      candidateDeploymentId: 'private-marker', etag: 'e1' }
    const client = {
      getEntity: async () => entity,
      updateEntity: async (input, mode, { etag }) => {
        assert.equal(mode, 'Replace')
        assert.equal(etag, entity.etag)
        return (entity = { ...input, etag: 'e2' })
      },
    }
    const store = createTableStore({ createClient: () => client })
    const app = await store.getApp('todos')
    assert.equal(app.candidateDeploymentId, undefined)
    await store.updateApp({ ...app, displayName: 'new' }, app.etag)
    assert.equal(entity.candidateDeploymentId, undefined)
    assert.equal(JSON.parse(entity.data).staticUpstream, app.staticUpstream)
  })
  const store = createTableStore({ endpoint: 'https://x', credential: {}, createClient })
  await store.deleteApp('abc', 'e1')
  assert.deepEqual(calls[0], ['v1', 'abc', { etag: 'e1' }])
  status = 412
  await assert.rejects(store.deleteApp('abc', 'e1'), { code: 'RECORD_MODIFIED' })
  status = 404
  await assert.rejects(store.deleteApp('abc', 'e1'), { code: 'RECORD_MODIFIED' })
  await store.deleteApp('abc')
})

test('table list carries etag', async () => {
  const createClient = () => ({
    async *listEntities() { yield { rowKey: 'todos', data: JSON.stringify({ app: 'todos' }), etag: 'e1' } },
  })
  const store = createTableStore({ endpoint: 'https://x', credential: {}, createClient })
  assert.equal((await store.listApps())[0].etag, 'e1')
})

test('update without etag never reaches the SDK and wildcard-free conditional updates still work', async () => {
  const calls = []
  const createClient = () => ({
    async updateEntity(entity, mode, options) {
      calls.push(options)
      return { etag: 'e2' }
    },
  })
  const store = createTableStore({ endpoint: 'https://x', credential: {}, createClient })
  for (const etag of [undefined, '']) {
    await assert.rejects(store.updateApp({ app: 'todos' }, etag), { code: 'RECORD_MODIFIED' })
    await assert.rejects(store.updateApi({ name: 'todo' }, etag), { code: 'RECORD_MODIFIED' })
  }
  assert.equal(calls.length, 0)
  assert.equal(await store.updateApp({ app: 'todos' }, 'e1'), 'e2')
  assert.deepEqual(calls, [{ etag: 'e1' }])
})
