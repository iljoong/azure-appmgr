import { guid, validateDirectory } from './registry/members.mjs'

export { guid }
const loopback = ['localhost', '127.0.0.1', '[::1]']

function fail(message) {
  throw new Error(message)
}

function required(env, key) {
  const value = env[key]
  if (typeof value !== 'string' || !value.trim()) fail(`${key} is required.`)
  return value.trim()
}

function httpUrl(value, label, { allowPath = false } = {}) {
  let url
  try { url = new URL(value) } catch { fail(`${label} must be an absolute URL.`) }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.includes(url.hostname))) {
    fail(`${label} must use HTTPS (HTTP is allowed only on loopback).`)
  }
  if (url.username || url.password || url.search || url.hash) fail(`${label} must not contain credentials, a query, or a fragment.`)
  if (!allowPath && url.pathname !== '/') fail(`${label} must not contain a path.`)
  return url
}

function parsePort(text) {
  if (!/^\d{1,5}$/.test(text)) fail('GATEWAY_DEV_PORTS must contain ports or ranges.')
  const port = Number(text)
  if (port < 1 || port > 65535) fail('GATEWAY_DEV_PORTS ports must be 1-65535.')
  return port
}

function parseDevPorts(value) {
  const ports = new Set()
  for (const part of (value?.trim() || '5173-5179').split(',')) {
    const [from, to, extra] = part.trim().split('-')
    if (extra !== undefined) fail('GATEWAY_DEV_PORTS has an invalid range.')
    const start = parsePort(from)
    const end = to === undefined ? start : parsePort(to)
    if (end < start) fail('GATEWAY_DEV_PORTS has a descending range.')
    for (let port = start; port <= end; port++) ports.add(port)
  }
  return ports
}

function parseTtlMs(value) {
  if (value === undefined || !value.trim()) return 30_000
  if (!/^\d+$/.test(value.trim())) fail('REGISTRY_CACHE_TTL_SECONDS must be a non-negative integer.')
  return Number(value.trim()) * 1000
}

function parseRegistry(env) {
  const store = required(env, 'REGISTRY_STORE')
  const ttlMs = parseTtlMs(env.REGISTRY_CACHE_TTL_SECONDS)
  if (store === 'file') return { store, file: required(env, 'REGISTRY_FILE'), ttlMs }
  if (store === 'table') {
    const endpoint = httpUrl(required(env, 'REGISTRY_TABLE_ENDPOINT'), 'REGISTRY_TABLE_ENDPOINT')
    if (endpoint.protocol !== 'https:') fail('REGISTRY_TABLE_ENDPOINT must use HTTPS.')
    return { store, tableEndpoint: endpoint.origin, ttlMs }
  }
  return fail('REGISTRY_STORE must be table or file.')
}

function parseSuffix(value) {
  if (value === undefined || !value.trim()) return undefined
  const suffix = value.trim()
  if (!/^\.[a-z0-9][a-z0-9.-]*$/i.test(suffix)) fail('GATEWAY_STATIC_UPSTREAM_SUFFIX must start with a dot.')
  return suffix
}

function parseAppDeploy(env, deploymentEnv) {
  const setting = key => env[key]?.trim() || deploymentEnv[key]?.trim() || ''
  const localGroup = deploymentEnv.RESOURCE_GROUP_NAME?.trim() || deploymentEnv.RESOURCE_GROUP?.trim()
  const platform = env.RESOURCE_GROUP_NAME?.trim() || env.RESOURCE_GROUP?.trim() || localGroup || ''
  const localPrefix = localGroup === platform ? deploymentEnv.PREFIX?.trim() : ''
  const resourceGroup = (env.APPS_RESOURCE_GROUP ?? (localGroup === platform ? deploymentEnv.APPS_RESOURCE_GROUP : ''))?.trim() || platform
  if (resourceGroup && (!/^[\w().-]{1,90}$/.test(resourceGroup) || resourceGroup.endsWith('.'))) fail('Invalid APPS_RESOURCE_GROUP.')
  const separate = resourceGroup !== platform
  const prefix = env.PREFIX?.trim() || localPrefix
  return {
    resourceGroup,
    ...(separate && { environmentResourceGroup: platform }),
    environmentName: setting('ACA_ENVIRONMENT_NAME'),
    registryName: setting('CONTAINER_REGISTRY_NAME'),
    pullIdentityId: setting('APP_PULL_IDENTITY_ID') || (prefix && resourceGroup ? `${prefix}-acr-pull-mi` : ''),
    pullIdentityResourceGroup: setting('APP_PULL_IDENTITY_RESOURCE_GROUP') || (separate ? platform : ''),
    workloadProfileName: setting('APP_WORKLOAD_PROFILE_NAME'),
  }
}

function parseManagement(env) {
  const flag = env.MANAGEMENT_API_ENABLED?.trim() || 'false'
  if (flag === 'false') return { enabled: false }
  if (flag !== 'true') fail('MANAGEMENT_API_ENABLED must be true or false.')
  const id = key => {
    const value = required(env, key)
    if (!guid.test(value)) fail(`${key} must be a GUID.`)
    return value.toLowerCase()
  }
  const tenantId = id('ENTRA_TENANT_ID')
  const apiClientId = id('ENTRA_CLIENT_ID')
  const cliClientId = id('MANAGEMENT_CLI_CLIENT_ID')
  if (apiClientId === cliClientId) fail('ENTRA_CLIENT_ID and MANAGEMENT_CLI_CLIENT_ID must be distinct.')
  if (env.MANAGEMENT_API_CLIENT_ID?.trim() && env.MANAGEMENT_API_CLIENT_ID.trim().toLowerCase() !== apiClientId) {
    fail('Remove the legacy MANAGEMENT_API_CLIENT_ID when switching management authentication to ENTRA_CLIENT_ID.')
  }
  return { enabled: true, tenantId, apiClientId, cliClientId }
}

function parseDeployments(env, registry, platformNames) {
  const policySource = env.DEPLOYMENT_POLICY_SOURCE?.trim() || 'registry'
  if (!['env', 'registry'].includes(policySource)) fail('Invalid DEPLOYMENT_POLICY_SOURCE.')
  const flag = env.DEPLOYMENTS_ENABLED?.trim() || 'false'
  if (flag === 'false') return
  if (flag !== 'true') fail('DEPLOYMENTS_ENABLED must be true or false.')
  if (registry.store !== 'table') fail('REGISTRY_STORE must be table for deployments.')
  const clientId = required(env, 'AZURE_CLIENT_ID')
  if (!guid.test(clientId)) fail('AZURE_CLIENT_ID must be a GUID for deployments.')
  const endpoint = key => {
    const url = httpUrl(required(env, key), key, { allowPath: true })
    if (url.protocol !== 'https:' || !/^\/[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\/?$/.test(url.pathname)) {
      fail(`${key} must name one HTTPS storage container or queue.`)
    }
    return url.href.replace(/\/$/, '')
  }
  const queueUrl = endpoint('DEPLOYMENT_QUEUE_URL')
  const queueName = new URL(queueUrl).pathname.slice(1)
  const tableName = env.DEPLOYMENT_TABLE_NAME ?? 'deployments'
  if (tableName !== 'deployments' || queueName.startsWith('relay-')) {
    const probe = /^relay([a-f0-9]{12})$/.exec(tableName)
    if (!probe || queueName !== `relay-${probe[1]}`) fail('DEPLOYMENT_TABLE_NAME must match the isolated relay queue.')
  }
  const task = env.DEPLOYMENT_ACR_TASK_ID, location = env.DEPLOYMENT_ACR_LOCATION
  if ((task || location) && (!/^\/subscriptions\/[a-f0-9-]{36}\/resourceGroups\/[\w().-]+\/providers\/Microsoft\.ContainerRegistry\/registries\/[a-z0-9]{5,50}\/tasks\/[\w-]+$/i.test(task) ||
    !location || !/^[a-z0-9]+$/.test(location))) fail('Invalid Gateway build Task or location.')
  const managed = policySource === 'env' && env.DEPLOYMENT_MANAGED_APPS?.trim()
  const names = managed ? managed.split(',').map(name => name.trim()) : []
  if (names.some(name => !/^[a-z](?![a-z0-9-]*--)[a-z0-9-]{0,29}[a-z0-9]$/.test(name) ||
    name.endsWith('-stage') || name === 'ikgw-build-input')) fail('Invalid DEPLOYMENT_MANAGED_APPS.')
  const acaVerified = env.DEPLOYMENT_ACA_TAGS_VERIFIED === 'true' && env.DEPLOYMENT_SINGLE_WRITER_VERIFIED === 'true'
  // Keep managed names protected from legacy edits even when operations are disabled.
  const managedApps = new Set(names)
  const automatic = env.DEPLOYMENT_AUTO_PREPARE?.trim() || 'true'
  if (!['false', 'true'].includes(automatic)) fail('Invalid DEPLOYMENT_AUTO_PREPARE.')
  const autoPrepare = automatic === 'true'
  const deletion = env.DEPLOYMENT_AUTO_DELETE?.trim() || 'false'
  if (!['false', 'true'].includes(deletion)) fail('Invalid DEPLOYMENT_AUTO_DELETE.')
  const autoDelete = deletion === 'true'
  if (autoDelete && !autoPrepare) fail('DEPLOYMENT_AUTO_DELETE requires DEPLOYMENT_AUTO_PREPARE.')
  const manual = env.DEPLOYMENT_MANUAL_DEACTIVATE?.trim() || String(autoPrepare && acaVerified)
  if (!['false', 'true'].includes(manual)) fail('Invalid DEPLOYMENT_MANUAL_DEACTIVATE.')
  const manualDeactivate = manual === 'true'
  if (manualDeactivate && (!autoPrepare || !acaVerified))
    fail('DEPLOYMENT_MANUAL_DEACTIVATE requires DEPLOYMENT_AUTO_PREPARE, DEPLOYMENT_ACA_TAGS_VERIFIED and DEPLOYMENT_SINGLE_WRITER_VERIFIED.')
  const reserved = platformNames?.trim()
  if (autoPrepare && !reserved) fail('Automatic preparation requires platform names from the Worker deployment.')
  const reservedApps = new Set(['bootstrap', 'ikgw-build-input', ...(reserved ? reserved.split(',').map(name => name.trim()) : [])])
  for (const name of reservedApps) {
    if (!/^[a-z0-9][a-z0-9._/-]*$/.test(name) || managedApps.has(name)) fail('Invalid or conflicting platform names.')
  }
  const cleanup = policySource === 'env' && env.DEPLOYMENT_CLEANUP_APPS?.trim()
  const cleanupApps = new Set(cleanup ? cleanup.split(',').map(name => name.trim()) : [])
  for (const name of cleanupApps) if (!managedApps.has(name)) fail('Invalid DEPLOYMENT_CLEANUP_APPS.')
  if (acaVerified && (policySource === 'registry' || managedApps.size || autoPrepare) && !task) fail('Managed deployments require a fixed Gateway build Task.')
  return { tableEndpoint: registry.tableEndpoint, tableName, clientId, queueUrl, task, location, policySource, managedApps, cleanupApps, acaVerified, autoPrepare, autoDelete, reservedApps,
    manualDeactivate, containerUrl: endpoint('DEPLOYMENT_UPLOAD_CONTAINER_URL') }
}

function clientAuthentication(env) {
  const clientAuthMode = env.ENTRA_CLIENT_AUTH_MODE === undefined ? 'fic' : required(env, 'ENTRA_CLIENT_AUTH_MODE')
  if (clientAuthMode === 'secret') return { clientAuthMode, clientSecret: required(env, 'ENTRA_CLIENT_SECRET') }
  if (clientAuthMode !== 'fic') fail('ENTRA_CLIENT_AUTH_MODE must be fic or secret.')
  const azureClientId = required(env, 'AZURE_CLIENT_ID')
  if (!guid.test(azureClientId)) fail('AZURE_CLIENT_ID must be a GUID for FIC.')
  return { clientAuthMode, azureClientId }
}

export function loadConfig(env, deploymentEnv = {}, platformNames) {
  const publicOrigin = httpUrl(required(env, 'GATEWAY_PUBLIC_ORIGIN'), 'GATEWAY_PUBLIC_ORIGIN')
  const tenantId = required(env, 'ENTRA_TENANT_ID')
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(tenantId)) fail('ENTRA_TENANT_ID is invalid.')
  const clientId = required(env, 'ENTRA_CLIENT_ID')
  const authentication = clientAuthentication(env)
  const registry = parseRegistry(env)
  const memberGraphFlag = env.REGISTRY_MEMBER_GRAPH_ENABLED?.trim() || 'false'
  if (!['true', 'false'].includes(memberGraphFlag)) fail('REGISTRY_MEMBER_GRAPH_ENABLED must be true or false.')
  if (memberGraphFlag === 'true' && !guid.test(tenantId)) fail('ENTRA_TENANT_ID must be a GUID for member Graph lookup.')
  if (env.REGISTRY_MEMBER_DIRECTORY?.trim()) {
    try { registry.knownMembers = validateDirectory(JSON.parse(env.REGISTRY_MEMBER_DIRECTORY)) }
    catch { fail('REGISTRY_MEMBER_DIRECTORY must be a JSON array of unique verified {oid, upn} pairs.') }
  }
  const staticUpstreamSuffix = parseSuffix(env.GATEWAY_STATIC_UPSTREAM_SUFFIX)
  const devPorts = parseDevPorts(env.GATEWAY_DEV_PORTS)
  return {
    publicOrigin,
    redirectUri: new URL('/auth/callback', publicOrigin).href,
    secureCookies: publicOrigin.protocol === 'https:',
    tenantId,
    clientId,
    ...authentication,
    authority: `https://login.microsoftonline.com/${tenantId}`,
    loginScopes: ['openid', 'profile', 'offline_access'],
    registry,
    deployments: parseDeployments(env, registry, platformNames),
    memberGraphEnabled: memberGraphFlag === 'true',
    management: parseManagement(env),
    ...(staticUpstreamSuffix && { staticUpstreamSuffix }),
    devPorts,
    appDeploy: parseAppDeploy(env, deploymentEnv),
  }
}
