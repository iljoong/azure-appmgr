import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateApi, validateApp } from './validate.mjs'

test('managed records only accept their own fixed internal ACA or stage label', () => {
  const input = stageUpstream => ({ app: 'orders', stage: 'dev', release: { stageRevision: 'orders--a', stageUpstream } })
  const host = 'orders---stage.internal.example.com'
  assert.equal(validateApp(input(`https://${host}`)).release.stageUpstream, `https://${host}`)
  for (const upstream of [`http://${host}`, `https://${host}/x`, 'https://other.internal.example.com', 'https://orders.example.com']) {
    assert.throws(() => validateApp(input(upstream)), { code: 'INVALID_APP' })
  }
  assert.throws(() => validateApp(input(`https://${host}`), { staticUpstreamSuffix: '.internal.other.com' }), { code: 'INVALID_APP' })
})

const suffix = '.internal.example.io'
const options = { staticUpstreamSuffix: suffix, now: () => new Date('2026-12-07T00:00:00Z') }

test('accepts a full app record', () => {
  const app = validateApp({
    app: 'todos',
    displayName: '할 일',
    description: '팀의 할 일을 관리합니다.',
    enabled: true,
    access: 'members',
    members: ['oid-1'],
    apis: ['todo'],
    staticUpstream: 'https://todos.internal.example.io',
    updatedAt: '2026-12-07T00:00:00Z',
    updatedBy: 'admin@example.com',
  }, options)
  assert.equal(app.description, '팀의 할 일을 관리합니다.')
  assert.equal(app.staticUpstream.href, 'https://todos.internal.example.io/')
  assert.equal(app.access, 'members')
  assert.deepEqual(app.apis, ['todo'])
})

test('applies defaults', () => {
  const app = validateApp({ app: 'todos', displayName: 'Todos' }, options)
  assert.equal(app.description, '')
  assert.equal(app.access, 'all')
  assert.equal(app.enabled, true)
  assert.deepEqual(app.members, [])
  assert.deepEqual(app.apis, [])
  assert.equal(app.staticUpstream, null)
})

test('stage defaults to live and rejects unknown values', () => {
  assert.equal(validateApp({ app: 'abc' }, options).stage, 'live')
  assert.equal(validateApp({ app: 'abc', stage: 'dev' }, options).stage, 'dev')
  assert.throws(() => validateApp({ app: 'abc', stage: 'prod' }, options), { code: 'INVALID_APP', field: 'stage' })
})

test('rejects a non-string app description', () => {
  assert.throws(() => validateApp({ app: 'todos', description: 123 }, options), { code: 'INVALID_APP', field: 'description' })
})

test('rejects values outside the built-in app icon and color catalogs', () => {
  for (const [field, value] of [
    ['icon', '<svg/>'], ['icon', 'toString'], ['icon', { id: 'grid' }], ['icon', 'search'],
    ['iconColor', '#ff0000'], ['iconColor', '__proto__'], ['iconColor', 3],
  ]) {
    assert.throws(() => validateApp({ app: 'todos', [field]: value }, options), { code: 'INVALID_APP', field })
  }
})

test('rejects reserved and malformed names', () => {
  for (const name of ['auth', 'gw', 'dev', 'api', 'app', 'healthz', 'A', '-x', 'a'.repeat(32)]) {
    assert.throws(() => validateApp({ app: name, displayName: 'x' }, options), { code: 'INVALID_APP', field: 'app' }, name)
  }
})

test('rejects static upstream outside environment', () => {
  for (const url of [
    'https://evil.example.com',
    'http://todos.internal.example.io',
    'https://todos.internal.example.io/x',
    'https://u:p@todos.internal.example.io',
  ]) {
    assert.throws(() => validateApp({ app: 'todos', displayName: 'x', staticUpstream: url }, options), { code: 'INVALID_APP', field: 'staticUpstream' }, url)
  }
  const local = { now: options.now }
  for (const url of ['http://127.0.0.1:5174', 'http://127.0.0.1:18080', 'http://localhost:5174', 'http://[::1]:3000']) {
    assert.equal(validateApp({ app: 'todos', displayName: 'x', staticUpstream: url }, local).staticUpstream.origin, url, url)
  }
  for (const url of ['https://todos.internal.example.io', 'http://127.0.0.1:5174/x', 'http://u:p@127.0.0.1:5174', 'http://example.com:5174']) {
    assert.throws(() => validateApp({ app: 'todos', displayName: 'x', staticUpstream: url }, local), { code: 'INVALID_APP' }, url)
  }
  assert.throws(() => validateApp({ app: 'todos', displayName: 'x', staticUpstream: 'http://127.0.0.1:5174' }, options), { code: 'INVALID_APP' })
})

test('accepts null static upstream', () => {
  assert.equal(validateApp({ app: 'todos', displayName: 'x', staticUpstream: null }, options).staticUpstream, null)
})

test('validates api records', () => {
  const api = validateApi({ name: 'todo', upstream: 'https://todo.example.com/base', devUpstream: null, scopes: ['api://x/.default'] })
  assert.equal(api.upstream.pathname, '/base')
  assert.equal(api.devUpstream, null)
  assert.equal(validateApi({ name: 'api', upstream: 'http://127.0.0.1:8080', devUpstream: 'http://localhost:9', scopes: ['s'] }).devUpstream.port, '9')
  const base = { name: 'todo', upstream: 'https://todo.example.com', scopes: ['s'] }
  for (const bad of [
    { ...base, upstream: 'http://todo.example.com' },
    { ...base, devUpstream: 'http://todo.example.com' },
    { ...base, scopes: [] },
    { ...base, scopes: ['a b'] },
    { ...base, scopes: [1] },
    { ...base, name: 'X' },
  ]) {
    assert.throws(() => validateApi(bad), { code: 'INVALID_API' })
  }
})

test('api auth and operations default to legacy behavior and are validated', () => {
  const base = { name: 'openai', upstream: 'https://ai.example.com/openai/v1', scopes: ['https://ai.azure.com/.default'] }
  const legacy = validateApi(base)
  assert.equal(legacy.auth, 'user')
  assert.equal(legacy.operations, null)
  assert.equal(validateApi({ ...base, operations: null }).operations, null)
  const mi = validateApi({ ...base, auth: 'managed-identity', operations: ['POST /responses', 'POST /responses', 'GET /responses/x'] })
  assert.equal(mi.auth, 'managed-identity')
  assert.deepEqual(mi.operations, ['POST /responses', 'GET /responses/x'])
  for (const bad of [
    { ...base, auth: 'api-key' },
    { ...base, operations: [] },
    { ...base, operations: 'POST /responses' },
    { ...base, operations: ['post /responses'] },
    { ...base, operations: ['POST responses'] },
    { ...base, operations: ['POST /responses?x=1'] },
    { ...base, operations: ['POST /a b'] },
  ]) {
    assert.throws(() => validateApi(bad), { code: 'INVALID_API' }, JSON.stringify(bad))
  }
})

test('rejects unknown access value and non-string members', () => {
  assert.throws(() => validateApp({ app: 'todos', displayName: 'x', access: 'public' }, options), { code: 'INVALID_APP', field: 'access' })
  assert.throws(() => validateApp({ app: 'todos', displayName: 'x', members: [1] }, options), { code: 'INVALID_APP', field: 'members' })
})
