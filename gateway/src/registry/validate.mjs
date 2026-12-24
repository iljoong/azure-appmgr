import { appIconColors, appIcons } from '../app-icons.mjs'
import { validateMembers } from './members.mjs'

const namePattern = /^[a-z0-9][a-z0-9-]{1,30}$/
export const isRegistryName = value => typeof value === 'string' && namePattern.test(value)
const reservedNames = new Set(['auth', 'dev', 'gw', 'api', 'app', 'healthz'])
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]'])

function fail(code, field, message) {
  return Object.assign(new Error(`${field}: ${message}`), { code, field })
}

function parseUrl(value, failWith) {
  if (typeof value !== 'string') throw failWith('must be a URL string')
  let url
  try {
    url = new URL(value)
  } catch {
    throw failWith('must be a valid URL')
  }
  if (url.username || url.password) throw failWith('must not contain credentials')
  if (url.search || url.hash) throw failWith('must not contain query or fragment')
  return url
}

function validateName(value, field, code, reserved) {
  if (!isRegistryName(value)) throw fail(code, field, 'invalid name')
  if (reserved && reservedNames.has(value)) throw fail(code, field, 'reserved name')
  return value
}

function stringArray(value, field) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item === '')) {
    throw fail('INVALID_APP', field, 'must be an array of non-empty strings')
  }
  return [...value]
}

function validateStaticUpstream(value, suffix) {
  if (value === undefined || value === null) return null
  const failWith = message => fail('INVALID_APP', 'staticUpstream', message)
  const url = parseUrl(value, failWith)
  if (url.pathname !== '/') throw failWith('must not contain a path')
  const dotSuffix = suffix && (suffix.startsWith('.') ? suffix : `.${suffix}`)
  const allowed = suffix
    ? url.protocol === 'https:' && url.hostname.endsWith(dotSuffix)
    : url.protocol === 'http:' && loopbackHosts.has(url.hostname)
  if (!allowed) throw failWith('not allowed in this environment')
  return url
}

export function validDeploymentPolicy(policy) {
  return policy != null && Object.keys(policy).length === 2 &&
    ['automatic', 'manual'].includes(policy.provisioning) && typeof policy.autoCleanup === 'boolean'
}

export function validateApp(input, { staticUpstreamSuffix, now = () => new Date() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('INVALID_APP', 'app', 'must be an object')
  const app = validateName(input.app, 'app', 'INVALID_APP', true)
  const displayName = input.displayName ?? app
  if (typeof displayName !== 'string' || displayName === '') throw fail('INVALID_APP', 'displayName', 'must be a non-empty string')
  const description = input.description ?? ''
  if (typeof description !== 'string') throw fail('INVALID_APP', 'description', 'must be a string')
  const { icon = 'auto', iconColor = 'auto' } = input
  if (icon !== 'auto' && (typeof icon !== 'string' || !Object.hasOwn(appIcons, icon))) throw fail('INVALID_APP', 'icon', 'must be a built-in icon or auto')
  if (iconColor !== 'auto' && (typeof iconColor !== 'string' || !Object.hasOwn(appIconColors, iconColor))) throw fail('INVALID_APP', 'iconColor', 'must be a built-in color or auto')
  const enabled = input.enabled ?? true
  if (typeof enabled !== 'boolean') throw fail('INVALID_APP', 'enabled', 'must be a boolean')
  const access = input.access ?? 'all'
  if (access !== 'all' && access !== 'members') throw fail('INVALID_APP', 'access', 'must be all or members')
  const stage = input.stage ?? 'live'
  if (stage !== 'dev' && stage !== 'live') throw fail('INVALID_APP', 'stage', 'must be dev or live')
  const members = validateMembers(input.members)
  const apis = stringArray(input.apis, 'apis')
  const staticUpstream = validateStaticUpstream(input.staticUpstream, staticUpstreamSuffix)
  const updatedAt = input.updatedAt ?? now().toISOString()
  const updatedBy = input.updatedBy ?? ''
  if (typeof updatedAt !== 'string' || typeof updatedBy !== 'string') throw fail('INVALID_APP', 'updatedAt', 'must be a string')
  const record = { app, displayName, description, icon, iconColor, enabled, access, stage, members, apis, staticUpstream, updatedAt, updatedBy }
  if (input.deploymentPolicy !== undefined) {
    if (!validDeploymentPolicy(input.deploymentPolicy)) throw fail('INVALID_APP', 'deploymentPolicy', 'invalid deployment policy')
    record.deploymentPolicy = { ...input.deploymentPolicy }
  }
  if (input.release != null) {
    const release = input.release
    const invalid = field => fail('INVALID_APP', `release.${field}`, 'invalid release')
    if (typeof release !== 'object' || Array.isArray(release)) throw invalid('stageRevision')
    for (const field of ['stageRevision', 'prodRevision', 'previousRevision', 'stageDigest']) {
      if (release[field] != null && (typeof release[field] !== 'string' || !release[field])) throw invalid(field)
    }
    if (release.stageUpstream != null) {
      const target = parseUrl(release.stageUpstream, () => invalid('stageUpstream'))
      const suffix = staticUpstreamSuffix && `.${staticUpstreamSuffix.replace(/^\./, '')}`
      if (target.protocol !== 'https:' || target.port || target.pathname !== '/' ||
          !(target.hostname.startsWith(`${app}.internal.`) || target.hostname.startsWith(`${app}---stage.internal.`)) ||
          (suffix && !target.hostname.endsWith(suffix))) throw invalid('stageUpstream')
    }
    record.release = { ...release }
    if (stage === 'live') {
      const dev = release.development
      if (!dev || typeof dev !== 'object' || Array.isArray(dev) || (dev.app && dev.app !== app)) throw invalid('development')
      record.release.development = validateApp({
        ...dev, app, stage: 'dev', access: 'members', staticUpstream: null, release: undefined, deploymentPolicy: undefined,
        updatedAt: dev.updatedAt ?? updatedAt, updatedBy: dev.updatedBy ?? updatedBy,
      }, { staticUpstreamSuffix, now })
    }
  }
  return record
}

function validateApiUrl(value, field) {
  const failWith = message => fail('INVALID_API', field, message)
  const url = parseUrl(value, failWith)
  const loopbackHttp = url.protocol === 'http:' && loopbackHosts.has(url.hostname)
  if (url.protocol !== 'https:' && !loopbackHttp) throw failWith('must be https or loopback http')
  return url
}

export function validateApi(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('INVALID_API', 'name', 'must be an object')
  const name = validateName(input.name, 'name', 'INVALID_API', false)
  const upstream = validateApiUrl(input.upstream, 'upstream')
  const devUpstream = input.devUpstream === undefined || input.devUpstream === null
    ? null
    : validateApiUrl(input.devUpstream, 'devUpstream')
  if (!Array.isArray(input.scopes) || input.scopes.length === 0
    || input.scopes.some(scope => typeof scope !== 'string' || scope === '' || /\s/.test(scope))) {
    throw fail('INVALID_API', 'scopes', 'must be a non-empty array of strings without whitespace')
  }
  const auth = validateApiAuth(input.auth)
  const operations = validateOperations(input.operations)
  const { allowDevAttach = false } = input
  if (typeof allowDevAttach !== 'boolean' || (allowDevAttach && (auth !== 'managed-identity' || !operations))) {
    throw fail('INVALID_API', 'allowDevAttach', 'requires a boolean and, when enabled, managed identity with explicit operations')
  }
  return { name, upstream, devUpstream, scopes: [...input.scopes], auth, operations, ...(allowDevAttach && { allowDevAttach }) }
}

const apiAuthModes = new Set(['user', 'managed-identity'])
const operationPattern = /^(GET|POST|PUT|PATCH|DELETE) \/[^\s?#]*$/

function validateApiAuth(value) {
  if (value === undefined || value === null) return 'user'
  if (!apiAuthModes.has(value)) throw fail('INVALID_API', 'auth', 'must be user or managed-identity')
  return value
}

// null means every method and path is allowed, matching records created before this field existed.
function validateOperations(value) {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.length === 0
    || value.some(item => typeof item !== 'string' || !operationPattern.test(item))) {
    throw fail('INVALID_API', 'operations', 'must be null or a non-empty array of "METHOD /path" strings')
  }
  return [...new Set(value)]
}
