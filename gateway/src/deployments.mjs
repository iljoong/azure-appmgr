import { randomUUID } from 'node:crypto'
import { isRegistryName, validDeploymentPolicy } from './registry/validate.mjs'
import { appFromDeploymentId, automaticCleanupEnabled, canDeactivate, canDeleteDeployment, canDeploy,
  deploymentTargetValid, firstAutomaticDeployment, hasReleaseIdentity, manualDeactivationEnabled } from './deployment-api.mjs'

const minute = 60_000
const day = 24 * 60 * minute
export const maxBytes = 32 * 1024 ** 2
const error = (status, code) => Object.assign(new Error(code), { status, code, expose: true })
const iso = ms => new Date(ms).toISOString()
const conflict = e => [409, 412].includes(e?.statusCode)
const activeStates = ['queued', 'building', 'deploying', 'verifying', 'linking']
const finishedStates = ['succeeded', 'failed', 'expired']
const eventPatch = (row, status, at) => ({ status, updatedAt: at,
  eventsJson: JSON.stringify([...JSON.parse(row.eventsJson), { status, at }]) })
const keys = row => ({ partitionKey: row.app, rowKey: row.deploymentId })
const condition = row => {
  if (!row.etag || row.etag === '*') throw new Error('Missing storage ETag')
  return { etag: row.etag }
}

export function createDeployments({ table, blobs, enqueue, getApp, listApps, fenceSettings, policySource = 'env', managedApps = new Set(), autoPrepare = false,
  acaVerified = false, autoDelete = false, manualDeactivate = false, reservedApps = new Set(),
  cleanupApps = new Set(), cleanup = false, now = Date.now, log = () => {} }) {
  const registryPolicy = policySource === 'registry'
  const policy = { policySource, managedApps, acaVerified, autoPrepare, autoDelete, manualDeactivate, reservedApps, cleanupApps }
  const reserveUpload = app => registryPolicy || (autoPrepare === true && !managedApps.has(app))
  function checkPolicy(row, current) {
    const { app, operation } = row
    if (!canDeploy(policy, app, current) ||
        (operation === 'deploy' && (row.autoPrepare === true) !== firstAutomaticDeployment(policy, current)) ||
        (operation === 'delete' && !canDeleteDeployment(policy, current)) ||
        (operation === 'cleanup' && !automaticCleanupEnabled(policy, current)) ||
        (operation === 'deactivate' && !manualDeactivationEnabled(policy, app, current)))
      throw error(403, 'DEPLOYMENT_DISABLED')
  }
  async function get(app, id) {
    try { return await table.getEntity(app, id) } catch (e) {
      if (e.statusCode === 404 && e.code !== 'TableNotFound') return
      throw e
    }
  }
  async function activity(app, lock) {
    lock ??= await get(app, 'active')
    if (!lock || Date.parse(lock.reservationUntil) <= now()) return
    const id = lock.deploymentId
    const job = typeof id === 'string' && appFromDeploymentId(id) === app ? await get(app, id) : undefined
    const operation = job?.operation ?? lock.operation
    const kind = ['route-revision', 'route-legacy'].includes(lock.action) ? 'routing'
      : lock.action ? 'maintenance'
        : job?.status === 'needsOperator' ? 'needsOperator'
          : ['deploy', 'promote', 'rollback', 'settings', 'delete', 'deactivate', 'refresh', 'cleanup'].includes(operation)
            ? operation : 'unknown'
    const start = Date.parse(job?.createdAt ?? lock.startedAt ?? lock.timestamp)
    return { kind, ...(Number.isFinite(start) && { startedAt: iso(start) }),
      ...(now() - start >= 30 * minute && { longRunning: true }),
      ...(job?.operation === 'deploy' && job.deploymentId === id && { deploymentId: id }) }
  }
  async function expire(row) {
    if (row?.status !== 'awaitingUpload' || Date.parse(row.expiresAt) > now()) return row
    const patch = eventPatch(row, 'expired', iso(now()))
    try {
      await table.updateEntity({ ...keys(row), ...patch }, 'Merge', condition(row))
      return { ...row, ...patch }
    } catch (e) {
      if (conflict(e)) return get(row.app, row.deploymentId)
      throw e
    }
  }
  async function enter(app, abort, route) {
    const id = `request.${randomUUID()}`
    const key = { partitionKey: app, rowKey: id }
    let deadline = now() + 90_000
    await table.createEntity({ ...key, startedAt: iso(now()), leaseUntil: iso(deadline + 30_000),
      ...(route && { routingVersion: route.version, generation: route.generation }),
      ...(route?.revision && { revision: route.revision }),
      ...(route?.assetRevisions?.length && { assetRevisionsJson: JSON.stringify(route.assetRevisions) }) })
    let timer, renewing, stopped = false
    const renew = async () => {
      const row = await get(app, id)
      const next = now() + 90_000
      await table.updateEntity({ ...key, leaseUntil: iso(next + 30_000) }, 'Merge', condition(row))
      deadline = next
    }
    const leave = async () => {
      stopped = true
      clearInterval(timer)
      await renewing
      const row = await get(app, id)
      if (row) await table.deleteEntity(app, id, condition(row))
    }
    try {
      if (!await blocked(app, route) && now() < deadline) {
        timer = setInterval(() => {
          if (now() >= deadline) { clearInterval(timer); abort?.(); return }
          if (!renewing && now() >= deadline - 60_000) {
            renewing = renew().catch(() => { if (!stopped) abort?.() }).finally(() => { renewing = undefined })
          }
        }, 5000)
        timer.unref()
        leave.valid = () => now() < deadline
        return leave
      }
    } catch (e) {
      await leave()
      throw e
    }
    await leave()
    return null
  }
  async function blocked(app, route) {
    const active = await get(app, 'active')
    if (!active) return false
    if (active.reservationUntil) return active.operation === 'delete' && Date.parse(active.reservationUntil) > now()
    if (active.action === 'policy-import') return false
    if (active.action === 'route-revision' || active.action === 'route-legacy') {
      if (route && route.version === active.routingVersion && route.generation === active.generation)
        log(`routing: ${app} ${active.deploymentId} version=${route.version} replica=${process.env.CONTAINER_APP_REPLICA_NAME ?? process.env.HOSTNAME}`)
      return false
    }
    const job = await get(app, active.deploymentId)
    if (!job || job.operation === 'delete') return true
    if (job.status === 'linking') {
      const state = JSON.parse(job.workerStateJson || '{}')
      return !route?.revision || route.mode === 'legacy' || !['deploy', 'promote', 'rollback'].includes(job.operation) ||
        state.routingVersion !== route.version || state.generation !== route.generation
    }
    if (job.status !== 'needsOperator') return false
    const state = JSON.parse(job.workerStateJson || '{}')
    return Boolean(state.switch || state.committing || state.pending === 'switch' || state.pending === 'restore')
  }
  async function acquire(action, reserve = false) {
    const { partitionKey: app, rowKey: deploymentId, operation, generation } = action[1]
    const refreshOnly = operation === 'refresh'
    const lock = { partitionKey: app, rowKey: 'active', deploymentId }
    if (reserve) Object.assign(lock, { operation, reservationUntil: iso(now() + 5 * minute) })
    if (operation === 'settings') lock.appEtag = action[1].appEtag
    for (let attempt = 0; ; attempt++) {
      const current = await get(app, 'active')
      if (operation === 'promote' || operation === 'rollback') {
        const inventory = await get(app, 'revisions')
        if (inventory?.generation === generation && inventory?.status === 'mismatch') throw error(409, 'REVISION_MISMATCH')
      }
      const actions = [['create', lock]]
      if (!reserve) actions.push(action)
      if (current && Date.parse(current.reservationUntil) <= now()) {
        if (current.operation === 'settings') {
          // Expiry alone can't cancel a write already sent to the other table.
          // Older reservations didn't store the reviewed ETag.
          const etag = current.appEtag ?? (await getApp(app))?.etag
          if (etag) await fenceSettings(app, etag, current.deploymentId)
        }
        actions[0] = ['update', lock, 'Replace', condition(current)]
      } else if (current) {
        if (refreshOnly || operation === 'deactivate' || operation === 'cleanup') throw error(409, 'DEPLOYMENT_ACTIVE')
        if (!current.deploymentId || appFromDeploymentId(current.deploymentId) !== app) throw error(409, 'DEPLOYMENT_ACTIVE')
        const job = await get(app, current.deploymentId)
        if (job?.operation === 'refresh' && finishedStates.includes(job.status) && attempt < 2) continue
        if (job?.operation !== 'refresh' || job.status !== 'queued' || job.app !== app ||
            job.deploymentId !== current.deploymentId) throw error(409, 'DEPLOYMENT_ACTIVE')
        // Fence both the old worker's lease renewal and its final snapshot transaction.
        actions[0] = ['update', lock, 'Replace', condition(current)]
        actions.push(['update', { ...keys(job), ...eventPatch(job, 'expired', iso(now())) }, 'Merge', condition(job)])
      }
      try {
        return await table.submitTransaction(actions)
      } catch (e) {
        if (refreshOnly || attempt >= 2 || (!conflict(e) && !(current && e.statusCode === 404))) throw e
      }
    }
  }
  // Reserve the same partition lock before crossing to the registry table.
  // Only its owner can hand it to a queued operation; abandoned reservations expire.
  async function withReservation(row, { run, schedule } = {}) {
    const { app, deploymentId, appEtag, generation } = row
    try { await acquire(['create', { ...keys(row), ...row }], true) }
    catch (e) {
      if (conflict(e)) throw error(409, 'DEPLOYMENT_ACTIVE')
      throw e
    }
    const lock = await get(app, 'active')
    if (lock?.deploymentId !== deploymentId) throw error(409, 'DEPLOYMENT_ACTIVE')
    let handedOff = false, timer, renewing
    try {
      const current = await getApp(app)
      const uploading = row.operation === 'deploy'
      const needsGeneration = !run && !uploading && row.operation !== 'refresh'
      const generationKey = ['promote', 'rollback'].includes(row.operation)
        ? current?.release?.generation ?? current?.release?.resourceId : current?.release?.generation
      if (!current || !appEtag || appEtag === '*' || current.etag !== appEtag ||
          (needsGeneration && (!generation || generationKey !== generation)))
        throw error(412, 'RECORD_MODIFIED')
      if (registryPolicy && run && (current.app !== app || (current.release && !validDeploymentPolicy(current.deploymentPolicy))))
        throw error(409, 'APP_MIGRATION_REQUIRED')
      if (registryPolicy && !run) checkPolicy(row, current)
      if (uploading && (current.app !== app || (!registryPolicy && (row.autoPrepare === true ? current.stage !== 'dev' || current.release : !current.release)) ||
          !await deploymentTargetValid(current, getApp)))
        throw error(409, 'APP_MIGRATION_REQUIRED')
      if (row.operation === 'deactivate') {
        const targets = JSON.parse(row.targetsJson)
        const history = current.release?.assetHistory
        if (!hasReleaseIdentity(current.release) || !canDeactivate(await inventory(app, generation), targets) ||
            (history !== undefined && ['prod', 'stage'].some(role => !Array.isArray(history?.[role]) ||
              history[role].some(entry => !Number.isSafeInteger(entry?.expiresAt) ||
                (entry.expiresAt > now() && targets.includes(entry.revision))))))
          throw error(409, 'REVISION_MISMATCH')
      }
      if (!(Date.parse(lock.reservationUntil) > now())) throw error(409, 'DEPLOYMENT_ACTIVE')
      if (run) {
        const renew = async () => {
          const owner = await get(app, 'active')
          if (owner?.deploymentId !== deploymentId || !(Date.parse(owner.reservationUntil) > now())) {
            clearInterval(timer)
            return
          }
          await table.updateEntity({ partitionKey: app, rowKey: 'active', reservationUntil: iso(now() + 5 * minute) },
            'Merge', condition(owner))
        }
        timer = setInterval(() => {
          renewing ??= renew().catch(() => log('deployment: settings reservation renewal failed'))
            .finally(() => { renewing = undefined })
        }, minute)
        timer.unref()
        return await run()
      }
      await table.submitTransaction([
        ['update', { partitionKey: app, rowKey: 'active', deploymentId,
          ...(uploading && { operation: 'deploy', reservationUntil: row.expiresAt }) }, 'Replace', condition(lock)],
        ['create', { ...keys(row), ...row }],
        ...(schedule ? [schedule] : []),
      ])
      handedOff = true
    } finally {
      if (!handedOff) {
        clearInterval(timer)
        await renewing
        try {
          const owner = timer ? await get(app, 'active') : lock
          if (owner?.deploymentId === deploymentId) await table.deleteEntity(app, 'active', condition(owner))
        } catch (e) {
          if (!conflict(e) && e.statusCode !== 404) log('deployment: reservation release deferred')
        }
      }
    }
  }
  function saveSettings(app, appEtag, run) {
    return withReservation({ app, appEtag, deploymentId: `${app}.${randomUUID()}`, operation: 'settings' }, { run })
  }
  async function transition({ app, requesterOid, operation, targetRevision, appEtag, promotionJson, generation, targetsJson }, schedule) {
    if (operation === 'cleanup' && ((!registryPolicy && !cleanupApps.has(app)) || !schedule)) throw error(403, 'DEPLOYMENT_DISABLED')
    if (!registryPolicy && operation === 'deactivate' && !manualDeactivationEnabled(policy, app)) throw error(403, 'DEPLOYMENT_DISABLED')
    const deploymentId = `${app}.${randomUUID()}`
    const createdAt = iso(now())
    const row = { app, deploymentId, requesterOid, requesterAdmin: !['refresh', 'cleanup'].includes(operation), operation, targetRevision, appEtag,
      ...(operation === 'deactivate' && { targetsJson }),
      ...(generation && { generation }), ...(promotionJson && { promotionJson }), createdAt, ...eventPatch({ eventsJson: '[]' }, 'queued', createdAt) }
    try {
      if (registryPolicy || ['cleanup', 'deactivate', 'delete'].includes(operation)) await withReservation(row, { schedule })
      else await acquire(['create', { ...keys(row), ...row }])
    } catch (e) {
      if (conflict(e)) throw error(409, 'DEPLOYMENT_ACTIVE')
      throw e
    }
    try { await enqueue(deploymentId) } catch { log('deployment: queue send deferred') }
    return { deploymentId, status: row.status }
  }
  async function refresh({ app, requesterOid, appEtag }) {
    try { await transition({ app, requesterOid, appEtag, operation: 'refresh' }) }
    catch (e) {
      if (e.code !== 'DEPLOYMENT_ACTIVE') throw e
      const active = await get(app, 'active')
      if (active && (await get(app, active.deploymentId))?.status === 'needsOperator') throw e
    }
  }
  async function revisions(app, generation) {
    const [active, snapshot] = await Promise.all([get(app, 'active'), inventory(app, generation)])
    if (!active || Date.parse(active.reservationUntil) <= now()) return snapshot
    const job = await get(app, active.deploymentId)
    return { ...snapshot, status: job?.status === 'needsOperator' ? 'blocked' : 'refreshing' }
  }
  async function inventory(app, generation) {
    const snapshot = await get(app, 'revisions')
    if (!snapshot || snapshot.generation !== generation)
      return { status: 'empty', observedAt: null, items: [] }
    const { prefix, count, observedAt } = snapshot
    const items = []
    if (prefix) {
      const filter = `PartitionKey eq '${app}' and RowKey ge '${prefix}' and RowKey lt '${prefix}:'`
      for await (const row of table.listEntities({ queryOptions: { filter } })) {
        if (row.partitionKey === app && row.rowKey.startsWith(prefix)) items[Number(row.rowKey.slice(prefix.length))] = JSON.parse(row.data)
      }
      if (items.length !== count || items.includes(undefined)) {
        if ((await get(app, 'revisions'))?.prefix !== prefix) return { status: 'refreshing', observedAt: null, items: [] }
        return { status: 'error', observedAt: null, items: [] }
      }
    }
    return { status: snapshot.status, observedAt: observedAt ?? null, items }
  }
  async function start(app, requesterOid, requesterAdmin, commit, uploadMode = 'sas', appEtag, firstDeployment = false) {
    const deploymentId = `${app}.${randomUUID()}`
    const blobName = `${deploymentId}.tar.gz`
    const created = now(), expiresAt = iso(created + 10 * minute)
    const row = { app, deploymentId, operation: 'deploy', appEtag, blobName, requesterOid, requesterAdmin, createdAt: iso(created), expiresAt,
      ...eventPatch({ eventsJson: '[]' }, 'awaitingUpload', iso(created)),
      ...(commit && { commit, tagPrefix: `git-${commit.slice(0, 7)}-` }), ...(cleanup && { cleanupPending: true }) }
    const ticket = uploadMode === 'gateway' ? { uploadMode } : { uploadUrl: await blobs.uploadUrl(blobName, created, Date.parse(expiresAt)) }
    if (uploadMode === 'gateway') row.uploadMode = uploadMode
    if (reserveUpload(app)) await withReservation({ ...row, ...(firstDeployment && { autoPrepare: true }) })
    else await table.createEntity({ ...keys(row), ...row })
    return { deploymentId, ...ticket, expiresAt }
  }
  let inFlight = 0
  async function upload(row, chunks, length, signal) {
    const remaining = Date.parse(row.expiresAt) - now()
    if (!(remaining > 0) || row.status === 'expired') throw error(410, 'UPLOAD_EXPIRED')
    if (row.uploadMode !== 'gateway' || row.status !== 'awaitingUpload') throw error(409, 'NOT_AWAITING_RELAY')
    if (Number(length) > maxBytes) throw error(413, 'SOURCE_TOO_LARGE')
    if (inFlight >= 4) throw error(429, 'UPLOAD_BUSY')
    const deadline = AbortSignal.timeout(Math.min(remaining, 10 * minute))
    inFlight++
    try {
      await blobs.upload(row.blobName, chunks, signal ? AbortSignal.any([signal, deadline]) : deadline)
    } catch (e) {
      if (deadline.aborted) throw error(410, 'UPLOAD_EXPIRED')
      if (conflict(e)) throw error(409, 'SOURCE_EXISTS')
      throw e
    } finally { inFlight-- }
  }
  async function complete(input) {
    let row = await expire(input)
    if (!row) throw error(404, 'NOT_FOUND')
    if (row.status === 'expired') throw error(410, 'UPLOAD_EXPIRED')
    if (row.status !== 'awaitingUpload') return row
    let props
    try { props = await blobs.properties(row.blobName) } catch (e) {
      if (e.statusCode === 404 && e.code !== 'ContainerNotFound') throw error(409, 'UPLOAD_MISSING')
      throw e
    }
    if (props.contentLength > maxBytes) throw error(413, 'SOURCE_TOO_LARGE')
    if (props.blobType !== 'BlockBlob' || !Number.isSafeInteger(props.contentLength) || props.contentLength < 1 ||
        typeof props.etag !== 'string' || !props.etag.trim() || props.etag === '*') throw error(400, 'INVALID_SOURCE')
    row = await expire(row)
    if (row?.status !== 'awaitingUpload') {
      if (row?.status === 'expired') throw error(410, 'UPLOAD_EXPIRED')
      if (!row) throw error(404, 'NOT_FOUND')
      return row
    }
    const patch = { ...keys(row), ...eventPatch(row, 'queued', iso(now())), sourceSize: props.contentLength, sourceEtag: props.etag }
    try {
      const queue = ['update', patch, 'Merge', condition(row)]
      if (reserveUpload(row.app)) {
        // Only this upload may convert the expiring reservation into a worker lock.
        const lock = await get(row.app, 'active')
        if (lock?.deploymentId !== row.deploymentId || !(Date.parse(lock.reservationUntil) > now()))
          throw error(409, 'DEPLOYMENT_ACTIVE')
        if (registryPolicy) {
          const current = await getApp(row.app)
          checkPolicy(row, current)
          if (current.etag !== row.appEtag) throw error(412, 'RECORD_MODIFIED')
        }
        await table.submitTransaction([
          ['update', { partitionKey: row.app, rowKey: 'active', deploymentId: row.deploymentId }, 'Replace', condition(lock)],
          queue,
        ])
      } else await acquire(queue)
    } catch (e) {
      if (!conflict(e) && e.code !== 'DEPLOYMENT_ACTIVE') throw e
      const current = await get(row.app, row.deploymentId)
      if (current?.status === 'expired') throw error(410, 'UPLOAD_EXPIRED')
      if (current && current.status !== 'awaitingUpload') return current
      throw error(409, 'DEPLOYMENT_ACTIVE')
    }
    // The durable queued row is the outbox. Never undo acceptance after an ambiguous send.
    try { await enqueue(row.deploymentId) } catch { log('deployment: queue send deferred') }
    return { ...row, ...patch }
  }
  async function reconcileCleanup(app) {
    const [current, last, active] = await Promise.all([getApp(app), get(app, 'cleanup-schedule'), get(app, 'active')])
    if (registryPolicy && !automaticCleanupEnabled(policy, current)) return
    if (active && !(Date.parse(active.reservationUntil) <= now())) return
    const { generation, change, resourceId } = current?.release ?? {}
    if (!generation || !change || !resourceId || !current.etag || current.etag === '*') return
    const daily = last?.generation !== generation || !(Date.parse(last.scheduledAt) > now() - day)
    if (!daily && last.change === change) return
    // Worker commits <deploymentId>/switch before publishing its terminal status.
    // Never trigger from an edit, an unsuccessful operation or cleanup itself.
    const id = change.endsWith('/switch') ? change.slice(0, -7) : ''
    const source = appFromDeploymentId(id) === app && await get(app, id)
    if (source && (source.status !== 'succeeded' || !['deploy', 'promote', 'rollback'].includes(source.operation))) return
    if (!source && !daily) return
    const marker = { partitionKey: app, rowKey: 'cleanup-schedule', generation, change, scheduledAt: iso(now()) }
    const schedule = last ? ['update', marker, 'Replace', condition(last)] : ['create', marker]
    await transition({ app, operation: 'cleanup', requesterOid: 'system', generation, appEtag: current.etag }, schedule)
  }
  let scanning = false, lastScan = now() - 5 * minute
  async function activities(monitor = false) {
    const result = new Map()
    const cutoff = iso(now() - 30 * minute)
    const filter = `RowKey eq 'active' or (status eq 'failed' and updatedAt ge '${cutoff}')`
    const select = ['PartitionKey', 'RowKey', 'deploymentId', 'startedAt', 'Timestamp', 'reservationUntil', 'operation', 'action', 'status', 'updatedAt']
    for await (const row of table.listEntities({ queryOptions: { filter, select } })) {
      const app = row.partitionKey
      if (!isRegistryName(app)) continue
      if (row.rowKey === 'active') {
        const state = await activity(app, row)
        if (state) result.set(app, state)
        if (monitor && (state?.longRunning || state?.kind === 'needsOperator'))
          log(JSON.stringify({ alert: 'deployment', app, ...state }))
      } else if (row.status === 'failed' && row.updatedAt >= cutoff && row.rowKey === row.deploymentId &&
          typeof row.rowKey === 'string' && appFromDeploymentId(row.rowKey) === app) {
        const previous = result.get(app)
        if (!previous || (previous.kind === 'failed' && previous.failedAt < row.updatedAt))
          result.set(app, { kind: 'failed', failedAt: row.updatedAt })
        if (monitor && row.updatedAt >= iso(lastScan))
          log(JSON.stringify({ alert: 'deployment', app, deploymentId: row.deploymentId, kind: 'failed' }))
      }
    }
    return result
  }
  async function reconcile() {
    if (scanning) return
    scanning = true
    try {
      const stale = iso(now() - 5 * minute), cutoff = iso(now() - 30 * day)
      const match = states => states.map(s => `status eq '${s}'`).join(' or ')
      const scanStart = now()
      const filter = `(status eq 'awaitingUpload' and expiresAt le '${iso(now())}') or ` +
        `((${match(activeStates)}) and updatedAt le '${stale}') or ((${match(finishedStates)}) and updatedAt le '${cutoff}') or cleanupPending eq true`
      for await (const row of table.listEntities({ queryOptions: { filter } })) {
        if (row.rowKey !== row.deploymentId || row.app !== row.partitionKey || appFromDeploymentId(row.rowKey ?? '') !== row.app) continue
        try {
          if (row.status === 'awaitingUpload') await expire(row)
          else if (activeStates.includes(row.status) && row.updatedAt <= stale && !(Date.parse(row.leaseUntil) > now())) {
            await enqueue(row.deploymentId)
          }
          else if (row.cleanupPending && (finishedStates.includes(row.status) ||
            (row.status === 'needsOperator' && row.updatedAt <= iso(now() - day)))) {
            if (row.uploadMode !== 'gateway' && !(Date.parse(row.expiresAt) <= now())) continue
            if (row.blobName !== `${row.deploymentId}.tar.gz`) continue
            try {
              const etag = row.sourceEtag ?? (await blobs.properties(row.blobName)).etag
              if (!etag || etag === '*') continue
              await blobs.remove(row.blobName, etag)
            } catch (e) { if (e.statusCode !== 404) throw e }
            await table.updateEntity({ ...keys(row), cleanupPending: false }, 'Merge', condition(row))
          } else if (row.operation !== 'delete' && finishedStates.includes(row.status) && row.updatedAt <= cutoff) {
            await table.deleteEntity(row.app, row.deploymentId, condition(row))
          }
        } catch { log('deployment: reconciliation deferred') }
      }
      try {
        await activities(true)
        lastScan = scanStart
      } catch { log('deployment: lock monitoring unavailable') }
      const candidates = registryPolicy
        ? (await listApps()).filter(current => automaticCleanupEnabled(policy, current)).map(current => current.app)
        : cleanupApps
      for (const app of candidates) {
        try { await reconcileCleanup(app) } catch (e) {
          if (e.code !== 'DEPLOYMENT_ACTIVE') log('deployment: revision cleanup deferred')
        }
      }
    } finally { scanning = false }
  }
  return { ...policy, start, transition, saveSettings, enter, blocked, activity, activities, refresh, revisions, upload, get: async (app, id) => expire(await get(app, id)), complete, reconcile }
}
