import { fail, handleError, json, methodNotAllowed, readJson } from './http.mjs'
import { guid, matchesOid } from './registry/members.mjs'
import { canManageDevApp, isAdmin, isManagedApp, projectDevelopment } from './registry/registry.mjs'
import { isRegistryName, validDeploymentPolicy } from './registry/validate.mjs'

const knownStates = new Set(['awaitingUpload', 'expired', 'queued', 'building', 'deploying', 'verifying', 'linking', 'succeeded', 'failed', 'needsOperator'])
const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/

export function manuallyProvisioned(deployments, name, current) {
  return deployments.policySource === 'registry'
    ? current?.deploymentPolicy?.provisioning === 'manual'
    : deployments.managedApps?.has(name) === true
}

export function canDeploy(deployments, name, current) {
  if (deployments?.policySource === 'registry') {
    if (!current || current.app !== name || (!current.release && (current.stage !== 'dev' || current.staticUpstream))) return false
    if ((current.release || current.deploymentPolicy !== undefined) && !validDeploymentPolicy(current.deploymentPolicy)) return false
  }
  return deployments?.acaVerified === true && isRegistryName(name) && /^[a-z]/.test(name) &&
    !name.includes('--') && !name.endsWith('-') && !name.endsWith('-stage') &&
    name !== 'ikgw-build-input' && name !== 'bootstrap' && !deployments.reservedApps?.has(name) &&
    (manuallyProvisioned(deployments, name, current) || deployments.autoPrepare === true)
}

export function firstAutomaticDeployment(deployments, current) {
  return deployments.autoPrepare === true && !manuallyProvisioned(deployments, current.app, current) && !current.release
}

export async function deploymentTargetValid(current, getApp) {
  return typeof current.etag === 'string' && !!current.etag.trim() && current.etag.trim() !== '*' &&
    !!(current.release || !current.staticUpstream) && !await getApp(`${current.app}-stage`)
}

export async function saveAppSettings(deployments, current, etag, write) {
  const protect = current && (isManagedApp(current, deployments) ||
    (current.stage === 'dev' && canDeploy(deployments, current.app, current)))
  if (protect && deployments?.policySource === 'registry') {
    if (current.release && !validDeploymentPolicy(current.deploymentPolicy))
      throw Object.assign(Error(), { expose: true, status: 409, code: 'APP_MIGRATION_REQUIRED' })
    if (!deployments.saveSettings) throw Object.assign(Error(), { expose: true, status: 503, code: 'DEPLOYMENT_UNAVAILABLE' })
  }
  if (!protect || !deployments?.saveSettings) return write()
  return deployments.saveSettings(current.app, etag, write)
}

export function canDeleteDeployment(deployments, current) {
  return canDeploy(deployments, current.app, current) && hasReleaseIdentity(current.release) &&
    (manuallyProvisioned(deployments, current.app, current) || deployments.autoDelete === true)
}

export function manualDeactivationEnabled(deployments, name, current) {
  const listed = deployments?.policySource === 'registry'
    ? manuallyProvisioned(deployments, name, current) && current.release?.cleanupAuthorized === true &&
      current.deploymentPolicy.autoCleanup === true
    : deployments?.cleanupApps?.has(name) === true
  return canDeploy(deployments, name, current) && (listed ||
    (deployments.autoPrepare === true && deployments.manualDeactivate === true))
}

export function automaticCleanupEnabled(deployments, current) {
  return current?.deploymentPolicy?.autoCleanup === true && hasReleaseIdentity(current.release) &&
    manualDeactivationEnabled(deployments, current.app, current)
}

export function hasReleaseIdentity(release) {
  return [release?.generation, release?.change, release?.resourceId].every(value => typeof value === 'string' && value.trim())
}

export function canDeactivate(snapshot, targets) {
  if (snapshot.status !== 'ready') return false
  const allowed = new Set(snapshot.items.filter(item => item.active === true && item.canDeactivate === true && !item.protectedReason)
    .map(item => item.name))
  return targets.every(name => allowed.has(name))
}

export function appFromDeploymentId(id) {
  const [app, uuid, extra] = id.split('.')
  return isRegistryName(app) && guid.test(uuid) && extra === undefined ? app : undefined
}

export function deploymentRoute(method, pathname) {
  const write = /^\/gw\/api\/dev\/apps\/([^/]+)\/deployments(?:\/([^/]+)\/(complete|source))?$/.exec(pathname)
  const read = /^\/gw\/api\/dev\/deployments\/([^/]+)(\/logs)?$/.exec(pathname)
  if (!write && !read) return
  const deploymentId = write ? write[2] : read[1]
  const name = write ? write[1] : appFromDeploymentId(deploymentId)
  const valid = isRegistryName(name) && (!deploymentId || appFromDeploymentId(deploymentId) === name)
  const allow = write?.[3] === 'source' ? 'PUT' : write ? 'POST' : 'GET'
  const id = write ? (allow === 'PUT' ? 'upload-source' : deploymentId ? 'complete-deployment' : 'start-deployment') : (read[2] ? 'deployment-logs' : 'get-deployment')
  return { deployment: true, id: method === allow ? id : 'method-not-allowed', name: valid ? name : undefined, deploymentId, allow }
}

function publicStatus(row) {
  const { deploymentId, status } = row
  if (!knownStates.has(status)) throw new Error('Invalid stored status')
  const result = { deploymentId, status }
  if (/^sha256:[0-9a-f]{64}$/.test(row.digest)) result.digest = row.digest
  if (status === 'succeeded') {
    result.previewUrl = `/app/${row.app}-stage/`
    if (row.appPath === `/app/${row.app}/`) result.appPath = row.appPath
  }
  if (status === 'failed' || status === 'needsOperator') {
    result.error = /^[A-Z][A-Z0-9_]{1,63}$/.test(row.errorCode) ? row.errorCode : (status === 'failed' ? 'DEPLOYMENT_FAILED' : 'OPERATOR_REQUIRED')
  }
  return result
}

export async function activeConflict(res, deployments, name) {
  let activity
  try { activity = await deployments?.activity?.(name) } catch { /* Keep the original conflict on lookup failure. */ }
  return fail(res, 409, 'DEPLOYMENT_ACTIVE', { activity })
}

export async function handleDeployment(req, res, route, { user, registry, deployments }) {
  const { name, id, deploymentId } = route
  if (!deployments || !name || !guid.test(user.oid)) return fail(res, 404, 'NOT_FOUND')
  try {
    const current = await registry.authoritative.getApp(name)
    const allowed = canDeploy(deployments, name, current)
    if (!allowed && id !== 'start-deployment') return fail(res, 404, 'NOT_FOUND')
    const app = current && projectDevelopment(current)
    if (!app || !canManageDevApp(app, user, { oidOnly: true }) || !matchesOid(app.members, user.oid)) return fail(res, 404, 'NOT_FOUND')
    if (id === 'method-not-allowed') return methodNotAllowed(res, route.allow)
    const oid = user.oid.toLowerCase()
    const body = async () => req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0 ? readJson(req) : {}
    if (id === 'start-deployment') {
      if (deployments.acaVerified !== true) return fail(res, 503, 'ACA_PRECONDITIONS_UNVERIFIED')
      if (!allowed) return fail(res, 409, 'APP_NOT_AUTHORIZED')
      const etag = req.headers['if-match']
      if (etag !== undefined && etag !== current.etag) return fail(res, 412, 'RECORD_MODIFIED')
      if (await deployments.blocked?.(name)) return activeConflict(res, deployments, name)
      if (!await deploymentTargetValid(current, registry.authoritative.getApp)) return fail(res, 409, 'APP_MIGRATION_REQUIRED')
      const input = await body()
      if (Object.keys(input).some(k => !['commit', 'uploadMode'].includes(k)) ||
          ('uploadMode' in input && !['sas', 'gateway'].includes(input.uploadMode)) ||
          ('commit' in input && !(typeof input.commit === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.commit)))) {
        return fail(res, 400, 'INVALID_DEPLOYMENT')
      }
      return json(res, 201, await deployments.start(name, oid, isAdmin(user), input.commit, input.uploadMode, current.etag,
        firstAutomaticDeployment(deployments, current)))
    }

    const row = await deployments.get(name, deploymentId)
    if (!row || row.operation !== 'deploy' || row.app !== name || row.deploymentId !== deploymentId) return fail(res, 404, 'NOT_FOUND')
    const writing = ['upload-source', 'complete-deployment'].includes(id)
    if (writing && row.requesterOid !== oid) return fail(res, 404, 'NOT_FOUND')
    if (writing && row.appEtag !== current.etag) return fail(res, 412, 'RECORD_MODIFIED')
    if (!await deploymentTargetValid(current, registry.authoritative.getApp) ||
        (writing && (row.autoPrepare === true) !== firstAutomaticDeployment(deployments, current)))
      return writing ? fail(res, 409, 'APP_MIGRATION_REQUIRED') : fail(res, 404, 'NOT_FOUND')
    if (id === 'upload-source') {
      if (req.headers['content-type'] !== 'application/gzip' || req.headers['content-encoding']) return fail(res, 415, 'INVALID_SOURCE_TYPE')
      const abort = new AbortController()
      const disconnected = () => { if (!res.writableEnded) abort.abort() }
      res.once('close', disconnected)
      try {
        await deployments.upload(row, req, req.headers['content-length'], abort.signal)
      } finally { res.off('close', disconnected) }
      return json(res, 201, { deploymentId })
    }
    if (id === 'complete-deployment') {
      if (Object.keys(await body()).length) return fail(res, 400, 'INVALID_DEPLOYMENT')
      const { status } = await deployments.complete(row)
      return json(res, 202, { deploymentId, status })
    }
    if (id === 'get-deployment') return json(res, 200, publicStatus(row))
    const cursors = new URL(req.url, 'http://localhost').searchParams.getAll('cursor')
    if (cursors.length > 1 || (cursors.length && !/^(?:0|[1-9]\d{0,7})$/.test(cursors[0]))) return fail(res, 400, 'INVALID_CURSOR')
    const offset = Number(cursors[0] ?? 0)
    // Whitelist fields, not just event types: Azure error payloads and URLs may contain credentials.
    const events = JSON.parse(row.eventsJson ?? '[]').filter(e => knownStates.has(e?.status) && iso.test(e.at))
      .slice(offset, offset + 50).map(({ at, status }) => ({ at, status }))
    return json(res, 200, { events, nextCursor: String(offset + events.length) })
  } catch (error) {
    if (error?.expose && error.code === 'DEPLOYMENT_ACTIVE') return activeConflict(res, deployments, name)
    if (error?.expose || error?.code === 'REGISTRY_UNAVAILABLE') return handleError(res, error)
    return fail(res, 503, 'DEPLOYMENT_UNAVAILABLE')
  }
}
