import assert from 'node:assert/strict'
import { test } from 'node:test'
import { developerPolicy } from '../management-policy.mjs'
import { validateApp } from './validate.mjs'
import { isMember, serializeApp, serializeStoredApp } from './registry.mjs'
import { reconcileMembers, validateDirectory } from './members.mjs'

const ann = { oid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', upn: 'ann@example.org' }
const bob = { oid: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', upn: 'bob@example.org' }
const bearer = id => developerPolicy({ kind: 'bearer', principal: { oid: id, roles: ['Gateway.Developer'] } })
const dev = members => validateApp({ app: 'demo', stage: 'dev', members })

test('paired members authorize by OID after a rename, never by recycled login name', () => {
  const app = dev([ann])
  assert.ok(isMember(app, { oid: ann.oid, username: 'renamed@example.org' }))
  assert.equal(isMember(app, { oid: bob.oid, username: ann.upn }), false)
  assert.ok(bearer(ann.oid).canManage(app))
  assert.equal(bearer(bob.oid).canManage(app), false)
  assert.equal(bearer(ann.oid).canManage(dev([ann.upn])), false)
})

test('storage preserves identity; public round trip preserves invisible legacy IDs without displaying them', () => {
  const app = dev([ann, bob.oid])
  assert.deepEqual(serializeStoredApp(app).members, [ann, bob.oid])
  const shown = serializeApp(app).members
  assert.deepEqual(shown, [ann.upn])
  assert.deepEqual(reconcileMembers(shown, app.members), [ann, bob.oid])
  const removed = dev(reconcileMembers([], app.members))
  assert.equal(bearer(ann.oid).canManage(removed), false)
  assert.ok(bearer(bob.oid).canManage(removed))
})

test('adding a UPN needs verified identity; keeping legacy email never silently migrates it', () => {
  assert.deepEqual(reconcileMembers([ann.upn.toUpperCase()], [], [ann]), [ann])
  assert.deepEqual(reconcileMembers([ann.upn], [ann.upn], [ann]), [ann.upn])
  for (const input of [[ann], [ann.oid], [bob.upn], null]) {
    assert.throws(() => reconcileMembers(input, [], [ann]), { code: 'INVALID_APP', field: 'members' })
  }
})

test('rejects ambiguous verified UPN or OID mappings and malformed pair data', () => {
  for (const bad of [[ann, { ...bob, upn: ann.upn.toUpperCase() }], [ann, { ...ann, upn: bob.upn }], [{ oid: '', upn: bob.upn }]]) {
    assert.throws(() => validateDirectory(bad))
    assert.throws(() => dev(bad))
  }
})

test('never reports a legacy email revoked while a potential duplicate hidden OID remains', () => {
  const legacy = [ann.upn, ann.oid]
  assert.deepEqual(reconcileMembers([ann.upn], legacy), legacy)
  assert.throws(() => reconcileMembers([], legacy), { code: 'MEMBER_MIGRATION_REQUIRED' })
})
