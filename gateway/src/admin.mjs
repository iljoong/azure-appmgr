import { readFile } from 'node:fs/promises'
import { adminPage } from './admin-page.mjs'
import { fail, handleError, ifMatch, json, methodNotAllowed, pageCsp, readJson, send } from './http.mjs'
import { canDevelop, isAdmin, isManagedApp, serializeApi, serializeApp, serializeStoredApp } from './registry/registry.mjs'
import { guid } from './registry/members.mjs'
import { activeConflict, appFromDeploymentId, canDeactivate, canDeleteDeployment, canDeploy, hasReleaseIdentity, manualDeactivationEnabled, saveAppSettings } from './deployment-api.mjs'

const adminScript = new URL('../public/admin.js', import.meta.url)
const operationErrors = new Set([
  'APP_NOT_AUTHORIZED', 'DEACTIVATION_PENDING', 'DELETE_PENDING', 'DRAIN_TIMEOUT', 'IMAGE_MISMATCH', 'INVALID_PROMOTION',
  'REMOTE_INDETERMINATE', 'REVISION_FAILED', 'REVISION_PROBE_FAILED', 'REVISION_UNAVAILABLE',
  'ROUTE_PROBE_FAILED', 'SETTINGS_CHANGED', 'TARGET_CHANGED', 'UNSAFE_TARGET', 'UNSAFE_TRAFFIC', 'UPSTREAM_CONFLICT',
])
const apiPattern = /^\/gw\/api\/(apps|apis)(?:\/([^/]+))?(\/dev-sessions|\/promote|\/rollback|\/deactivate|\/operations\/([^/]+))?$/

export async function handleAdmin(req, res, pathname, { caller, registry, deployments, devSessions, formAction, log }) {
  if (!isAdmin(caller.session.user)) return fail(res, 403, 'ADMIN_REQUIRED')
  const actor = caller.session.user.username
  const audit = (action, target, details) => log(JSON.stringify({ audit: 'registry', actor, action, target, ...details }))
  const membersFor = (input, existing) => registry.reconcileMembers(input, existing, caller.session.user)

  if (pathname === '/gw/admin' || pathname === '/gw/admin.js') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD')
    const page = pathname === '/gw/admin'
    const body = page ? adminPage(caller.session.user) : await readFile(adminScript)
    const headers = page
      ? { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': pageCsp(formAction), 'Referrer-Policy': 'no-referrer' }
      : { 'Content-Type': 'text/javascript; charset=utf-8' }
    return send(res, 200, req.method === 'HEAD' ? undefined : body, headers)
  }

  const match = apiPattern.exec(pathname)
  if (!match) return fail(res, 404, 'NOT_FOUND')
  const isApps = match[1] === 'apps'
  let name
  try {
    name = match[2] === undefined ? undefined : decodeURIComponent(match[2])
  } catch {
    return fail(res, 404, 'NOT_FOUND')
  }
  const registryPolicy = deployments?.policySource === 'registry'
  const canDeleteManaged = app => guid.test(caller.session.user.oid) && canDeleteDeployment(deployments, app)
  const canEnableCleanup = app => canDeploy(deployments, app.app, app) &&
    (deployments.manualDeactivate === true ||
      (app.deploymentPolicy.provisioning === 'manual' && app.release?.cleanupAuthorized === true))
  const serialize = isApps ? app => {
    const result = serializeApp(app)
    if (isManagedApp(app, deployments)) {
      const { prodRevision, stageRevision, previousRevision } = app.release ?? {}
      result.managed = true
      if (registryPolicy && app.deploymentPolicy) {
        result.deploymentPolicy = app.deploymentPolicy
        result.routingMode = app.release?.routing?.mode ?? 'legacy'
        result.canEnableCleanup = canEnableCleanup(app)
      }
      result.revisions = { prodRevision, stageRevision, previousRevision: app.release?.historyId ? previousRevision : null,
        allowed: canDeploy(deployments, app.app, app), deleteAllowed: canDeleteManaged(app) }
    }
    return result
  } : serializeApi

  try {
    if (match[3] === '/dev-sessions') {
      if (!isApps) return fail(res, 404, 'NOT_FOUND')
      if (req.method === 'GET') return json(res, 200, ((await devSessions?.list(name)) ?? []).map(({ username, createdAt, expiresAt }) => ({ username, createdAt, expiresAt })))
      if (req.method !== 'DELETE') return methodNotAllowed(res, 'GET, DELETE')
      await devSessions?.revokeApp(name)
      audit('revoke-dev-sessions', name)
      return send(res, 204)
    }

    if (match[4]) {
      if (!isApps || !deployments || appFromDeploymentId(match[4]) !== name) return fail(res, 404, 'NOT_FOUND')
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      const row = await deployments.get(name, match[4])
      if (!row || !['promote', 'rollback', 'delete', 'deactivate', 'cleanup'].includes(row.operation)) return fail(res, 404, 'NOT_FOUND')
      const { deploymentId, operation, status, errorCode } = row
      const result = { deploymentId, operation, status }
      if (status === 'failed' || status === 'needsOperator')
        result.error = operationErrors.has(errorCode) ? errorCode : 'DEPLOYMENT_FAILED'
      return json(res, 200, result, { 'Cache-Control': 'private, no-store' })
    }
    if (['/promote', '/rollback', '/deactivate'].includes(match[3])) {
      if (!isApps) return fail(res, 404, 'NOT_FOUND')
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
      const body = await readJson(req)
      const existing = await registry.authoritative.getApp(name)
      if (!existing) return fail(res, 404, 'NOT_FOUND')
      const managed = isManagedApp(existing, deployments)
      if (!managed && match[3] !== '/promote') return fail(res, 404, 'NOT_FOUND')
      if (!managed && existing.stage === 'live') return fail(res, 409, 'ALREADY_LIVE')
      const etag = ifMatch(req)
      if (!etag) return fail(res, 428, 'PRECONDITION_REQUIRED')
      if (etag !== existing.etag) return fail(res, 412, 'RECORD_MODIFIED')
      if (managed) {
        const operation = match[3].slice(1)
        const requesterOid = caller.session.user.oid
        if (!canDeploy(deployments, name, existing) || !guid.test(requesterOid)) return fail(res, 403, 'DEPLOYMENT_DISABLED')
        const release = existing.release
        if (operation === 'deactivate') {
          if (!manualDeactivationEnabled(deployments, name, existing)) return fail(res, 403, 'DEPLOYMENT_DISABLED')
          const { revisions } = body
          if (Object.keys(body).length !== 1 || !Array.isArray(revisions) || !revisions.length ||
              new Set(revisions).size !== revisions.length || revisions.some(target => typeof target !== 'string' ||
                !target.startsWith(`${name}--`) || !/^[a-z0-9][a-z0-9-]*$/.test(target.slice(name.length + 2))))
            return fail(res, 400, 'INVALID_REVISIONS')
          const targetsJson = JSON.stringify(revisions)
          if (revisions.length > 50 || targetsJson.length > 32000) return fail(res, 413, 'BODY_TOO_LARGE')
          if (!hasReleaseIdentity(release) ||
              !canDeactivate(await deployments.revisions(name, release.generation), revisions))
            return fail(res, 409, 'REVISION_MISMATCH')
          const accepted = await deployments.transition({ app: name, operation, appEtag: etag, requesterOid,
            generation: release.generation, targetsJson })
          audit(operation, name)
          return json(res, 202, accepted)
        }
        const targetRevision = operation === 'promote' ? release?.stageRevision : release?.previousRevision
        if (!targetRevision || targetRevision === release.prodRevision) return fail(res, 409, 'REVISION_UNAVAILABLE')
        if (body.revision !== targetRevision) return fail(res, 412, 'RECORD_MODIFIED')
        if (operation === 'rollback' && !release.historyId) return fail(res, 409, 'HISTORY_MISSING')
        let promotionJson
        if (existing.stage === 'dev') {
          if (operation !== 'promote' || !['all', 'members'].includes(body.access)) return fail(res, 400, 'INVALID_APP', { field: 'access' })
          if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return fail(res, 400, 'INVALID_APP', { field: 'enabled' })
          const members = body.access === 'members' ? await membersFor(body.members ?? [], []) : []
          promotionJson = JSON.stringify({ access: body.access, members, enabled: body.enabled ?? true })
        }
        const accepted = await deployments.transition({ app: name, operation, appEtag: etag, targetRevision, requesterOid, promotionJson,
          generation: release.generation ?? release.resourceId })
        audit(operation, name)
        return json(res, 202, accepted)
      }
      if (body.access === undefined) return fail(res, 400, 'INVALID_APP', { field: 'access' })
      const base = serializeStoredApp(existing)
      delete base.etag
      const members = await membersFor(body.members, existing.members)
      const record = await saveAppSettings(deployments, existing, etag, () =>
        registry.updateApp({ ...base, stage: 'live', access: body.access, members, enabled: body.enabled ?? true }, actor, etag))
      audit('promote-app', name)
      await devSessions?.revokeWhere(name, user => !canDevelop(record, user))
      return json(res, 200, serializeApp(record), { ETag: record.etag })
    }

    if (name === undefined) {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      const records = (await (isApps ? registry.authoritative.listApps() : registry.listApis())).map(serialize)
      if (isApps && deployments?.activities) {
        const states = await deployments.activities().catch(() => null)
        for (const record of records) record.activity = states ? states.get(record.app) : { kind: 'unavailable' }
      }
      return json(res, 200, records)
    }

    if (req.method === 'GET') {
      const record = await (isApps ? registry.authoritative.getApp(name) : registry.getApi(name))
      return record ? json(res, 200, serialize(record), { ETag: record.etag }) : fail(res, 404, 'NOT_FOUND')
    }

    if (req.method === 'PUT') {
      const body = await readJson(req)
      const key = isApps ? 'app' : 'name'
      if (body[key] !== undefined && body[key] !== name) return fail(res, 400, 'NAME_MISMATCH', { field: key })
      const input = { ...body, [key]: name }
      const existing = await (isApps ? registry.authoritative.getApp(name) : registry.getApi(name))
      const etag = ifMatch(req)
      if (!existing && etag) return fail(res, 412, 'RECORD_MODIFIED')
      if (existing && !etag) return fail(res, 428, 'PRECONDITION_REQUIRED')
      if (!isApps) {
        const record = await (existing ? registry.updateApi(input, etag) : registry.createApi(input))
        audit('put-api', name)
        return json(res, 200, serializeApi(record), { ETag: record.etag })
      }
      if (existing && etag !== existing.etag) return fail(res, 412, 'RECORD_MODIFIED')
      if (Object.hasOwn(body, 'release')) return fail(res, 400, 'INVALID_APP', { field: 'release' })
      if (!existing && name.endsWith('-stage')) return fail(res, 409, 'APP_EXISTS')
      const managed = isManagedApp(existing, deployments) || (!registryPolicy && deployments?.managedApps?.has(name))
      const previous = existing?.deploymentPolicy
      const editingPolicy = Object.hasOwn(body, 'deploymentPolicy')
      const policyOnly = editingPolicy && Object.keys(body).every(field => ['app', 'deploymentPolicy'].includes(field))
      if (editingPolicy) {
        const patch = body.deploymentPolicy
        if (!registryPolicy || !managed || !previous || typeof patch?.autoCleanup !== 'boolean' || Object.keys(patch).length !== 1)
          return fail(res, 400, 'INVALID_APP', { field: 'deploymentPolicy' })
        if (patch.autoCleanup && !previous.autoCleanup && !canEnableCleanup(existing)) return fail(res, 403, 'DEPLOYMENT_DISABLED')
        if (policyOnly) Object.assign(input, serializeStoredApp(existing))
        input.deploymentPolicy = { ...previous, autoCleanup: patch.autoCleanup }
      } else if (previous) input.deploymentPolicy = previous
      if (managed) {
        if (await deployments?.blocked?.(name)) return activeConflict(res, deployments, name)
        if (!existing || (input.staticUpstream ?? null) !== (existing.staticUpstream?.href ?? null)) return fail(res, 409, 'MANAGED_APP')
        input.release = existing.release
      }
      if (!policyOnly) input.members = await membersFor(body.members, existing?.members)
      const { icon = existing?.icon, iconColor = existing?.iconColor } = input
      input.icon = icon
      input.iconColor = iconColor
      input.stage = existing?.stage ?? 'live'
      const save = () => existing ? registry.updateApp(input, actor, etag) : registry.createApp(input, actor)
      const record = await saveAppSettings(deployments, existing, etag, save)
      audit('put-app', name, editingPolicy && previous.autoCleanup !== input.deploymentPolicy.autoCleanup
        ? { previousAutoCleanup: previous.autoCleanup, autoCleanup: input.deploymentPolicy.autoCleanup } : undefined)
      await devSessions?.revokeWhere(name, user => !canDevelop(record, user))
      return json(res, 200, serialize(record), { ETag: record.etag })
    }

    if (req.method === 'DELETE') {
      const etag = ifMatch(req)
      if (!etag) return fail(res, 428, 'PRECONDITION_REQUIRED')
      if (isApps) {
        const existing = await registry.authoritative.getApp(name)
        if (isManagedApp(existing, deployments)) {
          if (!canDeleteManaged(existing)) return fail(res, 409, 'MANAGED_APP')
          if (existing.etag !== etag) return fail(res, 412, 'RECORD_MODIFIED')
          const requesterOid = caller.session.user.oid
          const { generation } = existing.release
          if (!req.headers['content-type'] || (await readJson(req)).confirm !== name) return fail(res, 409, 'MANAGED_APP')
          const accepted = await deployments.transition({ app: name, operation: 'delete', appEtag: etag, generation, requesterOid })
          await devSessions?.revokeApp(name)
          audit('delete-managed-app', name)
          return json(res, 202, accepted)
        }
        await saveAppSettings(deployments, existing, etag, () => registry.deleteApp(name, etag))
        audit('delete-app', name)
        await devSessions?.revokeApp(name)
      } else {
        await registry.deleteApi(name, etag)
        audit('delete-api', name)
      }
      return send(res, 204)
    }
    return methodNotAllowed(res, 'GET, PUT, DELETE')
  } catch (error) {
    if (isApps && name && error?.expose && error.code === 'DEPLOYMENT_ACTIVE') return activeConflict(res, deployments, name)
    return handleError(res, error)
  }
}
