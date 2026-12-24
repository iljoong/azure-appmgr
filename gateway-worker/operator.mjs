import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { AzureCliCredential, ManagedIdentityCredential } from '@azure/identity'
import { TableClient } from '@azure/data-tables'
import { ContainerRegistryClient, KnownContainerRegistryAudience } from '@azure/container-registry'
import { createAzureCloud } from './azure.mjs'
import { storageEndpoint } from './job.mjs'
import { drain, migrate, retention } from './maintenance.mjs'
import { fail, matchesRelease, validDigest } from './worker.mjs'

async function absent(table, pk, key) {
  try { await table.getEntity(pk, key) } catch (e) {
    if (e.statusCode === 404 && e.code !== 'TableNotFound') return
    throw e
  }
  throw fail('CONFLICT')
}

const fingerprint = plan => createHash('sha256').update(JSON.stringify(plan)).digest('hex')

export async function maintain({ action, app, digest, developers, apply, stopped, fleetVerified, apps, deployments, cloud, repository,
  provisioning, autoCleanup = false, cleanupAuthorized = false }) {
  const record = { app }
  const target = cloud.targetId(app)
  const confirming = action === 'route-confirm'
  const cancelling = action === 'route-cancel'
  let pending
  if (confirming || cancelling) {
    const owner = cancelling ? stopped : fleetVerified
    pending = await deployments.getEntity(app, 'active')
    if (!['route-revision', 'route-legacy'].includes(pending.action) || !pending.etag || pending.etag === '*' ||
        !/^maintenance\.[0-9a-f-]{36}$/.test(owner) || pending.deploymentId !== owner ||
        !pending.sourceEtag || pending.sourceEtag === '*' || !pending.resultHash) throw fail('TARGET_CHANGED')
    action = pending.action
  }
  if (action === 'unlock') {
    const lock = await deployments.getEntity(app, 'active')
    if (lock.routingVersion || ['route-revision', 'route-legacy'].includes(lock.action) ||
        !/^maintenance\.[0-9a-f-]{36}$/.test(stopped) || stopped !== lock.deploymentId ||
        !lock.etag || lock.etag === '*' || !(Date.parse(lock.startedAt) < Date.now() - 30 * 60_000))
      throw fail('LOCK_NOT_RECOVERABLE')
    const plan = { action, app, target, stopped, etag: lock.etag }
    const confirm = fingerprint(plan)
    if (apply === undefined) return { ...plan, confirm }
    if (apply !== confirm) throw fail('PLAN_CHANGED')
    await deployments.deleteEntity(app, 'active', { etag: lock.etag })
    return { action, app, applied: true }
  }
  const routing = action === 'route-revision' || action === 'route-legacy'
  const importing = action === 'policy-import'
  if (!routing && !importing && !['migrate', 'retain', 'purge-images'].includes(action)) throw fail('INVALID_OPERATION')
  const migration = action === 'migrate'
  const purge = action === 'purge-images'
  if (!pending) await absent(deployments, app, 'active')
  const entity = await apps.getEntity('v1', app)
  const row = JSON.parse(entity.data)
  const aca = await cloud.app(record)
  if (!entity.etag || entity.etag === '*' || row.app !== app || !aca?.ready || aca.id !== target ||
      !aca.change || !aca.generation || !aca.snapshot) throw fail('TARGET_CHANGED')
  const plan = { action, app, target, etag: entity.etag, snapshot: aca.snapshot, generation: aca.generation, change: aca.change }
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
  if (importing) {
    if (row.deploymentPolicy !== undefined) throw fail('POLICY_EXISTS')
    if (!matchesRelease(aca, row.release) || !['manual', 'automatic'].includes(provisioning) ||
        typeof autoCleanup !== 'boolean' || typeof cleanupAuthorized !== 'boolean' ||
        (autoCleanup && !cleanupAuthorized) || (cleanupAuthorized && provisioning !== 'manual')) throw fail('INVALID_POLICY')
    plan.deploymentPolicy = { provisioning, autoCleanup }
    plan.cleanupAuthorized = cleanupAuthorized
    next = { ...row, deploymentPolicy: plan.deploymentPolicy }
    if (cleanupAuthorized) next.release = { ...row.release, cleanupAuthorized: true }
  } else if (routing) {
    const release = row.release
    const current = release?.routing
    const mode = action.slice(6)
    if (!matchesRelease(aca, release) ||
        (release.prodRevision ? row.stage !== 'live' || ![aca.upstream, `${aca.upstream}/`].includes(row.staticUpstream)
          : row.stage !== 'dev' || row.staticUpstream != null) ||
        release.stageUpstream !== (release.stageRevision === release.prodRevision ? aca.upstream : aca.stageUpstream) ||
        (current !== undefined && (!current || !['legacy', 'revision'].includes(current.mode) ||
          current.generation !== aca.generation || !Number.isSafeInteger(current.version) || current.version < 1)))
      throw fail('TARGET_CHANGED')
    plan.routing = confirming ? current : { mode, version: (current?.version ?? 0) + 1, generation: aca.generation }
    const roles = release.prodRevision ? ['prod', 'stage'] : ['stage']
    for (const role of roles) plan[role] = { revision: release[`${role}Revision`], digest: release[`${role}Digest`] }
    if (pending && (pending.generation !== aca.generation || pending.snapshot !== aca.snapshot ||
        pending.confirm !== fingerprint({ ...plan, etag: pending.sourceEtag }))) throw fail('TARGET_CHANGED')
    if (confirming) {
      if (entity.etag === pending.sourceEtag || fingerprint(row) !== pending.resultHash ||
          current?.mode !== mode || current.version !== pending.routingVersion) throw fail('TARGET_CHANGED')
    } else {
      next = { ...row, release: { ...release, routing: plan.routing } }
      if (cancelling) {
        const fenced = entity.routingCancelled === stopped && entity.etag !== pending.sourceEtag
        if ((!fenced && entity.etag !== pending.sourceEtag) || plan.routing.version !== pending.routingVersion ||
            (current?.mode ?? 'legacy') === mode || fingerprint(next) !== pending.resultHash) throw fail('TARGET_CHANGED')
        const cancel = { ...plan, action: 'route-cancel', stopped, lockEtag: pending.etag }
        const confirm = fingerprint(cancel)
        if (apply === undefined) return { ...cancel, confirm }
        if (apply !== confirm) throw fail('PLAN_CHANGED')
        if ((await deployments.getEntity(app, 'active')).etag !== pending.etag) throw fail('TARGET_CHANGED')
        // Advance the source ETag before unlocking, so an in-flight routing write cannot land later.
        if (!fenced) {
          const saved = await apps.updateEntity({ partitionKey: 'v1', rowKey: app, data: entity.data,
            routingCancelled: stopped }, 'Merge', { etag: entity.etag })
          if (!saved.etag || saved.etag === '*' || saved.etag === pending.sourceEtag) throw fail('LOCK_UNKNOWN')
        }
        await deployments.deleteEntity(app, 'active', { etag: pending.etag })
        return { action: 'route-cancel', app, applied: true }
      }
      if ((current?.mode ?? 'legacy') === mode) throw fail('ALREADY_CONFIGURED')
    }
    for (const role of roles) {
      const { revision, digest: expected } = plan[role]
      const actual = await cloud.revision(record, revision)
      if (!actual?.ready || !validDigest(expected) || actual.image !== `${cloud.registry}/${app}@${expected}`) throw fail('IMAGE_MISMATCH')
      const direct = await cloud.probe(record, revision)
      const legacy = await cloud.probeRoute(record, { preview: role === 'stage', label: role === 'stage' && revision !== release.prodRevision })
      if (!legacy || direct?.[role] !== legacy) throw fail('ROUTE_MISMATCH')
    }
    if (confirming) {
      const check = async () => {
        if ((await deployments.getEntity(app, 'active')).etag !== pending.etag ||
            (await apps.getEntity('v1', app)).etag !== entity.etag) throw fail('TARGET_CHANGED')
      }
      await drain(deployments, app, check, 60, { exceptVersion: current.version })
      await check()
      if ((await cloud.app(record)).snapshot !== aca.snapshot) throw fail('TARGET_CHANGED')
      await deployments.deleteEntity(app, 'active', { etag: pending.etag })
      return { action, app, applied: true, routing: current }
    }
  } else if (migration) {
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
    if (!matchesRelease(aca, row.release)) throw fail('TARGET_CHANGED')
    plan.candidates = await candidates()
  }
  const confirm = fingerprint(plan)
  if (apply === undefined) return { ...plan, confirm }
  if (apply !== confirm) throw fail('PLAN_CHANGED')
  const owner = `maintenance.${randomUUID()}`
  const lock = await deployments.createEntity({ partitionKey: app, rowKey: 'active', deploymentId: owner,
    ...(routing && { generation: aca.generation, snapshot: aca.snapshot, routingVersion: plan.routing.version,
      sourceEtag: entity.etag, resultHash: fingerprint(next) }),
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
    if (!current?.ready || current.snapshot !== aca.snapshot) throw fail('TARGET_CHANGED')
  }
  let unlock = true
  try {
    if (importing) {
      await verify()
      await apps.updateEntity({ partitionKey: 'v1', rowKey: app, data: JSON.stringify(next) }, 'Merge', { etag: entity.etag })
      return { action, app, applied: true, deploymentPolicy: plan.deploymentPolicy }
    }
    if (routing) {
      await verify()
      // Keep the writer lock on an ambiguous commit or incomplete old-route drain.
      unlock = false
      const saved = await apps.updateEntity({ partitionKey: 'v1', rowKey: app, data: JSON.stringify(next) }, 'Merge', { etag: entity.etag })
      if (!saved.etag || saved.etag === '*') throw fail('LOCK_UNKNOWN')
      entity.etag = saved.etag
      await drain(deployments, app, guard, 60, { exceptVersion: plan.routing.version })
      await verify()
      return { action, app, owner, awaitingFleetVerification: true, routing: plan.routing }
    }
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
        else await cloud.deactivate(record, candidate, aca.snapshot)
      }
    }
    return { action, app, applied: true }
  } finally {
    if (unlock) await deployments.deleteEntity(app, 'active', { etag: lock.etag })
  }
}

export function operatorContext(env, auth, action, app) {
  if (auth === undefined && env.MAINTENANCE_CLIENT_ID && env.MAINTENANCE_CLIENT_ID !== env.AZURE_CLIENT_ID)
    return { env, credential: new ManagedIdentityCredential({ clientId: env.MAINTENANCE_CLIENT_ID }) }
  const local = auth === 'cli' && action === 'policy-import'
  const internal = auth === 'worker' && env.AZURE_CLIENT_ID &&
    ['route-revision', 'route-legacy', 'route-confirm', 'route-cancel'].includes(action)
  if ((!local && !internal) || !/^[a-z][a-z0-9-]{0,29}[a-z0-9]$/.test(app)) throw fail('INVALID_CONFIGURATION')
  return {
    env: { ...env, DEPLOYMENT_MANAGED_APPS: app, DEPLOYMENT_CLEANUP_APPS: '', DEPLOYMENT_AUTO_PREPARE: 'false',
      DEPLOYMENT_AUTO_DELETE: 'false', DEPLOYMENT_MANUAL_DEACTIVATE: 'false' },
    credential: local ? new AzureCliCredential() : new ManagedIdentityCredential({ clientId: env.AZURE_CLIENT_ID }),
  }
}

async function main(env) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    auth: { type: 'string' }, apply: { type: 'string' }, digest: { type: 'string' }, developer: { type: 'string', multiple: true },
    'exclusive-repository': { type: 'string' },
    stopped: { type: 'string' },
    'fleet-verified': { type: 'string' },
    provisioning: { type: 'string' }, 'auto-cleanup': { type: 'boolean' }, 'cleanup-authorized': { type: 'boolean' },
  } })
  const [action, app] = positionals
  if (positionals.length !== 2 ||
      (env.DEPLOYMENT_TABLE_NAME && env.DEPLOYMENT_TABLE_NAME !== 'deployments'))
    throw fail('INVALID_CONFIGURATION')
  const context = operatorContext(env, values.auth, action, app)
  const { credential } = context
  // Offline maintenance always uses an explicit, independently scoped target list.
  const cloud = createAzureCloud({ env: { ...context.env, DEPLOYMENT_POLICY_SOURCE: 'env' }, credential })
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
    provisioning: values.provisioning, autoCleanup: values['auto-cleanup'], cleanupAuthorized: values['cleanup-authorized'],
    developers: values.developer, digest: values.digest, apply: values.apply, stopped: values.stopped,
    fleetVerified: values['fleet-verified'] }), null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.env).catch(e => { console.error(e.safeCode ?? 'MAINTENANCE_FAILED'); process.exitCode = 1 })
