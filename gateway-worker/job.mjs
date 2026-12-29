import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { TableClient } from '@azure/data-tables'
import { ManagedIdentityCredential } from '@azure/identity'
import { QueueClient } from '@azure/storage-queue'
import { createAzureCloud } from './azure.mjs'
import { drain, protectedAssets, restorePrevious } from './maintenance.mjs'
import { fail, matchesRelease, runDeployment, terminal, validDigest, validId } from './worker.mjs'

const seconds = 120
const concrete = v => typeof v === 'string' && v && v !== '*' && !/[\r\n]/.test(v)
const inactive = () => { throw fail('LEASE_LOST') }
const leaseExpiry = () => new Date(Date.now() + seconds * 1000).toISOString()
async function optional(table, pk, rk) {
  try { return await table.getEntity(pk, rk) } catch (e) {
    if (e.statusCode === 404 && e.code !== 'TableNotFound') return null
    throw e
  }
}

export async function readPolicy(apps, record) {
  const { app, operation, workerState } = record
  const entity = await optional(apps, 'v1', app)
  if (!entity && operation === 'delete' && workerState?.removed && workerState.deploymentPolicy)
    return { ...workerState.deploymentPolicy, app }
  const row = entity && JSON.parse(entity.data)
  if (row?.app !== app || !concrete(entity.etag) ||
      (entity.etag !== record.appEtag && !(workerState?.committing && workerState.routingVersion))) throw fail('TARGET_CHANGED')
  const policy = row.deploymentPolicy
  if (!row.release && (operation !== 'deploy' || row.stage !== 'dev' || row.staticUpstream != null))
    throw fail('APP_NOT_AUTHORIZED')
  if (policy === undefined && !row.release && record.autoPrepare === true)
    return { app, provisioning: 'automatic', autoCleanup: false }
  if (!policy || Object.keys(policy).length !== 2 || !['automatic', 'manual'].includes(policy.provisioning) ||
      typeof policy.autoCleanup !== 'boolean') throw fail('APP_NOT_AUTHORIZED')
  return { ...policy, app, ...(policy.provisioning === 'manual' && row.release?.cleanupAuthorized === true && { cleanupAuthorized: true }) }
}

export function bootstrapStore(deployments, record, guard) {
  const { app, appEtag, deploymentId } = record
  const key = { partitionKey: app, rowKey: 'bootstrap' }
  return {
    read: () => optional(deployments, app, key.rowKey),
    async readDeployment(id) {
      const row = await optional(deployments, app, id)
      if (!row || row.partitionKey !== app || row.rowKey !== id) return null
      return { ...row, workerState: JSON.parse(row.workerStateJson || '{}') }
    },
    async create({ generation, targetId, image }) {
      await guard()
      const intent = { ...key, appEtag, deploymentId, generation, targetId, image, status: 'provisioning' }
      const { etag } = await deployments.createEntity(intent)
      if (!concrete(etag)) throw fail('REMOTE_INDETERMINATE')
      return { ...intent, etag }
    },
    async ready({ etag }) {
      if (!concrete(etag)) throw fail('REMOTE_INDETERMINATE')
      await guard()
      await deployments.updateEntity({ ...key, status: 'ready' }, 'Merge', { etag })
    },
  }
}

export async function currentApp(apps, r, cloud) {
  const entity = await optional(apps, 'v1', r.app)
  if (entity?.etag !== r.appEtag) throw fail('APP_NOT_AUTHORIZED')
  return authorizedApp(apps, r, cloud, entity)
}

async function authorizedApp(apps, r, cloud, entity) {
  const app = entity && JSON.parse(entity.data)
  const members = app?.stage === 'dev' ? app.members : app?.release?.development?.members
  if (typeof r.requesterOid !== 'string') throw fail('APP_NOT_AUTHORIZED')
  const authorized = r.operation === 'deploy'
    ? Array.isArray(members) && members.some(m => (typeof m === 'string' ? m : m?.oid)?.toLowerCase() === r.requesterOid.toLowerCase())
    : ['promote', 'rollback'].includes(r.operation) && r.requesterAdmin === true && typeof r.targetRevision === 'string' && r.targetRevision
  if (!app || !['dev', 'live'].includes(app.stage) || app.app !== r.app || !concrete(entity.etag) ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(r.requesterOid) || !authorized)
    throw fail('APP_NOT_AUTHORIZED')
  if (cloud) {
    const target = cloud.targetId(r.app)
    const first = cloud.automatic(r.app) && !app.release
    if (first !== (r.autoPrepare === true) ||
      (!app.release && (r.operation !== 'deploy' || app.stage !== 'dev' || app.staticUpstream != null)) ||
      (app.release && app.release.resourceId !== target) || await optional(apps, 'v1', `${r.app}-stage`))
      throw fail('APP_NOT_AUTHORIZED')
  }
  return { ...app, etag: entity.etag }
}

function transitionHistory(r, release, at) {
  const { historyId, generation, resourceId, prodRevision, prodDigest, previousRevision, previousDigest, previousSettings } = release
  return { historyId, generation, resourceId, prodRevision, prodDigest, previousRevision,
    previousDigest, previousSettings, operation: r.operation, requesterOid: r.requesterOid, at }
}

async function discardInventory(deployments, app, inventory) {
  for (let i = 0; i < inventory.count; i++)
    await deployments.deleteEntity(app, inventory.prefix + i).catch(() => {})
}

async function priorItems(deployments, app, generation, previous, allowStale = false) {
  const items = new Map()
  if (previous?.generation !== generation || !previous.prefix ||
      !(previous.status === 'ready' || (allowStale && previous.status === 'stale' && previous.protectionKey))) return items
  const { prefix, count } = previous
  const filter = `PartitionKey eq '${app}' and RowKey ge '${prefix}' and RowKey lt '${prefix}:'`
  for await (const row of deployments.listEntities({ queryOptions: { filter } })) {
    if (row.partitionKey !== app || !row.rowKey.startsWith(prefix)) continue
    const item = JSON.parse(row.data)
    items.set(item.name, item)
  }
  return items.size === count ? items : new Map()
}

function protection(item, release, target, unsafe) {
  const { name } = item
  if (name === release.prodRevision) return '현재 운영(PROD)'
  if (name === release.stageRevision) return '현재 미리보기(STAGE)'
  if (item.previous) return '직전 운영(PROD)'
  if (name === target.revision) return '최신 리비전'
  if (!release.prodRevision && name === release.bootstrapRevision) return '첫 승인 전 초기 리비전'
  if (target.traffic.some(t => t.revisionName === name)) return '트래픽 또는 레이블 지정'
  if (item.active === false) return '이미 비활성'
  if (unsafe) return '등록 또는 리비전 상태 확인 필요'
  return null
}

function protectionKey(release, etag, snapshot) {
  const { resourceId, change, prodRevision, stageRevision, previousRevision, bootstrapRevision } = release
  return JSON.stringify([resourceId, etag, change, prodRevision, stageRevision, previousRevision, bootstrapRevision, snapshot])
}

async function observeRevisions({ record, cloud, release, prior, previous, etag, now, onSnapshot }) {
  const { app } = record
  const { generation, prodRevision, stageRevision, previousRevision } = release
  if (cloud.targetId(app) !== release.resourceId) throw fail('TARGET_CHANGED')
  const before = await cloud.app(record)
  if (!before?.ready || before.id !== release.resourceId || before.generation !== generation ||
      !concrete(before.snapshot)) throw fail('TARGET_CHANGED')
  const key = protectionKey(release, etag, before.snapshot)
  if (matchesRelease(before, release)) onSnapshot?.(key)
  const revisions = await cloud.listRevisions(record)
  const after = await cloud.app(record)
  if (!after?.ready || after.snapshot !== before.snapshot || after.id !== before.id ||
      after.generation !== generation || after.change !== before.change || after.revision !== before.revision)
    throw fail('TARGET_CHANGED')
  const names = new Set()
  const items = revisions.map(({ name, properties: p }) => {
    if (!name?.startsWith(`${app}--`) || !/^[a-z0-9-]+$/.test(name) || names.has(name) || !p) throw fail('INVALID_REVISION_PAGE')
    names.add(name)
    const traffic = before.traffic.filter(t => t.revisionName === name)
    const roles = []
    if (traffic.some(t => t.label === 'prod')) roles.push('PROD')
    if (traffic.some(t => t.label === 'stage') || (name === prodRevision && name === stageRevision && roles.includes('PROD'))) roles.push('STAGE')
    const digest = p.template?.containers?.[0]?.image?.split('@')[1]
    return { name, roles, previous: name === previousRevision, weight: traffic.reduce((sum, t) => sum + t.weight, 0),
      active: p.active, replicas: p.replicas, provisioningState: p.provisioningState, runningState: p.runningState,
      healthState: p.healthState, createdAt: p.createdTime ? new Date(p.createdTime).toISOString() : null,
      digest: validDigest(digest) ? digest : null }
  }).sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.name.localeCompare(b.name))
  const mismatch = !matchesRelease(before, release) || !matchesRelease(after, release) ||
    before.traffic.some(t => t.latestRevision || !names.has(t.revisionName)) ||
    !names.has(stageRevision) || (prodRevision && !names.has(prodRevision)) ||
    items.some(i => i.roles.includes('PROD') !== (i.name === prodRevision) ||
      i.roles.includes('STAGE') !== (i.name === stageRevision) || (prodRevision && i.weight !== (i.name === prodRevision ? 100 : 0)))
  // A labeled route can wake from zero without changing the cleanup target.
  const wakingRoute = i => i.roles.length > 0 && i.provisioningState === 'Provisioned' && i.runningState === 'Activating'
  const unsafe = mismatch || !concrete(release.change) || !names.has(before.revision) ||
    (previousRevision && !names.has(previousRevision)) || items.some(i => typeof i.active !== 'boolean' ||
      (i.active && (!i.createdAt || !['Provisioned', 'Failed', 'ProvisioningFailed'].includes(i.provisioningState) ||
        (!wakingRoute(i) && !['Running', 'RunningAtMaxScale', 'ScaledToZero', 'Failed', 'ActivationFailed'].includes(i.runningState)))) ||
      (!i.active && before.traffic.some(t => t.revisionName === i.name)))
  const observed = now()
  const observedAt = new Date(observed).toISOString()
  const assets = protectedAssets(release, observed)
  const reuse = previous?.status !== 'stale' || previous.protectionKey === key
  for (const item of items) {
    item.protectedReason = assets.has(item.name) ? '이전 번들 자산 호환 기간' : protection(item, release, before, unsafe)
    item.canDeactivate = !item.protectedReason
    const old = reuse && prior.get(item.name)
    const since = old?.canDeactivate && old.createdAt === item.createdAt && old.digest === item.digest &&
      Date.parse(old.unprotectedAt) <= Date.parse(observedAt) ? old.unprotectedAt : observedAt
    item.unprotectedAt = item.canDeactivate ? since : null
    const delay = item.name === release.bootstrapRevision ? 0 : 86400000
    item.eligibleAt = item.canDeactivate ? new Date(Date.parse(since) + delay).toISOString() : null
  }
  return { items, observedAt, mismatch, unsafe, snapshot: before.snapshot, key }
}

export async function prepareInventory({ record, apps, deployments, cloud, previous, guard, now = Date.now }) {
  const { app } = record
  const read = async () => {
    const entity = await optional(apps, 'v1', app)
    return entity && { etag: entity.etag, release: JSON.parse(entity.data).release }
  }
  const start = await read()
  const release = start?.release
  if (!release?.resourceId || !concrete(start.etag)) return null
  if (record.operation === 'refresh' && start.etag !== record.appEtag) return null
  const generation = release.generation ?? release.resourceId
  const staged = { prefix: `rev.${randomUUID()}.`, count: 0 }
  let unchanged = false
  try {
    const prior = await priorItems(deployments, app, generation, previous, true)
    const { items, observedAt, mismatch, unsafe, key } = await observeRevisions({
      record, cloud, release, prior, previous, etag: start.etag, now,
      onSnapshot: key => { unchanged = key === previous?.protectionKey },
    })
    // A complete observation supersedes the old protection history even if publication fails.
    unchanged = false
    await guard?.()
    for (const item of items) {
      await deployments.createEntity({ partitionKey: app, rowKey: staged.prefix + staged.count, data: JSON.stringify(item) })
      staged.count++
    }
    const end = await read()
    if (end?.etag !== start.etag || end.release?.generation !== release.generation) {
      await discardInventory(deployments, app, staged)
      return null
    }
    return { generation, ...staged, observedAt, status: mismatch ? 'mismatch' : 'ready',
      ...(!unsafe && concrete(release.generation) && { protectionKey: key }) }
  } catch (error) {
    await discardInventory(deployments, app, staged)
    if (error.safeCode === 'LEASE_LOST') throw error
    if (previous?.generation === generation && previous.observedAt) {
      const { prefix, count, observedAt, protectionKey } = previous
      return { generation, prefix, count, observedAt, status: previous.status === 'mismatch' ? 'mismatch' : 'stale',
        ...(unchanged && (!error.safeCode || error.safeCode === 'REMOTE_INDETERMINATE') && { protectionKey }) }
    }
    return { generation, status: 'error' }
  }
}

// The SDK's submitTransaction(["delete", entity]) does not forward If-Match.
// All compares must succeed in the same Table entity-group transaction.
export async function finishBatch({ endpoint, tableName, token, record, lock, patch, inventory, bootstrapEtag, fetcher = fetch }) {
  if (!validId(record.deploymentId) || record.deploymentId.split('.')[0] !== record.app ||
    lock?.deploymentId !== record.deploymentId || !concrete(record.etag) || !concrete(lock.etag)) inactive()
  if (bootstrapEtag != null && (inventory || record.operation !== 'delete' || patch.status !== 'succeeded' || !concrete(bootstrapEtag))) inactive()
  const batch = `batch_${randomUUID()}`, change = `changeset_${randomUUID()}`
  const path = rk => `${endpoint}/${tableName}(PartitionKey='${record.app}',RowKey='${rk}')`
  const operation = (num, verb, url, etag, body) => [
    `--${change}`, 'Content-Type: application/http', 'Content-Transfer-Encoding: binary', `Content-ID: ${num}`, '',
    `${verb} ${url} HTTP/1.1`, 'Accept: application/json;odata=nometadata', ...(etag ? [`If-Match: ${etag}`] : []),
    ...(body ? ['Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`, '', body] : ['', '']),
  ]
  const body = [`--${batch}`, `Content-Type: multipart/mixed; boundary=${change}`, '',
    ...operation(1, 'MERGE', path(record.deploymentId), record.etag, JSON.stringify({ ...patch, PartitionKey: record.app, RowKey: record.deploymentId })),
    ...operation(2, 'DELETE', path('active'), lock.etag),
    ...(bootstrapEtag ? operation(3, 'DELETE', path('bootstrap'), bootstrapEtag) : []),
    ...(inventory ? operation(3, 'PUT', path('revisions'), null, JSON.stringify({ ...inventory, PartitionKey: record.app, RowKey: 'revisions' })) : []),
    `--${change}--`, `--${batch}--`, ''].join('\r\n')
  const response = await fetcher(`${endpoint}/$batch`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${token}`, 'x-ms-date': new Date().toUTCString(), 'x-ms-version': '2019-02-02',
      'Content-Type': `multipart/mixed; boundary=${batch}` }, body })
  const statuses = [...(await response.text()).matchAll(/^HTTP\/1\.[01] (\d{3})\b/gm)].map(m => Number(m[1]))
  if (response.status !== 202 || statuses.length !== (inventory || bootstrapEtag ? 3 : 2) || statuses.some(status => status !== 204)) inactive()
}

export async function deleteManagedApp({ record, apps, deployments, cloud, guard, save, polls = 31, pause = () => sleep(3000) }) {
  const { app, generation, workerState } = record
  const automatic = cloud.automatic?.(app)
  if ((automatic && cloud.deleteAllowed?.(app) !== true) || record.operation !== 'delete' || record.requesterAdmin !== true || !concrete(generation) ||
      !concrete(record.appEtag) || !validId(`${app}.${record.requesterOid}`)) throw fail('APP_NOT_AUTHORIZED')
  const read = async () => {
    await guard()
    const entity = await optional(apps, 'v1', app)
    if (!entity && workerState.removed) return null
    const row = entity && JSON.parse(entity.data)
    if (entity?.etag !== record.appEtag || row.app !== app || row.release?.generation !== generation ||
        row.release.resourceId !== cloud.targetId(app) || !concrete(row.release.change)) throw fail('TARGET_CHANGED')
    if (automatic && (!['dev', 'live'].includes(row.stage) || !validId(generation) || !generation.startsWith(`${app}.`) ||
        !row.release.change.endsWith('/switch') ||
        await optional(apps, 'v1', `${app}-stage`))) throw fail('TARGET_CHANGED')
    return row.release
  }
  const release = await read()
  const intent = await optional(deployments, app, 'bootstrap')
  // Migrated releases predate bootstrap rows. Never ignore a conflicting or incomplete intent.
  if ((intent && (intent.status !== 'ready' || intent.generation !== generation ||
      intent.targetId !== cloud.targetId(app) || !concrete(intent.etag))) ||
      (workerState.bootstrapEtag && workerState.bootstrapEtag !== intent?.etag)) throw fail('TARGET_CHANGED')
  const bootstrap = intent ? { bootstrapEtag: intent.etag } : {}
  const observe = async () => {
    try { return await cloud.app(record) } catch (error) {
      if (error.safeCode) throw error
      throw fail('REMOTE_INDETERMINATE')
    }
  }
  if (release && workerState.removed && await observe()) throw fail('TARGET_CHANGED')
  if (release && !workerState.removed) {
    if (!workerState.deleting) {
      const target = await observe()
      if (!target?.ready || !matchesRelease(target, release) || !concrete(target.snapshot)) throw fail('TARGET_CHANGED')
      await save({ status: 'deploying', workerState: { deleting: target.snapshot, ...bootstrap } })
      await read()
      await cloud.removeApp(record, target.snapshot)
    }
    for (let i = 1; ; i++) {
      try {
        const target = await observe()
        if (!target) break
        if (!matchesRelease(target, release)) throw fail('TARGET_CHANGED')
      } catch (error) {
        // ARM can drop ingress fields during deletion. Only a later 404 proves absence.
        if (error.safeCode !== 'UNSAFE_TARGET' || i >= polls) throw error
      }
      if (i >= polls) throw fail('DELETE_PENDING')
      await pause()
      await read()
    }
    await guard()
    await save({ status: 'deploying', workerState: { removed: true, ...bootstrap,
      ...(cloud.registryPolicy && { deploymentPolicy: { provisioning: automatic ? 'automatic' : 'manual', autoCleanup: false } }) } })
  }
  if (release) {
    await read()
    const filter = `PartitionKey eq '${app}' and RowKey ge 'rev.' and RowKey le 'revisions'`
    for await (const item of deployments.listEntities({ queryOptions: { filter } })) {
      if (item.partitionKey !== app || !(item.rowKey === 'revisions' || item.rowKey.startsWith('rev.'))) continue
      await guard()
      await deployments.deleteEntity(app, item.rowKey, { etag: item.etag })
    }
    await guard()
    await apps.deleteEntity('v1', app, { etag: record.appEtag })
  }
  await save({ status: 'succeeded', workerState: { removed: true, ...bootstrap } })
}

export async function deactivateRevisions({ record, apps, deployments, cloud, guard, save, now = Date.now,
  polls = 11, pause = () => sleep(3000) }) {
  const { app, generation, requesterAdmin, requesterOid } = record
  const state = structuredClone(record.workerState)
  state.results ??= []
  const checkpoint = () => save({ status: 'deploying', workerState: state })
  const read = async () => {
    await guard()
    const entity = await optional(apps, 'v1', app)
    const row = entity && JSON.parse(entity.data)
    if (!concrete(entity?.etag) || entity.etag !== record.appEtag || row?.app !== app ||
        !['dev', 'live'].includes(row.stage) || row.release?.generation !== generation ||
        !concrete(row.release.change) || row.release.resourceId !== cloud.targetId(app) ||
        (state.change && state.change !== row.release.change)) throw fail('TARGET_CHANGED')
    state.change ??= row.release.change
    return row.release
  }
  let errorCode, current
  try {
    const automatic = record.operation === 'cleanup'
    const authorized = automatic
      ? requesterOid === 'system' && requesterAdmin === false && record.targetsJson == null
      : record.operation === 'deactivate' && requesterAdmin === true && typeof requesterOid === 'string' &&
        validId(`${app}.${requesterOid.toLowerCase()}`)
    const allowed = automatic ? cloud.cleanupAllowed(app) : cloud.manualDeactivateAllowed(app)
    if (!allowed || !concrete(generation) || !authorized || record.targetRevision != null)
      throw fail('APP_NOT_AUTHORIZED')
    const previous = await optional(deployments, app, 'revisions')
    const prior = await priorItems(deployments, app, generation, previous, automatic)
    const observe = async () => {
      const release = await read()
      const result = await observeRevisions({ record, cloud, release, prior, previous, etag: record.appEtag, now })
      if (result.unsafe || (state.snapshot && state.snapshot !== result.snapshot)) throw fail('TARGET_CHANGED')
      return { ...result, bootstrap: release.bootstrapRevision }
    }
    let targets
    const initial = await observe()
    state.snapshot ??= initial.snapshot
    if (automatic) {
      if (!state.targets) {
        const { items, bootstrap, observedAt } = initial
        const due = items.filter(i => i.canDeactivate && i.eligibleAt <= observedAt)
        const base = due.find(i => i.name === bootstrap)
        // Bound the target list and audit results in the same 64 KiB Table property.
        due.sort((a, b) => a.eligibleAt.localeCompare(b.eligibleAt))
        state.targets = [...new Set([...(base ? [bootstrap] : []), ...due.map(i => i.name)])].slice(0, 50)
        if (base) state.bootstrap = { name: base.name, createdAt: base.createdAt, digest: base.digest }
      }
      targets = state.targets
    } else {
      targets = JSON.parse(record.targetsJson)
      if (!Array.isArray(targets) || !targets.length || targets.length > 50 || new Set(targets).size !== targets.length) throw fail('INVALID_DEPLOYMENT')
      if (targets.some(name => !prior.get(name)?.canDeactivate)) throw fail('TARGET_CHANGED')
    }
    const active = (name, { items, observedAt }) => {
      const expected = automatic && state.bootstrap?.name === name ? state.bootstrap : prior.get(name)
      const item = items.find(i => i.name === name)
      if (!item || !expected || item.createdAt !== expected.createdAt || item.digest !== expected.digest ||
          (item.active && (!item.canDeactivate || (automatic && item.eligibleAt > observedAt)))) throw fail('TARGET_CHANGED')
      return item.active
    }
    const remaining = targets.filter(name => !state.results.some(r => r.name === name))
    for (const name of remaining) active(name, initial)
    for (const name of remaining) {
      current = name
      if (state.pending && state.pending !== name) throw fail('TARGET_CHANGED')
      if (!state.pending && active(name, initial)) {
        if ((await read()).routing) await drain(deployments, app, guard, 1, { revision: name })
        state.pending = name
        await checkpoint()
        if (active(name, await observe())) {
          await read()
          try {
            await cloud.deactivate(record, name, state.snapshot, read)
          } catch (error) {
            if (error.safeCode && error.safeCode !== 'REMOTE_INDETERMINATE') throw error
          }
        }
      }
      // A checkpointed request may have reached ARM even when the response was lost.
      for (let i = 1; state.pending && active(name, await observe()); i++) {
        if (i >= polls) throw fail('DEACTIVATION_PENDING')
        await pause()
      }
      state.results.push({ name, result: state.pending ? 'deactivated' : 'inactive', at: new Date(now()).toISOString() })
      delete state.pending
      current = null
      await checkpoint()
    }
  } catch (error) {
    if (error.safeCode === 'LEASE_LOST') throw error
    errorCode = error.safeCode ?? 'REMOTE_INDETERMINATE'
    if (current) state.results.push({ name: current, result: 'failed', errorCode, at: new Date(now()).toISOString() })
  }
  const status = errorCode === 'DEACTIVATION_PENDING' ? 'needsOperator' : errorCode ? 'failed' : 'succeeded'
  await save({ status, ...(errorCode && { errorCode }), workerState: state })
}

export async function processMessage({ queue, message, deployments, apps, cloud, cloudForRecord, credential, endpoint, run = runDeployment }) {
  const id = message.messageText, app = id?.split('.')[0]
  let receipt = message.popReceipt
  const ack = () => queue.deleteMessage(message.messageId, receipt)
  if (!validId(id)) return ack()
  let row = await optional(deployments, app, id)
  if (!row || terminal.has(row.status) || row.status === 'awaitingUpload') return ack()
  if (row.app !== app || row.deploymentId !== id || !concrete(row.etag)) inactive()
  const active = () => optional(deployments, app, 'active')
  const activeNow = async () => {
    const lock = await active()
    if (lock?.deploymentId !== id || !concrete(lock.etag)) inactive()
    return lock
  }
  await activeNow()
  if (row.leaseOwner && Date.parse(row.leaseUntil) > Date.now()) return
  const owner = randomUUID()
  const key = { partitionKey: app, rowKey: id }
  async function update(delta) {
    if (!concrete(row.etag)) inactive()
    const result = await deployments.updateEntity({ ...key, ...delta }, 'Merge', { etag: row.etag })
    if (!concrete(result.etag)) inactive()
    row = { ...row, ...delta, etag: result.etag }
  }
  await update({ leaseOwner: owner, leaseUntil: leaseExpiry() })
  let tail = Promise.resolve(), stopped = false, leaseLost = false
  const exclusive = fn => {
    const pending = tail.then(async () => { if (leaseLost) inactive(); return fn() })
    tail = pending.catch(() => {})
    return pending
  }
  const checkLease = async () => {
    const fresh = await deployments.getEntity(app, id)
    if (fresh.etag !== row.etag || fresh.leaseOwner !== owner || !(Date.parse(fresh.leaseUntil) > Date.now())) inactive()
    return activeNow()
  }
  const guard = () => exclusive(checkLease).catch(inactive)
  const timer = setInterval(() => {
    void exclusive(async () => {
      if (stopped) return
      await checkLease()
      const changed = await queue.updateMessage(message.messageId, receipt, undefined, seconds)
      if (!changed.popReceipt) inactive()
      receipt = changed.popReceipt
      await update({ leaseUntil: leaseExpiry() })
    }).catch(() => { leaseLost = true })
  }, 25000)
  timer.unref()
  const record = { ...row, workerState: JSON.parse(row.workerStateJson || '{}') }
  let inventory, previous
  const save = async ({ workerState, ...patch }) => {
    if (record.operation !== 'delete' && ['succeeded', 'failed'].includes(patch.status) && cloud?.listRevisions) {
      await guard()
      previous = await optional(deployments, app, 'revisions')
      inventory = await prepareInventory({ apps, deployments, cloud, record, previous, guard })
      if (record.operation === 'refresh' && inventory?.status !== 'ready') patch.status = 'failed'
    }
    await exclusive(async () => {
      const lock = await checkLease()
      const at = new Date().toISOString(), data = { ...patch, updatedAt: at, workerStateJson: JSON.stringify(workerState) }
      if (patch.status && row.status !== patch.status) {
        const events = JSON.parse(row.eventsJson || '[]')
        data.eventsJson = JSON.stringify([...events, { status: patch.status, at }])
      }
      if (patch.status === 'succeeded' || patch.status === 'failed') {
        const { token } = await credential.getToken('https://storage.azure.com/.default')
        await finishBatch({ endpoint, tableName: deployments.tableName, token, record: row, lock, patch: data, inventory,
          bootstrapEtag: record.operation === 'delete' ? workerState.bootstrapEtag : undefined })
        row = { ...row, ...data }; stopped = true
      } else {
        await update(data)
        if (patch.status === 'needsOperator') stopped = true
      }
    })
    if (inventory?.prefix && previous?.prefix && inventory.prefix !== previous.prefix) {
      await discardInventory(deployments, app, previous)
    }
  }
  try {
    if (cloudForRecord) {
      try { cloud = await cloudForRecord(record) } catch (error) {
        if (!error.safeCode) throw error
        await save({ status: record.status === 'queued' ? 'failed' : 'needsOperator',
          errorCode: error.safeCode, workerState: record.workerState })
        return ack()
      }
    }
    if (record.operation === 'delete') {
      await drain(deployments, app, guard)
      await deleteManagedApp({ record, apps, deployments, cloud, guard, save })
    }
    else if (record.operation === 'refresh') await save({ workerState: {}, status: 'succeeded' })
    else if (record.operation === 'deactivate' || record.operation === 'cleanup')
      await deactivateRevisions({ record, apps, deployments, cloud, guard, save })
    else await run({ record, save, guard, cloud, bootstrap: bootstrapStore(deployments, record, guard),
      drain: () => drain(deployments, app, guard),
      authorize: async r => {
        const current = await currentApp(apps, r, cloud)
        return r.operation === 'rollback' ? restorePrevious(deployments, current) : current
      },
      readCommitted: async r => {
        const entity = await optional(apps, 'v1', app)
        const current = await authorizedApp(apps, r, cloud, entity)
        if (r.operation !== 'deploy') {
          const history = await deployments.getEntity(app, `history.${r.deploymentId}`)
          if (current.release?.historyId !== r.deploymentId ||
            !isDeepStrictEqual(JSON.parse(history.data), transitionHistory(r, current.release, current.updatedAt)))
            throw fail('HISTORY_MISMATCH')
        }
        return current
      },
      commit: async (r, delta) => {
        const { etag, ...current } = await currentApp(apps, r, cloud)
        await guard()
        if (r.operation === 'promote' || r.operation === 'rollback') {
          const release = delta.release
          release.historyId = r.deploymentId
          await deployments.createEntity({ partitionKey: app, rowKey: `history.${release.historyId}`,
            data: JSON.stringify(transitionHistory(r, release, delta.updatedAt ?? new Date().toISOString())) })
          await guard()
        }
        const changed = await apps.updateEntity({ partitionKey: 'v1', rowKey: app, data: JSON.stringify({
          ...current, ...delta, updatedAt: delta.updatedAt ?? new Date().toISOString(), updatedBy: r.requesterOid,
        }) }, 'Merge', { etag })
        return changed.etag
      },
    })
  } catch (error) {
    if (record.operation === 'delete' && ['TARGET_CHANGED', 'UNSAFE_TARGET', 'DRAIN_TIMEOUT', 'DELETE_PENDING', 'REMOTE_INDETERMINATE'].includes(error.safeCode)) {
      await save({ workerState: JSON.parse(row.workerStateJson || '{}'), status: 'needsOperator', errorCode: error.safeCode })
    } else if (record.operation === 'refresh' && (await optional(deployments, app, id))?.status === 'expired') {
      if (inventory?.prefix && inventory.prefix !== previous?.prefix) await discardInventory(deployments, app, inventory)
      row.status = 'expired'
    } else throw error
  } finally { stopped = true; clearInterval(timer); await tail }
  if (terminal.has(row.status)) await ack()
}

export function storageEndpoint(value, service, path) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
    !new RegExp(`^[a-z0-9]{3,24}\\.${service}\\.core\\.windows\\.net$`).test(url.hostname) ||
    !(path ? /^\/[a-z0-9][a-z0-9-]*$/.test(url.pathname) : url.pathname === '/')) throw fail('INVALID_CONFIGURATION')
  return path ? url.href : url.origin
}

export function deploymentTableName(queueUrl, tableName = 'deployments') {
  const queue = new URL(queueUrl).pathname.slice(1)
  if (tableName === 'deployments' && !queue.startsWith('relay-')) return tableName
  const probe = /^relay([a-f0-9]{12})$/.exec(tableName)
  if (!probe || queue !== `relay-${probe[1]}`) throw fail('INVALID_CONFIGURATION')
  return tableName
}

export async function main(env = process.env, platformNames = process.argv[2]) {
  if (env.DEPLOYMENT_AUTO_PREPARE?.trim() !== 'false' && !platformNames?.trim()) throw fail('INVALID_CONFIGURATION')
  const endpoint = storageEndpoint(env.REGISTRY_TABLE_ENDPOINT, 'table', false)
  if (!env.AZURE_CLIENT_ID) throw fail('INVALID_CONFIGURATION')
  const credential = new ManagedIdentityCredential({ clientId: env.AZURE_CLIENT_ID })
  const queueUrl = storageEndpoint(env.DEPLOYMENT_QUEUE_URL, 'queue', true)
  const tableName = deploymentTableName(queueUrl, env.DEPLOYMENT_TABLE_NAME)
  const queue = new QueueClient(queueUrl, credential)
  // A retried, already-applied CAS may yield 412; do not mistake that for a rejected first attempt.
  const tableOptions = { retryOptions: { maxRetries: 0 } }
  const deployments = new TableClient(endpoint, tableName, credential, tableOptions)
  const apps = new TableClient(endpoint, 'apps', credential, tableOptions)
  const registry = (env.DEPLOYMENT_POLICY_SOURCE?.trim() || 'registry') === 'registry'
  const cloud = registry ? undefined : createAzureCloud({ env, credential, platformNames })
  const cloudForRecord = registry ? async record => createAzureCloud({
    env, credential, platformNames, policy: await readPolicy(apps, record),
    verifyPolicy: async policy => isDeepStrictEqual(policy, await readPolicy(apps, record)),
  }) : undefined
  const [message] = (await queue.receiveMessages({ numberOfMessages: 1, visibilityTimeout: seconds })).receivedMessageItems
  if (message) await processMessage({ queue, message, deployments, apps, cloud, cloudForRecord, credential, endpoint })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => { console.error('Deployment worker stopped; check queue and deployment checkpoints.'); process.exitCode = 1 })
