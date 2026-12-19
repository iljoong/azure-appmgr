import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { ManagedIdentityCredential } from '@azure/identity'
import { TableClient } from '@azure/data-tables'
import { ContainerRegistryClient, KnownContainerRegistryAudience } from '@azure/container-registry'
import { createAzureCloud } from './azure.mjs'
import { storageEndpoint } from './job.mjs'
import { drain, migrate, retention } from './maintenance.mjs'
import { fail } from './worker.mjs'

async function absent(table, pk, key) {
  try { await table.getEntity(pk, key) } catch (e) {
    if (e.statusCode === 404 && e.code !== 'TableNotFound') return
    throw e
  }
  throw fail('CONFLICT')
}

const fingerprint = plan => createHash('sha256').update(JSON.stringify(plan)).digest('hex')

export async function maintain({ action, app, digest, developers, apply, stopped, apps, deployments, cloud, repository }) {
  const record = { app }
  const target = cloud.targetId(app)
  if (action === 'unlock') {
    const lock = await deployments.getEntity(app, 'active')
    if (!/^maintenance\.[0-9a-f-]{36}$/.test(stopped) || stopped !== lock.deploymentId ||
        !lock.etag || lock.etag === '*' || !(Date.parse(lock.startedAt) < Date.now() - 30 * 60_000))
      throw fail('LOCK_NOT_RECOVERABLE')
    const plan = { action, app, target, stopped, etag: lock.etag }
    const confirm = fingerprint(plan)
    if (apply === undefined) return { ...plan, confirm }
    if (apply !== confirm) throw fail('PLAN_CHANGED')
    await deployments.deleteEntity(app, 'active', { etag: lock.etag })
    return { action, app, applied: true }
  }
  if (!['migrate', 'retain', 'purge-images'].includes(action)) throw fail('INVALID_OPERATION')
  const migration = action === 'migrate'
  const purge = action === 'purge-images'
  await absent(deployments, app, 'active')
  const entity = await apps.getEntity('v1', app)
  const row = JSON.parse(entity.data)
  const aca = await cloud.app(record)
  if (!entity.etag || entity.etag === '*' || row.app !== app || !aca?.ready || aca.id !== target ||
      !aca.change || !aca.etag || aca.etag === '*') throw fail('TARGET_CHANGED')
  const plan = { action, app, target, etag: entity.etag, targetEtag: aca.etag, change: aca.change }
  let next
  async function candidates() {
    const revisions = await cloud.listRevisions(record)
    const manifests = []
    if (purge) {
      for await (const m of repository.listManifestProperties()) manifests.push(m)
    }
    const { deactivate, images } = retention(row.release, aca, revisions, manifests)
    return (purge ? images : deactivate).sort()
  }
  if (migration) {
    await absent(apps, 'v1', `${app}-stage`)
    next = migrate(row, aca, digest, developers)
    const revision = next.release.stageRevision
    const actual = await cloud.revision(record, revision)
    if (!actual?.ready || actual.image !== `${cloud.registry}/${app}@${digest}`) throw fail('IMAGE_MISMATCH')
    await cloud.probe(record, revision)
    const live = row.stage === 'live'
    await cloud.probeRoute(record, { preview: !live, label: !live })
    if (live) await cloud.probeRoute(record, { preview: true, label: false })
    Object.assign(plan, { revision, digest, developers, stage: row.stage, source: new URL(row.staticUpstream).origin })
  } else {
    if (row.release?.resourceId !== target || row.release.change !== aca.change || !row.release.generation ||
        !aca.traffic?.length || aca.traffic.some(t => t.latestRevision || !t.revisionName)) throw fail('TARGET_CHANGED')
    plan.candidates = await candidates()
  }
  const confirm = fingerprint(plan)
  if (apply === undefined) return { ...plan, confirm }
  if (apply !== confirm) throw fail('PLAN_CHANGED')
  const owner = `maintenance.${randomUUID()}`
  const lock = await deployments.createEntity({ partitionKey: app, rowKey: 'active', deploymentId: owner,
    action, confirm, startedAt: new Date().toISOString() })
  if (!lock.etag || lock.etag === '*') throw fail('LOCK_UNKNOWN')
  const guard = async () => {
    const current = await deployments.getEntity(app, 'active')
    if (current.deploymentId !== owner || current.etag !== lock.etag ||
        (await apps.getEntity('v1', app)).etag !== entity.etag) throw fail('TARGET_CHANGED')
  }
  const verify = async () => {
    await guard()
    const current = await cloud.app(record)
    if (!current?.ready || current.etag !== aca.etag || current.change !== aca.change) throw fail('TARGET_CHANGED')
  }
  try {
    await drain(deployments, app, guard)
    await verify()
    if (migration) {
      await absent(apps, 'v1', `${app}-stage`)
      await deployments.createEntity({ partitionKey: app, rowKey: `migration.${owner}`, data: entity.data,
        generation: next.release.generation, target, sourceEtag: entity.etag })
      await verify()
      await apps.updateEntity({ partitionKey: 'v1', rowKey: app, data: JSON.stringify({
        ...next, updatedAt: new Date().toISOString(), updatedBy: owner,
      }) }, 'Merge', { etag: entity.etag })
    } else {
      for (const candidate of plan.candidates) {
        if (!(await candidates()).includes(candidate)) throw fail('PLAN_CHANGED')
        await verify()
        if (purge) await repository.getArtifact(candidate).delete()
        else await cloud.deactivate(record, candidate, aca.etag)
      }
    }
    return { action, app, applied: true }
  } finally {
    await deployments.deleteEntity(app, 'active', { etag: lock.etag })
  }
}

async function main(env) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    apply: { type: 'string' }, digest: { type: 'string' }, developer: { type: 'string', multiple: true },
    'exclusive-repository': { type: 'string' },
    stopped: { type: 'string' },
  } })
  const [action, app] = positionals
  if (positionals.length !== 2 || !env.MAINTENANCE_CLIENT_ID || env.MAINTENANCE_CLIENT_ID === env.AZURE_CLIENT_ID ||
      (env.DEPLOYMENT_TABLE_NAME && env.DEPLOYMENT_TABLE_NAME !== 'deployments'))
    throw fail('INVALID_CONFIGURATION')
  const credential = new ManagedIdentityCredential({ clientId: env.MAINTENANCE_CLIENT_ID })
  const cloud = createAzureCloud({ env, credential })
  const endpoint = storageEndpoint(env.REGISTRY_TABLE_ENDPOINT, 'table', false)
  const table = name => new TableClient(endpoint, name, credential, { retryOptions: { maxRetries: 0 } })
  let repository
  if (action === 'purge-images') {
    if (values['exclusive-repository'] !== `${cloud.registry}/${app}`) throw fail('EXCLUSIVE_REPOSITORY_REQUIRED')
    repository = new ContainerRegistryClient(`https://${cloud.registry}`, credential, {
      audience: KnownContainerRegistryAudience.AzureResourceManagerPublicCloud, retryOptions: { maxRetries: 0 },
    }).getRepository(app)
  }
  console.log(JSON.stringify(await maintain({ action, app, cloud, repository, apps: table('apps'), deployments: table('deployments'),
    developers: values.developer, digest: values.digest, apply: values.apply, stopped: values.stopped }), null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.env).catch(e => { console.error(e.safeCode ?? 'MAINTENANCE_FAILED'); process.exitCode = 1 })
