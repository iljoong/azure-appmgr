import { randomUUID } from 'node:crypto'
import { appFromDeploymentId } from './deployment-api.mjs'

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

export function createDeployments({ table, blobs, enqueue, cleanup = false, now = Date.now, log = () => {} }) {
  async function get(app, id) {
    try { return await table.getEntity(app, id) } catch (e) {
      if (e.statusCode === 404 && e.code !== 'TableNotFound') return
      throw e
    }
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
  async function enter(app, abort) {
    const id = `request.${randomUUID()}`
    const key = { partitionKey: app, rowKey: id }
    let deadline = now() + 90_000
    await table.createEntity({ ...key, startedAt: iso(now()), leaseUntil: iso(deadline + 30_000) })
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
      if (!await blocked(app) && now() < deadline) {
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
  async function blocked(app) {
    const active = await get(app, 'active')
    if (!active) return false
    const job = await get(app, active.deploymentId)
    if (!job || job.operation === 'delete' || job.status === 'linking') return true
    if (job.status !== 'needsOperator') return false
    const state = JSON.parse(job.workerStateJson || '{}')
    return Boolean(state.switch || state.committing || state.pending === 'switch' || state.pending === 'restore')
  }
  async function acquire(action) {
    const { partitionKey: app, rowKey: deploymentId, operation, generation } = action[1]
    const refreshOnly = operation === 'refresh'
    const lock = { partitionKey: app, rowKey: 'active', deploymentId }
    for (let attempt = 0; ; attempt++) {
      const current = refreshOnly ? null : await get(app, 'active')
      if (operation === 'promote' || operation === 'rollback') {
        const inventory = await get(app, 'revisions')
        if (inventory?.generation === generation && inventory?.status === 'mismatch') throw error(409, 'REVISION_MISMATCH')
      }
      const actions = [['create', lock], action]
      if (current) {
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
  async function transition({ app, requesterOid, operation, targetRevision, appEtag, promotionJson, generation }) {
    const deploymentId = `${app}.${randomUUID()}`
    const createdAt = iso(now())
    const row = { app, deploymentId, requesterOid, requesterAdmin: operation !== 'refresh', operation, targetRevision, appEtag,
      ...(generation && { generation }), ...(promotionJson && { promotionJson }), createdAt, ...eventPatch({ eventsJson: '[]' }, 'queued', createdAt) }
    try {
      await acquire(['create', { ...keys(row), ...row }])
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
    const [active, snapshot] = await Promise.all([get(app, 'active'), get(app, 'revisions')])
    const job = active && await get(app, active.deploymentId)
    const pending = job?.status === 'needsOperator' ? 'blocked' : active ? 'refreshing' : null
    if (!snapshot || snapshot.generation !== generation)
      return { status: pending ?? 'empty', observedAt: null, items: [] }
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
    return { status: pending ?? snapshot.status, observedAt: observedAt ?? null, items }
  }
  async function start(app, requesterOid, requesterAdmin, commit, uploadMode = 'sas', appEtag) {
    const deploymentId = `${app}.${randomUUID()}`
    const blobName = `${deploymentId}.tar.gz`
    const created = now(), expiresAt = iso(created + 10 * minute)
    const row = { app, deploymentId, operation: 'deploy', appEtag, blobName, requesterOid, requesterAdmin, createdAt: iso(created), expiresAt,
      ...eventPatch({ eventsJson: '[]' }, 'awaitingUpload', iso(created)), ...(commit && { commit }), ...(cleanup && { cleanupPending: true }) }
    const ticket = uploadMode === 'gateway' ? { uploadMode } : { uploadUrl: await blobs.uploadUrl(blobName, created, Date.parse(expiresAt)) }
    if (uploadMode === 'gateway') row.uploadMode = uploadMode
    await table.createEntity({ ...keys(row), ...row })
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
      await acquire(['update', patch, 'Merge', condition(row)])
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
  let scanning = false
  async function reconcile() {
    if (scanning) return
    scanning = true
    try {
      const stale = iso(now() - 5 * minute), cutoff = iso(now() - 30 * day)
      const match = states => states.map(s => `status eq '${s}'`).join(' or ')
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
    } finally { scanning = false }
  }
  return { start, transition, enter, blocked, refresh, revisions, upload, get: async (app, id) => expire(await get(app, id)), complete, reconcile }
}
