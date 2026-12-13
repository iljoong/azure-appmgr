import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createFileStore } from './file-store.mjs'

async function withDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'registry-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('returns empty lists when the file is missing', async () => {
  await withDir(async dir => {
    const store = createFileStore(join(dir, 'registry.json'))
    assert.deepEqual(await store.listApps(), [])
    assert.deepEqual(await store.listApis(), [])
  })
})

test('put and delete persist to the file via rename', async () => {
  await withDir(async dir => {
    const path = join(dir, 'registry.json')
    await writeFile(path, JSON.stringify({ apps: [], apis: [] }))
    const store = createFileStore(path)
    await store.putApp({ app: 'todos', displayName: 'a' })
    await store.putApp({ app: 'todos', displayName: 'b' })
    await store.putApi({ name: 'todo', upstream: 'https://x.example.com' })
    const saved = JSON.parse(await readFile(path, 'utf8'))
    assert.deepEqual(saved.apps, [{ app: 'todos', displayName: 'b' }])
    assert.equal(saved.apis.length, 1)
    assert.deepEqual(await readdir(dir), ['registry.json'])
    await store.deleteApp('todos')
    await store.deleteApi('todo')
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { apps: [], apis: [] })
  })
})

test('concurrent writes are not lost', async () => {
  await withDir(async dir => {
    const store = createFileStore(join(dir, 'registry.json'))
    await Promise.all(['aa', 'bb', 'cc'].map(app => store.putApp({ app })))
    assert.equal((await store.listApps()).length, 3)
  })
})

test('file etag round-trip', async () => {
  await withDir(async dir => {
    const path = join(dir, 'registry.json')
    const store = createFileStore(path)
    const etag = await store.createApp({ app: 'todos', displayName: 'a' })
    assert.equal((await store.listApps())[0].etag, etag)
    await assert.rejects(store.createApp({ app: 'todos' }), { code: 'APP_EXISTS' })
    const next = await store.updateApp({ app: 'todos', displayName: 'b' }, etag)
    assert.notEqual(next, etag)
    await assert.rejects(store.updateApp({ app: 'todos', displayName: 'c' }, etag), { code: 'RECORD_MODIFIED' })
    await assert.rejects(store.deleteApp('todos', etag), { code: 'RECORD_MODIFIED' })
    assert.ok(!(await readFile(path, 'utf8')).includes('etag'))
    await store.deleteApp('todos', next)
    assert.deepEqual(await store.listApps(), [])
  })
})

test('file concurrent create', async () => {
  await withDir(async dir => {
    const store = createFileStore(join(dir, 'registry.json'))
    const results = await Promise.allSettled([store.createApp({ app: 'todos', n: 1 }), store.createApp({ app: 'todos', n: 2 })])
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    assert.equal(results.find(r => r.status === 'rejected').reason.code, 'APP_EXISTS')
  })

})

test('member directory survives app writes and restart, including an explicitly empty directory', async () => {
    await withDir(async dir => {
      const path = join(dir, 'registry.json')
      const store = createFileStore(path)
      assert.equal(await store.getMemberDirectory(), undefined)
      const members = [{ oid: '11111111-1111-1111-1111-111111111111', upn: 'ann@example.org' }]
      const tag = await store.saveMemberDirectory({ members }, '"empty"')
      await store.putApp({ app: 'todos' })
      await store.putApi({ name: 'todo' })
      assert.deepEqual(await createFileStore(path).getMemberDirectory(), { members, etag: tag })
      await assert.rejects(store.saveMemberDirectory({ members: [] }, '"empty"'), { code: 'RECORD_MODIFIED' })
      const emptyTag = await store.saveMemberDirectory({ members: [] }, tag)
      assert.deepEqual(await createFileStore(path).getMemberDirectory(), { members: [], etag: emptyTag })
    })
  })

test('only one concurrent directory creation succeeds', async () => {
    await withDir(async dir => {
      const store = createFileStore(join(dir, 'registry.json'))
      const results = await Promise.allSettled([1, 2].map(() => store.saveMemberDirectory({ members: [] }, '"empty"')))
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
      assert.equal(results.find(r => r.status === 'rejected').reason.code, 'RECORD_MODIFIED')
    })
})
