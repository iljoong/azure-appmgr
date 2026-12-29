import { DefaultAzureCredential, ManagedIdentityCredential } from '@azure/identity'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { createAuth } from './src/auth.mjs'
import { loadConfig } from './src/config.mjs'
import { createManagementVerifier } from './src/management-auth.mjs'
import { createGraphMemberLookup } from './src/graph-members.mjs'
import { createDevSessionStore } from './src/dev-sessions.mjs'
import { createFileStore } from './src/registry/file-store.mjs'
import { createRegistry } from './src/registry/registry.mjs'
import { createTableStore } from './src/registry/table-store.mjs'
import { createGatewayServer } from './src/server.mjs'
import { createSessionStore } from './src/sessions.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const dev = process.argv.includes('--dev')

function localDeploymentEnv() {
  try {
    return parseEnv(readFileSync(resolve(root, '..', '.env'), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

let config
try {
  config = loadConfig(process.env, dev ? localDeploymentEnv() : undefined, dev ? undefined : process.argv[2])
} catch (error) {
  console.error(`Gateway configuration error: ${error.message}`)
  process.exit(1)
}

const log = message => console.warn(message)
// One credential (AZURE_CLIENT_ID selects the gateway identity in ACA) serves Table Storage and managed-identity APIs.
const credential = new DefaultAzureCredential()
const assertionCredential = config.clientAuthMode === 'fic'
  ? new ManagedIdentityCredential({ clientId: config.azureClientId })
  : undefined
const store = config.registry.store === 'table'
  ? createTableStore({ endpoint: config.registry.tableEndpoint, credential, log })
  : createFileStore(resolve(config.registry.file))
const registry = createRegistry({
  store,
  ttlMs: config.registry.ttlMs,
  knownMembers: config.registry.knownMembers,
  staticUpstreamSuffix: config.staticUpstreamSuffix,
  log,
})
// The gateway starts even when the first load fails; requests retry after the cache TTL.
registry.listApps().catch(() => {})

let releaseId = process.env.RELEASE_ID
if (!releaseId) {
  try { releaseId = readFileSync(resolve(root, 'release-id.txt'), 'utf8').trim() } catch { /* Local runs have no release ID. */ }
}

const devSessions = createDevSessionStore()
const deployments = config.deployments
  ? (await import('./src/deployment-azure.mjs')).createAzureDeployments(config.deployments, log,
    registry.authoritative.getApp, store.fenceSettings, registry.authoritative.listApps)
  : undefined
// Reuse the durable outbox sweep for post-switch and daily revision cleanup.
const reconcile = () => deployments?.reconcile().catch(() => log('deployment: reconciliation unavailable'))
const deploymentTimer = deployments && setInterval(reconcile, 5 * 60_000)
deploymentTimer?.unref()
reconcile()
const buildTimer = deployments?.submitPendingBuild && setInterval(() => {
  deployments.submitPendingBuild().catch(() => log('deployment: Gateway build submission not confirmed'))
}, 10000)
buildTimer?.unref()
const sessions = createSessionStore({ onDestroy: sessionId => devSessions.revokeSession(sessionId) })
const sweeper = setInterval(() => {
  sessions.sweep()
  devSessions.sweep()
}, 60_000)
sweeper.unref()

const verifyManagementToken = config.management.enabled ? createManagementVerifier(config.management) : undefined
const lookupMember = config.memberGraphEnabled ? createGraphMemberLookup({ credential, tenantId: config.tenantId }) : undefined
const server = createGatewayServer({ config, auth: createAuth(config, { credential, assertionCredential }), sessions, devSessions, registry, deployments, releaseId, verifyManagementToken, lookupMember })
const host = process.env.HOST || (dev ? '127.0.0.1' : '0.0.0.0')
const port = Number(process.env.PORT || (dev ? 8080 : 3000))

server.on('error', () => {
  console.error('Unable to start gateway server. Check HOST and PORT.')
  process.exitCode = 1
})
server.listen(port, host, () => console.log(`Gateway: http://${host}:${port}`))
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    clearInterval(sweeper)
    clearInterval(deploymentTimer)
    clearInterval(buildTimer)
    server.close()
    server.closeAllConnections()
  })
}
