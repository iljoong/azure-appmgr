import { appFromDeploymentId, canDeploy, deploymentTargetValid, firstAutomaticDeployment } from './deployment-api.mjs'
import { guid, matchesOid } from './registry/members.mjs'

export async function submitGatewayBuild(options) {
  const { row, table, task, location, getApp, credential, fetcher = fetch } = options
  const { app, deploymentId: id } = row
  if (row.tagPrefix !== undefined && (!/^git-[0-9a-f]{7}-$/.test(row.tagPrefix) ||
    row.tagPrefix !== `git-${row.commit?.slice(0, 7)}-`)) return
  if (!options.acaVerified || row.operation !== 'deploy' || app === 'ikgw-build-input' || row.partitionKey !== app || row.rowKey !== id || appFromDeploymentId(id) !== app ||
    row.status !== 'building' || !row.gatewayBuildRequested || row.runId || !guid.test(row.requesterOid) ||
    !(Date.parse(row.leaseUntil) > Date.now()) || row.blobName !== `${id}.tar.gz` || !/^"0x[0-9a-f]+"$/i.test(row.sourceEtag)) return
  const lock = await table.getEntity(app, 'active')
  if (lock.deploymentId !== id || lock.gatewayBuildId || !lock.etag || lock.etag === '*') return
  const current = await getApp(app)
  if (current?.app !== app || !row.appEtag || current.etag !== row.appEtag || !canDeploy(options, app, current)) return
  if ((row.autoPrepare === true) !== firstAutomaticDeployment(options, current) || !await deploymentTargetValid(current, getApp)) return
  const development = current.stage === 'dev' ? current : current.stage === 'live' && current.release?.development
  if (!development || !matchesOid(development.members, row.requesterOid)) return
  const { token } = await credential.getToken('https://management.azure.com/.default')
  // Claim once before the ARM write. A timeout is not permission to submit a second run.
  await table.updateEntity({ partitionKey: app, rowKey: 'active', gatewayBuildId: id }, 'Merge', { etag: lock.etag })
  const registry = task.slice(0, task.toLowerCase().lastIndexOf('/tasks/'))
  const url = `https://management.azure.com${registry}/taskRuns/d${id.split('.')[1].replaceAll('-', '')}?api-version=2025-03-01-preview`
  const values = Object.entries({ blob_name: row.blobName, source_etag: row.sourceEtag.slice(1, -1), image_name: app,
    ...(row.tagPrefix && { tag_prefix: row.tagPrefix }) })
    .map(([name, value]) => ({ name, value, isSecret: false }))
  const res = await fetcher(url, { method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(45000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'If-None-Match': '*' },
    body: JSON.stringify({ location, properties: { runRequest: { type: 'TaskRunRequest', taskId: task, overrideTaskStepProperties: { values } } } }) })
  if (!res.ok) throw new Error('ACR submission not confirmed')
}
