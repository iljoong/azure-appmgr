import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { TableClient } from '@azure/data-tables'
import { ManagedIdentityCredential } from '@azure/identity'
import { QueueClient } from '@azure/storage-queue'
import { createAzureCloud } from './azure.mjs'
import { fail, runDeployment, terminal, validId } from './worker.mjs'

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
  if (!app || app.stage !== 'dev' || app.app !== r.app || !concrete(entity.etag) ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(r.requesterOid) ||
    !app.members?.some(m => (typeof m === 'string' ? m : m?.oid)?.toLowerCase() === r.requesterOid.toLowerCase()))
    throw fail('APP_NOT_AUTHORIZED')
  return { ...app, candidateDeploymentId: entity.candidateDeploymentId, etag: entity.etag }
}

// The SDK's submitTransaction(["delete", entity]) does not forward If-Match.
// Both compares must succeed in the same Table entity-group transaction.
export async function finishBatch({ endpoint, tableName, token, record, lock, patch, fetcher = fetch }) {
  if (!validId(record.deploymentId) || record.deploymentId.split('.')[0] !== record.app ||
    lock?.deploymentId !== record.deploymentId || !concrete(record.etag) || !concrete(lock.etag)) inactive()
  const batch = `batch_${randomUUID()}`, change = `changeset_${randomUUID()}`
  const path = rk => `${endpoint}/${tableName}(PartitionKey='${record.app}',RowKey='${rk}')`
  const operation = (num, verb, url, etag, body) => [
    `--${change}`, 'Content-Type: application/http', 'Content-Transfer-Encoding: binary', `Content-ID: ${num}`, '',
    `${verb} ${url} HTTP/1.1`, 'Accept: application/json;odata=nometadata', `If-Match: ${etag}`,
    ...(body ? ['Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`, '', body] : ['', '']),
  ]
  const body = [`--${batch}`, `Content-Type: multipart/mixed; boundary=${change}`, '',
    ...operation(1, 'MERGE', path(record.deploymentId), record.etag, JSON.stringify({ ...patch, PartitionKey: record.app, RowKey: record.deploymentId })),
    ...operation(2, 'DELETE', path('active'), lock.etag), `--${change}--`, `--${batch}--`, ''].join('\r\n')
  const response = await fetcher(`${endpoint}/$batch`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${token}`, 'x-ms-date': new Date().toUTCString(), 'x-ms-version': '2019-02-02',
      'Content-Type': `multipart/mixed; boundary=${batch}` }, body })
  const statuses = [...(await response.text()).matchAll(/^HTTP\/1\.[01] (\d{3})\b/gm)].map(m => Number(m[1]))
  if (response.status !== 202 || statuses.length !== 2 || statuses.some(status => status !== 204)) inactive()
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
  const save = ({ workerState, ...patch }) => exclusive(async () => {
    const lock = await checkLease()
    const at = new Date().toISOString(), data = { ...patch, updatedAt: at, workerStateJson: JSON.stringify(workerState) }
    if (patch.status && row.status !== patch.status) {
      const events = JSON.parse(row.eventsJson || '[]')
      data.eventsJson = JSON.stringify([...events, { status: patch.status, at }])
    }
    if (patch.status === 'succeeded' || patch.status === 'failed') {
      const { token } = await credential.getToken('https://storage.azure.com/.default')
      await finishBatch({ endpoint, tableName: deployments.tableName, token, record: row, lock, patch: data })
      row = { ...row, ...data }; stopped = true
    } else {
      await update(data)
      if (patch.status === 'needsOperator') stopped = true
    }
  })
  try {
    await run({ record, save, guard, cloud, authorize: r => currentApp(apps, r),
      target: async (_app, slot = 'target') => {
        const mapping = await optional(deployments, app, slot)
        if (mapping && typeof mapping.resourceId !== 'string') throw fail('TARGET_NOT_OWNED')
        return mapping
      },
      claimTarget: async (_app, resourceId, slot = 'target') => exclusive(async () => {
        const lock = await checkLease()
        await deployments.submitTransaction([
          ['update', { partitionKey: app, rowKey: 'active', deploymentId: id }, 'Merge', { etag: lock.etag }],
          ['update', { ...key, leaseUntil: leaseExpiry() }, 'Merge', { etag: row.etag }],
          ['create', { partitionKey: app, rowKey: slot, resourceId, originDeploymentId: id }],
        ])
        const fresh = await deployments.getEntity(app, id)
        if (!concrete(fresh.etag) || fresh.leaseOwner !== owner) inactive()
        row = fresh
      }),
      link: async (r, upstream, etag, marker) => {
        const { etag: current, candidateDeploymentId: _previousMarker, ...live } = await currentApp(apps, r)
        if (!concrete(etag) || current !== etag) throw fail('UPSTREAM_CONFLICT')
        const changed = await apps.updateEntity({ partitionKey: 'v1', rowKey: app, ...(marker && { candidateDeploymentId: marker }), data: JSON.stringify({
          ...live, staticUpstream: upstream, updatedAt: new Date().toISOString(), updatedBy: r.requesterOid,
        }) }, 'Replace', { etag })
        return changed.etag
      },
    })
  } finally { stopped = true; clearInterval(timer); await tail }
  if (terminal.has(row.status)) await ack()
}

function storageEndpoint(value, service, path) {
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
  if (!env.DEPLOYMENT_CANDIDATE_RESOURCE_GROUP_ID || env.DEPLOYMENT_PILOT_ENABLED !== 'true') throw fail('PILOT_DISABLED')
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
