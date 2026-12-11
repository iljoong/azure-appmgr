import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createFileStore } from '../src/registry/file-store.mjs'
import { migrateMembers } from './migrate-members.mjs'

const pair = { oid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', upn: 'member@example.org' }
const other = { oid: '11111111-2222-3333-4444-555555555555', upn: null }
const mapping = { app: 'demo', members: [pair] }

async function fixture(t, members) {
  const dir = resolve(`.migration-test-${randomUUID()}`)
  await mkdir(dir)
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = resolve(dir, 'registry.json')
  const store = createFileStore(path)
  const row = { app: 'demo', members, updatedBy: 'operator', custom: { keep: true } }
  const etag = await store.putApp(row)
  await store.putApp({ app: 'another', members: [pair.upn] })
  return { dir, path, store, row, etag, app: row.app, mapping }
}

test('dry-run is read-only; apply consolidates verified aliases only and preserves other fields', async t => {
  const ctx = await fixture(t, [other, pair.upn.toUpperCase(), 'unverified', pair.oid, { oid: pair.oid, upn: null }])
  const before = await readFile(ctx.path)
  const plan = await migrateMembers(ctx)
  assert.equal(plan.etag, ctx.etag)
  assert.deepEqual(await readFile(ctx.path), before)
  await migrateMembers({ ...ctx, apply: true, expectedEtag: plan.etag })
  const { etag, ...record } = await ctx.store.getApp('demo')
  assert.deepEqual(record, { ...ctx.row, members: [other, pair, 'unverified'] })
  assert.deepEqual((await ctx.store.getApp('another')).members, [pair.upn])
  const applied = await readFile(ctx.path)
  await migrateMembers({ ...ctx, apply: true, expectedEtag: etag })
  assert.deepEqual(await readFile(ctx.path), applied)
})

test('refuses missing, wildcard or stale review, unused mappings and identity conflicts without writing', async t => {
  const ctx = await fixture(t, [pair.upn])
  const before = await readFile(ctx.path)
  for (const expectedEtag of [undefined, '*', '"stale"']) {
    await assert.rejects(migrateMembers({ ...ctx, apply: true, expectedEtag }))
  }
  for (const invalid of [
    { ...mapping, app: 'another' },
    { ...mapping, members: [{ ...pair, oid: 'not-an-oid' }] },
    { ...mapping, members: [{ ...pair, upn: 'nobody@example.org' }] },
    { ...mapping, members: [pair, { ...pair, oid: other.oid }] },
  ]) {
    await assert.rejects(migrateMembers({ ...ctx, mapping: invalid, apply: true, expectedEtag: ctx.etag }))
  }
  assert.deepEqual(await readFile(ctx.path), before)
  const conflict = [pair.upn, { ...pair, oid: other.oid }]
  const etag = await ctx.store.putApp({ ...ctx.row, members: conflict })
  await assert.rejects(migrateMembers({ ...ctx, apply: true, expectedEtag: etag }))
  assert.deepEqual((await ctx.store.getApp('demo')).members, conflict)
})

test('a concurrent edit after the exact read survives conditional apply', async t => {
  const ctx = await fixture(t, [pair.upn])
  const concurrent = { ...ctx.row, displayName: 'newer' }
  const store = { ...ctx.store, async getApp(name) {
    const snapshot = await ctx.store.getApp(name)
    await ctx.store.updateApp(concurrent, snapshot.etag)
    return snapshot
  } }
  await assert.rejects(migrateMembers({ ...ctx, store, apply: true, expectedEtag: ctx.etag }), { code: 'RECORD_MODIFIED' })
  const { etag, ...result } = await ctx.store.getApp('demo')
  assert.notEqual(etag, ctx.etag)
  assert.deepEqual(result, concurrent)
})

test('a reviewed rename changes the displayed UPN without changing the paired user identity', async t => {
  const ctx = await fixture(t, [{ ...pair, upn: 'former@example.org' }])
  const preview = await migrateMembers(ctx)
  assert.deepEqual(preview.changes[0], { from: ctx.row.members[0], to: pair })
  await migrateMembers({ ...ctx, apply: true, expectedEtag: preview.etag })
  assert.deepEqual((await ctx.store.getApp(ctx.app)).members, [pair])
})

test('operator CLI applies only with explicit switch and exact ETag from JSON preview', async t => {
  const ctx = await fixture(t, [pair.upn])
  const file = resolve(ctx.dir, 'mapping.json')
  await writeFile(file, JSON.stringify(mapping))
  const command = (...args) => promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./migrate-members.mjs', import.meta.url)), '--app', ctx.app, '--mapping', file, ...args,
  ], { env: { ...process.env, REGISTRY_STORE: 'file', REGISTRY_FILE: ctx.path } })
  const plan = JSON.parse((await command()).stdout)
  await assert.rejects(command('--apply'))
  await assert.rejects(command('--etag', plan.etag))
  assert.deepEqual((await ctx.store.getApp(ctx.app)).members, [pair.upn])
  await command('--apply', '--etag', plan.etag)
  assert.deepEqual((await ctx.store.getApp(ctx.app)).members, [pair])
})
