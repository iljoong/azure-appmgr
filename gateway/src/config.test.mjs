import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfig } from './config.mjs'

const secret = 'super-secret-value'
const base = {
  GATEWAY_PUBLIC_ORIGIN: 'https://gw.example.io',
  ENTRA_TENANT_ID: 't1',
  ENTRA_CLIENT_ID: 'c1',
  ENTRA_CLIENT_SECRET: secret,
  REGISTRY_STORE: 'file',
  REGISTRY_FILE: 'registry.json',
}

test('defaults', () => {
  const config = loadConfig(base)
  assert.equal(config.redirectUri, 'https://gw.example.io/auth/callback')
  assert.equal(config.secureCookies, true)
  assert.equal(config.authority, 'https://login.microsoftonline.com/t1')
  assert.deepEqual(config.loginScopes, ['openid', 'profile', 'offline_access'])
  assert.deepEqual(config.registry, { store: 'file', file: 'registry.json', ttlMs: 30_000 })
  assert.equal(config.staticUpstreamSuffix, undefined)
  assert.ok(config.devPorts.has(5173) && config.devPorts.has(5179))
  assert.ok(!config.devPorts.has(5180))
})

test('localhost origin disables secure cookies', () => {
  assert.equal(loadConfig({ ...base, GATEWAY_PUBLIC_ORIGIN: 'http://localhost:8080' }).secureCookies, false)
})

test('table store requires https endpoint', () => {
  const table = { ...base, REGISTRY_STORE: 'table', REGISTRY_FILE: undefined }
  assert.throws(() => loadConfig(table))
  assert.throws(() => loadConfig({ ...table, REGISTRY_TABLE_ENDPOINT: 'http://x' }))
  const config = loadConfig({ ...table, REGISTRY_TABLE_ENDPOINT: 'https://acct.table.core.windows.net' })
  assert.equal(config.registry.store, 'table')
  assert.equal(new URL(config.registry.tableEndpoint).hostname, 'acct.table.core.windows.net')
})

test('file store requires REGISTRY_FILE and store must be known', () => {
  assert.throws(() => loadConfig({ ...base, REGISTRY_FILE: undefined }))
  assert.throws(() => loadConfig({ ...base, REGISTRY_STORE: 'sql' }))
  assert.throws(() => loadConfig({ ...base, REGISTRY_STORE: undefined }))
})

test('parses dev port ranges and lists', () => {
  assert.deepEqual([...loadConfig({ ...base, GATEWAY_DEV_PORTS: '5173,5200-5201' }).devPorts].sort(), [5173, 5200, 5201])
  for (const value of ['0', '70000', 'a', '5180-5170']) {
    assert.throws(() => loadConfig({ ...base, GATEWAY_DEV_PORTS: value }), value)
  }
})

test('parses ttl', () => {
  assert.equal(loadConfig({ ...base, REGISTRY_CACHE_TTL_SECONDS: '5' }).registry.ttlMs, 5000)
  assert.throws(() => loadConfig({ ...base, REGISTRY_CACHE_TTL_SECONDS: '-1' }))
  assert.throws(() => loadConfig({ ...base, REGISTRY_CACHE_TTL_SECONDS: 'x' }))
})

test('static upstream suffix must start with dot', () => {
  assert.equal(loadConfig({ ...base, GATEWAY_STATIC_UPSTREAM_SUFFIX: '.internal.example.io' }).staticUpstreamSuffix, '.internal.example.io')
  assert.throws(() => loadConfig({ ...base, GATEWAY_STATIC_UPSTREAM_SUFFIX: 'internal.example.io' }))
})

test('ignores GATEWAY_ROUTES', () => {
  assert.equal('routes' in loadConfig({ ...base, GATEWAY_ROUTES: 'not json', GATEWAY_ROUTES_FILE: 'x' }), false)
})

test('rejects invalid input without echoing secrets', () => {
  const cases = [
    { GATEWAY_PUBLIC_ORIGIN: 'https://gw.example.io/x' },
    { GATEWAY_PUBLIC_ORIGIN: 'http://gw.example.io' },
    { ENTRA_TENANT_ID: '../x' },
    { ENTRA_CLIENT_SECRET: '' },
    { ENTRA_CLIENT_ID: undefined },
  ]
  for (const overrides of cases) {
    assert.throws(() => loadConfig({ ...base, ...overrides }), error => {
      assert.ok(!error.message.includes(secret), `secret leaked for ${JSON.stringify(overrides)}`)
      return true
    }, JSON.stringify(overrides))
  }
})
