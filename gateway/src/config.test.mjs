import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfig } from './config.mjs'

const secret = 'super-secret-value'
const base = {
  GATEWAY_PUBLIC_ORIGIN: 'https://gw.example.io',
  ENTRA_TENANT_ID: 't1',
  ENTRA_CLIENT_ID: 'c1',
  ENTRA_CLIENT_AUTH_MODE: 'secret',
  ENTRA_CLIENT_SECRET: secret,
  REGISTRY_STORE: 'file',
  REGISTRY_FILE: 'registry.json',
}

test('FIC requires a UAMI even without deployments and never copies a residual secret', () => {
  const id = '11111111-1111-4111-8111-111111111111'
  for (const mode of [undefined, 'fic']) {
    const env = { ...base, ENTRA_CLIENT_AUTH_MODE: mode }
    assert.throws(() => loadConfig(env), /AZURE_CLIENT_ID/)
    assert.throws(() => loadConfig({ ...env, AZURE_CLIENT_ID: 'invalid' }), /AZURE_CLIENT_ID/)
    for (const value of [undefined, secret]) {
      const config = loadConfig({ ...env, AZURE_CLIENT_ID: id, ENTRA_CLIENT_SECRET: value })
      assert.equal(config.clientAuthMode, 'fic')
      assert.equal(config.azureClientId, id)
      assert.equal(config.clientSecret, undefined)
    }
  }
})

test('secret must be explicitly selected and empty or unknown modes fail closed', () => {
  for (const mode of ['', ' ', 'auto']) {
    assert.throws(() => loadConfig({ ...base, ENTRA_CLIENT_AUTH_MODE: mode }), /ENTRA_CLIENT_AUTH_MODE/)
  }
  assert.equal(loadConfig(base).clientAuthMode, 'secret')
  assert.throws(() => loadConfig({ ...base, ENTRA_CLIENT_SECRET: ' ' }), /ENTRA_CLIENT_SECRET/)
})

test('direct deployment separates the app group from the environment and pull identity', () => {
  const env = { ...base, RESOURCE_GROUP: 'platform', APPS_RESOURCE_GROUP: ' apps ' }
  const { appDeploy } = loadConfig(env)
  assert.equal(appDeploy.resourceGroup, 'apps')
  assert.equal(appDeploy.environmentResourceGroup, 'platform')
  assert.equal(appDeploy.pullIdentityResourceGroup, 'platform')
  assert.equal(loadConfig({ ...env, APPS_RESOURCE_GROUP: '  ' }).appDeploy.resourceGroup, 'platform')
  assert.throws(() => loadConfig({ ...env, APPS_RESOURCE_GROUP: '/subscriptions/other' }), /APPS_RESOURCE_GROUP/)
})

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

test('cloud deployments are opt-in and require a managed identity and private credential-free endpoint settings', () => {
  assert.equal(loadConfig(base).deployments, undefined)
  assert.throws(() => loadConfig({ ...base, DEPLOYMENTS_ENABLED: 'yes' }), /DEPLOYMENTS_ENABLED/)
  const env = { ...base, DEPLOYMENT_POLICY_SOURCE: 'env', DEPLOYMENT_AUTO_PREPARE: 'false',
    REGISTRY_STORE: 'table', REGISTRY_TABLE_ENDPOINT: 'https://acct.table.core.windows.net',
    AZURE_CLIENT_ID: '11111111-1111-1111-1111-111111111111', DEPLOYMENTS_ENABLED: 'true',
    DEPLOYMENT_QUEUE_URL: 'https://acct.queue.core.windows.net/builds',
    DEPLOYMENT_UPLOAD_CONTAINER_URL: 'https://acct.blob.core.windows.net/upload' }
  assert.equal(loadConfig(env).deployments.managedApps.size, 0)
  const enabled = { ...env, DEPLOYMENT_MANAGED_APPS: 'orders, shop',
    DEPLOYMENT_ACA_TAGS_VERIFIED: 'true', DEPLOYMENT_SINGLE_WRITER_VERIFIED: 'true' }
  assert.throws(() => loadConfig(enabled), /Task/)
  enabled.DEPLOYMENT_ACR_TASK_ID = `/subscriptions/${env.AZURE_CLIENT_ID}/resourceGroups/rg/providers/Microsoft.ContainerRegistry/registries/buildacr/tasks/build`
  enabled.DEPLOYMENT_ACR_LOCATION = 'koreacentral'
  assert.equal(loadConfig(enabled).deployments.policySource, 'env')
  assert.throws(() => loadConfig({ ...enabled, DEPLOYMENT_POLICY_SOURCE: 'other' }), /POLICY_SOURCE/)
  const registry = { ...enabled, DEPLOYMENT_POLICY_SOURCE: 'registry', DEPLOYMENT_MANAGED_APPS: '*', DEPLOYMENT_CLEANUP_APPS: '*' }
  assert.equal(loadConfig(registry).deployments.policySource, 'registry')
  assert.equal(loadConfig(registry).deployments.managedApps.size, 0)
  assert.equal(loadConfig(registry).deployments.cleanupApps.size, 0)
  assert.throws(() => loadConfig({ ...registry, DEPLOYMENT_ACR_TASK_ID: '', DEPLOYMENT_ACR_LOCATION: '' }), /Task/)
  const automatic = { ...enabled, DEPLOYMENT_MANAGED_APPS: ' ', DEPLOYMENT_AUTO_PREPARE: 'true' }
  const platform = 'gateway,aca,job,worker-image'
  const defaults = loadConfig({ ...enabled, DEPLOYMENT_POLICY_SOURCE: undefined, DEPLOYMENT_AUTO_PREPARE: undefined }, {}, platform).deployments
  assert.equal(defaults.policySource, 'registry')
  assert.equal(defaults.managedApps.size, 0)
  assert.equal(defaults.autoPrepare, true)
  assert.equal(defaults.manualDeactivate, true)
  assert.ok(defaults.reservedApps.has('worker-image'))
  const configured = values => loadConfig(values, {}, platform)
  assert.equal(loadConfig(env).deployments.autoPrepare, false)
  assert.equal(configured(automatic).deployments.autoPrepare, true)
  assert.equal(configured(automatic).deployments.autoDelete, false)
  assert.equal(loadConfig(env).deployments.manualDeactivate, false)
  assert.equal(configured(automatic).deployments.manualDeactivate, true)
  assert.equal(configured({ ...automatic, DEPLOYMENT_MANUAL_DEACTIVATE: 'false' }).deployments.manualDeactivate, false)
  const manual = { ...automatic, DEPLOYMENT_MANUAL_DEACTIVATE: 'true' }
  assert.equal(configured(manual).deployments.manualDeactivate, true)
  assert.throws(() => loadConfig({ ...automatic, DEPLOYMENT_MANUAL_DEACTIVATE: 'yes' }), /MANUAL_DEACTIVATE/)
  for (const flag of ['DEPLOYMENT_AUTO_PREPARE', 'DEPLOYMENT_ACA_TAGS_VERIFIED', 'DEPLOYMENT_SINGLE_WRITER_VERIFIED']) {
    assert.throws(() => loadConfig({ ...manual, [flag]: 'false' }), /MANUAL_DEACTIVATE/)
  }
  assert.equal(configured({ ...automatic, DEPLOYMENT_AUTO_DELETE: 'true' }).deployments.autoDelete, true)
  assert.throws(() => loadConfig({ ...automatic, DEPLOYMENT_AUTO_DELETE: 'yes' }), /AUTO_DELETE/)
  assert.throws(() => loadConfig({ ...enabled, DEPLOYMENT_AUTO_DELETE: 'true' }), /AUTO_PREPARE/)
  assert.ok(configured(automatic).deployments.reservedApps.has('worker-image'))
  assert.throws(() => configured({ ...automatic, DEPLOYMENT_ACR_TASK_ID: '', DEPLOYMENT_ACR_LOCATION: '' }), /Task/)
  assert.throws(() => loadConfig({ ...automatic, DEPLOYMENT_AUTO_PREPARE: 'yes' }), /AUTO_PREPARE/)
  assert.throws(() => loadConfig(automatic), /platform names/)
  assert.throws(() => configured({ ...automatic, DEPLOYMENT_CLEANUP_APPS: 'shop' }), /CLEANUP_APPS/)
  assert.deepEqual([...loadConfig(enabled).deployments.managedApps], ['orders', 'shop'])
  assert.equal(loadConfig(enabled).deployments.cleanupApps.size, 0)
  assert.deepEqual([...loadConfig({ ...enabled, DEPLOYMENT_CLEANUP_APPS: ' shop ' }).deployments.cleanupApps], ['shop'])
  for (const value of ['*', 'orders,', 'other']) {
    assert.throws(() => loadConfig({ ...enabled, DEPLOYMENT_CLEANUP_APPS: value }), /DEPLOYMENT_CLEANUP_APPS/)
  }
  for (const flag of ['DEPLOYMENT_ACA_TAGS_VERIFIED', 'DEPLOYMENT_SINGLE_WRITER_VERIFIED']) {
    for (const value of [undefined, 'false', 'TRUE']) {
      const blocked = loadConfig({ ...enabled, [flag]: value, DEPLOYMENT_ACA_CONDITIONS_VERIFIED: 'true' }).deployments
      assert.equal(blocked.acaVerified, false)
      assert.deepEqual([...blocked.managedApps], ['orders', 'shop'])
    }
  }
  assert.throws(() => loadConfig({ ...enabled, DEPLOYMENT_MANAGED_APPS: '*' }), /MANAGED_APPS/)
  assert.throws(() => loadConfig({ ...enabled, DEPLOYMENT_MANAGED_APPS: 'orders,' }), /MANAGED_APPS/)
  assert.equal(loadConfig(env).deployments.queueUrl, env.DEPLOYMENT_QUEUE_URL)
  assert.equal(loadConfig(env).deployments.tableName, 'deployments')
  const isolated = { ...env, DEPLOYMENT_TABLE_NAME: 'relay012345abcdef',
    DEPLOYMENT_QUEUE_URL: 'https://acct.queue.core.windows.net/relay-012345abcdef' }
  assert.equal(loadConfig(isolated).deployments.tableName, 'relay012345abcdef')
  for (const change of [{ DEPLOYMENT_TABLE_NAME: 'apps' }, { DEPLOYMENT_TABLE_NAME: undefined },
    { DEPLOYMENT_QUEUE_URL: env.DEPLOYMENT_QUEUE_URL }, { DEPLOYMENT_TABLE_NAME: 'relay012345abcdee' }]) {
    assert.throws(() => loadConfig({ ...isolated, ...change }), /DEPLOYMENT_TABLE_NAME/)
  }
  for (const [key, value] of [['AZURE_CLIENT_ID', ''], ['REGISTRY_STORE', 'file'], ['DEPLOYMENT_QUEUE_URL', 'http://localhost/queue'],
    ['DEPLOYMENT_UPLOAD_CONTAINER_URL', `${env.DEPLOYMENT_UPLOAD_CONTAINER_URL}?sig=sensitive`]]) {
    assert.throws(() => loadConfig({ ...env, [key]: value }), new RegExp(key))
  }
})

test('Graph member lookup is opt-in and pins a GUID tenant', () => {
  assert.equal(loadConfig(base).memberGraphEnabled, false)
  assert.throws(() => loadConfig({ ...base, REGISTRY_MEMBER_GRAPH_ENABLED: 'yes' }), /REGISTRY_MEMBER_GRAPH_ENABLED/)
  assert.throws(() => loadConfig({ ...base, REGISTRY_MEMBER_GRAPH_ENABLED: 'true' }), /ENTRA_TENANT_ID/)
  assert.equal(loadConfig({ ...base, ENTRA_TENANT_ID: '11111111-1111-1111-1111-111111111111', REGISTRY_MEMBER_GRAPH_ENABLED: 'true' }).memberGraphEnabled, true)
})

test('delegated auth is opt-in and uses the existing Web registration as its audience', () => {
  assert.equal(loadConfig(base).management.enabled, false)
  const env = {
    ...base, MANAGEMENT_API_ENABLED: 'true', ENTRA_TENANT_ID: '11111111-1111-1111-1111-111111111111',
    ENTRA_CLIENT_ID: '22222222-2222-2222-2222-222222222222', MANAGEMENT_CLI_CLIENT_ID: '33333333-3333-3333-3333-333333333333',
  }
  assert.deepEqual(loadConfig(env).management, { enabled: true, tenantId: env.ENTRA_TENANT_ID,
    apiClientId: env.ENTRA_CLIENT_ID, cliClientId: env.MANAGEMENT_CLI_CLIENT_ID })
  for (const key of ['ENTRA_TENANT_ID', 'ENTRA_CLIENT_ID', 'MANAGEMENT_CLI_CLIENT_ID']) {
    assert.throws(() => loadConfig({ ...env, [key]: 'common' }), new RegExp(key))
  }
  assert.throws(() => loadConfig({ ...env, MANAGEMENT_CLI_CLIENT_ID: env.ENTRA_CLIENT_ID }))
  assert.throws(() => loadConfig({ ...env, MANAGEMENT_API_CLIENT_ID: '55555555-5555-5555-5555-555555555555' }), /MANAGEMENT_API_CLIENT_ID/)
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
