import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { TableClient } from '@azure/data-tables'
import { ManagedIdentityCredential } from '@azure/identity'
import { QueueClient } from '@azure/storage-queue'
import { createAzureCloud } from './azure.mjs'
import { drain, restorePrevious } from './maintenance.mjs'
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

export async function currentApp(apps, r) {
  const entity = await optional(apps, 'v1', r.app)
  const app = entity && JSON.parse(entity.data)
  const members = app?.stage === 'dev' ? app.members : app?.release?.development?.members
  if (typeof r.requesterOid !== 'string') throw fail('APP_NOT_AUTHORIZED')
  const authorized = r.operation === 'deploy'
    ? Array.isArray(members) && members.some(m => (typeof m === 'string' ? m : m?.oid)?.toLowerCase() === r.requesterOid.toLowerCase())
    : ['promote', 'rollback'].includes(r.operation) && r.requesterAdmin === true && typeof r.targetRevision === 'string' && r.targetRevision
  if (!app || !['dev', 'live'].includes(app.stage) || app.app !== r.app || !concrete(entity.etag) || entity.etag !== r.appEtag ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(r.requesterOid) || !authorized)
    throw fail('APP_NOT_AUTHORIZED')
  return { ...app, etag: entity.etag }
}

async function discardInventory(deployments, app, inventory) {
  for (let i = 0; i < inventory.count; i++)
    await deployments.deleteEntity(app, inventory.prefix + i).catch(() => {})
}

export async function prepareInventory({ record, apps, deployments, cloud, previous, guard }) {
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
  const { prodRevision, stageRevision, previousRevision } = release
  const staged = { prefix: `rev.${randomUUID()}.`, count: 0 }
  try {
    if (cloud.targetId(app) !== release.resourceId) throw fail('TARGET_CHANGED')
    const before = await cloud.app(record)
    if (!before?.ready || before.id !== release.resourceId || before.generation !== generation ||
        !concrete(before.snapshot)) throw fail('TARGET_CHANGED')
    const revisions = await cloud.listRevisions(record)
    const after = await cloud.app(record)
    if (!after?.ready || after.snapshot !== before.snapshot)
      throw fail('TARGET_CHANGED')
    const names = new Set()
    const items = revisions.map(({ name, properties: p }) => {
      if (!name?.startsWith(`${app}--`) || names.has(name) || !p) throw fail('INVALID_REVISION_PAGE')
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
    const mismatch = !matchesRelease(before, release) || before.traffic.some(t => t.latestRevision || !names.has(t.revisionName)) ||
      !names.has(stageRevision) || (prodRevision && !names.has(prodRevision)) ||
      items.some(i => i.roles.includes('PROD') !== (i.name === prodRevision) ||
        i.roles.includes('STAGE') !== (i.name === stageRevision) || (prodRevision && i.weight !== (i.name === prodRevision ? 100 : 0)))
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
    return { generation, ...staged, observedAt: new Date().toISOString(), status: mismatch ? 'mismatch' : 'ready' }
  } catch (error) {
    await discardInventory(deployments, app, staged)
    if (error.safeCode === 'LEASE_LOST') throw error
    if (previous?.generation === generation && previous.observedAt) {
      const { prefix, count, observedAt } = previous
      return { generation, prefix, count, observedAt, status: previous.status === 'mismatch' ? 'mismatch' : 'stale' }
    }
    return { generation, status: 'error' }
  }
}

// The SDK's submitTransaction(["delete", entity]) does not forward If-Match.
// Both compares must succeed in the same Table entity-group transaction.
export async function finishBatch({ endpoint, tableName, token, record, lock, patch, inventory, fetcher = fetch }) {
  if (!validId(record.deploymentId) || record.deploymentId.split('.')[0] !== record.app ||
    lock?.deploymentId !== record.deploymentId || !concrete(record.etag) || !concrete(lock.etag)) inactive()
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
    ...(inventory ? operation(3, 'PUT', path('revisions'), null, JSON.stringify({ ...inventory, PartitionKey: record.app, RowKey: 'revisions' })) : []),
    `--${change}--`, `--${batch}--`, ''].join('\r\n')
  const response = await fetcher(`${endpoint}/$batch`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${token}`, 'x-ms-date': new Date().toUTCString(), 'x-ms-version': '2019-02-02',
      'Content-Type': `multipart/mixed; boundary=${batch}` }, body })
  const statuses = [...(await response.text()).matchAll(/^HTTP\/1\.[01] (\d{3})\b/gm)].map(m => Number(m[1]))
  if (response.status !== 202 || statuses.length !== (inventory ? 3 : 2) || statuses.some(status => status !== 204)) inactive()
}

export async function deleteManagedApp({ record, apps, deployments, cloud, guard, save, polls = 31, pause = () => sleep(3000) }) {
  const { app, generation, workerState } = record
  if (record.operation !== 'delete' || record.requesterAdmin !== true || !concrete(generation) ||
      !concrete(record.appEtag) || !validId(`${app}.${record.requesterOid}`)) throw fail('APP_NOT_AUTHORIZED')
  const read = async () => {
    await guard()
    const entity = await optional(apps, 'v1', app)
    if (!entity && workerState.removed) return null
    const row = entity && JSON.parse(entity.data)
    if (entity?.etag !== record.appEtag || row.app !== app || row.release?.generation !== generation ||
        row.release.resourceId !== cloud.targetId(app) || !concrete(row.release.change)) throw fail('TARGET_CHANGED')
    return row.release
  }
  const release = await read()
  const observe = async () => {
    try { return await cloud.app(record) } catch (error) {
      if (error.safeCode) throw error
      throw fail('REMOTE_INDETERMINATE')
    }
  }
  if (release && workerState.removed && await observe()) throw fail('TARGET_CHANGED')
  if (release && !workerState.removed) {
    let target = await observe()
    if (!workerState.deleting) {
      if (!target?.ready || !matchesRelease(target, release) || !concrete(target.snapshot)) throw fail('TARGET_CHANGED')
      await save({ status: 'deploying', workerState: { deleting: target.snapshot } })
      await read()
      await cloud.removeApp(record, target.snapshot)
      target = await observe()
    }
    for (let i = 1; target; i++) {
      if (!matchesRelease(target, release)) throw fail('TARGET_CHANGED')
      if (i >= polls) throw fail('DELETE_PENDING')
      await pause()
      await read()
      target = await observe()
    }
    await guard()
    await save({ status: 'deploying', workerState: { removed: true } })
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
  await save({ status: 'succeeded', workerState: { removed: true } })
}

export async function processMessage({ queue, message, deployments, apps, cloud, credential, endpoint, run = runDeployment }) {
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
        await finishBatch({ endpoint, tableName: deployments.tableName, token, record: row, lock, patch: data, inventory })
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
    if (record.operation === 'delete') {
      await drain(deployments, app, guard)
      await deleteManagedApp({ record, apps, deployments, cloud, guard, save })
    }
    else if (record.operation === 'refresh') await save({ workerState: {}, status: 'succeeded' })
    else await run({ record, save, guard, cloud, drain: () => drain(deployments, app, guard),
      authorize: async r => {
        const current = await currentApp(apps, r)
        return r.operation === 'rollback' ? restorePrevious(deployments, current) : current
      },
      commit: async (r, delta) => {
        const { etag, ...current } = await currentApp(apps, r)
        await guard()
        if (r.operation === 'promote' || r.operation === 'rollback') {
          const release = delta.release
          release.historyId = r.deploymentId
          const { historyId, generation, resourceId, prodRevision, prodDigest, previousRevision, previousDigest, previousSettings } = release
          await deployments.createEntity({ partitionKey: app, rowKey: `history.${historyId}`,
            data: JSON.stringify({ historyId, generation, resourceId, prodRevision, prodDigest, previousRevision,
              previousDigest, previousSettings, operation: r.operation, requesterOid: r.requesterOid, at: new Date().toISOString() }) })
          await guard()
        }
        const changed = await apps.updateEntity({ partitionKey: 'v1', rowKey: app, data: JSON.stringify({
          ...current, ...delta, updatedAt: new Date().toISOString(), updatedBy: r.requesterOid,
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

export async function main(env = process.env) {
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
  const cloud = createAzureCloud({ env, credential })
  const [message] = (await queue.receiveMessages({ numberOfMessages: 1, visibilityTimeout: seconds })).receivedMessageItems
  if (message) await processMessage({ queue, message, deployments, apps, cloud, credential, endpoint })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => { console.error('Deployment worker stopped; check queue and deployment checkpoints.'); process.exitCode = 1 })
