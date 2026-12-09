import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { smoke } from './smoke.mjs'
import { createAuth } from './src/auth.mjs'
import { loadConfig } from './src/config.mjs'
import { createRegistry } from './src/registry/registry.mjs'
import { createGatewayServer } from './src/server.mjs'
import { createSessionStore } from './src/sessions.mjs'

test('smoke passes against a configured gateway and checks the release', async t => {
  const config = loadConfig({
    GATEWAY_PUBLIC_ORIGIN: 'http://localhost:8080',
    ENTRA_TENANT_ID: 't1',
    ENTRA_CLIENT_ID: 'c1',
    ENTRA_CLIENT_SECRET: 's',
    REGISTRY_STORE: 'file',
    REGISTRY_FILE: 'registry.json',
  })
  const registry = createRegistry({
    store: { listApps: async () => [{ app: 'todos', displayName: 'Todos', apis: [] }], listApis: async () => [] },
  })
  const server = createGatewayServer({ config, auth: createAuth(config), sessions: createSessionStore(), registry, releaseId: 'r1' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}`
  await smoke(origin, true, 'r1')
  await assert.rejects(smoke(origin, true, 'r2'), /release/)
})
