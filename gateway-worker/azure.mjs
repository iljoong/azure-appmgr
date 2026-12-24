import { createHash } from 'node:crypto'
import { parse } from 'parse5'
import { ContainerRegistryClient, KnownContainerRegistryAudience } from '@azure/container-registry'
import { fail, validDigest, validId } from './worker.mjs'

const acrApi = '2025-03-01-preview', acaApi = '2025-01-01'
function revisionScale(scale) {
  // ARM may omit the zero minimum while returning the default maximum.
  if ((scale?.minReplicas ?? 0) === 0 && (scale?.maxReplicas ?? 10) === 10)
    return { ...scale, minReplicas: 1, maxReplicas: 2 }
  return scale
}
const check = (v, code = 'INVALID_CONFIGURATION') => { if (!v) throw fail(code); return v }
// Compare observations, not ARM response field order. This is not a server-side write condition.
const fingerprint = value => createHash('sha256').update(JSON.stringify(value, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v
)).digest('hex')
const sameId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()

async function boundedBody(response, limit) {
  const reader = response.body?.getReader()
  check(reader, 'INVALID_ASSET')
  const chunks = []
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > limit) { await reader.cancel(); throw fail('INVALID_ASSET') }
    chunks.push(value)
  }
  check(bytes, 'INVALID_ASSET')
  return Buffer.concat(chunks, bytes)
}

export async function verifySite(origin, app, fetcher = fetch, { retryColdStart = false } = {}) {
  const base = `${origin}/app/${app}/`
  const read = async (url, kind, limit) => {
    const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(15000), credentials: 'omit' })
    const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    check(response.status === 200 && kind.test(type), 'INVALID_ASSET')
    return boundedBody(response, limit)
  }
  const readPage = () => read(base, /^text\/html$/, 512 * 1024)
  const page = await readPage().catch(error => {
    if (!retryColdStart || error.name !== 'TimeoutError') throw error
    return readPage()
  })
  const doc = parse(page.toString('utf8'))
  const stack = [doc], assets = new Map()
  let hasScript = false
  while (stack.length) {
    const el = stack.pop()
    for (const child of el.childNodes ?? []) stack.push(child)
    const attrs = Object.fromEntries((el.attrs ?? []).map(({ name, value }) => [name, value]))
    check(el.tagName !== 'base' && !attrs.srcset, 'INVALID_ASSET')
    const rel = (attrs.rel ?? '').toLowerCase().split(/\s+/)
    let ref, kind
    if (el.tagName === 'script' && attrs.src) { ref = attrs.src; kind = /^(?:application|text)\/(?:java|ecma)script$/; hasScript = true }
    else if (el.tagName === 'link' && rel.includes('stylesheet')) { ref = attrs.href; kind = /^text\/css$/ }
    else if (el.tagName === 'link' && rel.includes('modulepreload')) { ref = attrs.href; kind = /^(?:application|text)\/(?:java|ecma)script$/ }
    else if (el.tagName === 'img' || (el.tagName === 'link' && rel.includes('icon'))) { ref = attrs.src ?? attrs.href; kind = /^image\// }
    if (!kind) continue
    check(typeof ref === 'string' && ref && !/\\|%2f|%5c/i.test(ref), 'INVALID_ASSET')
    const u = new URL(ref, base)
    check(u.origin === origin && !u.username && !u.password && u.pathname.startsWith(`/app/${app}/`), 'INVALID_ASSET')
    check(!assets.has(u.href) || assets.get(u.href).source === kind.source, 'INVALID_ASSET')
    assets.set(u.href, kind)
    check(assets.size <= 64, 'INVALID_ASSET')
  }
  check(hasScript, 'INVALID_ASSET')
  const build = createHash('sha256').update(page)
  let budget = 32 * 1024 * 1024
  for (const [url, type] of assets) {
    const bytes = await read(url, type, Math.min(budget, 8 * 1024 * 1024))
    check(!/^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(bytes.subarray(0, 512).toString('utf8')), 'INVALID_ASSET')
    budget -= bytes.length
    build.update(`\n${bytes.length}:`).update(bytes)
  }
  return build.digest('hex')
}

export function createAzureCloud({ env, credential, fetcher = fetch, acrClient, policy, verifyPolicy }) {
  const task = env.DEPLOYMENT_ACR_TASK_ID, environment = env.DEPLOYMENT_ACA_ENVIRONMENT_ID
  const pull = env.DEPLOYMENT_PULL_IDENTITY_ID, registry = env.DEPLOYMENT_ACR_LOGIN_SERVER, domain = env.DEPLOYMENT_ACA_DOMAIN
  const rg = '^/subscriptions/[a-f0-9-]{36}/resourceGroups/[\\w().-]+/providers/'
  check(new RegExp(`${rg}Microsoft\\.ContainerRegistry/registries/[a-z0-9]{5,50}/tasks/[\\w-]+$`, 'i').test(task))
  check(new RegExp(`${rg}Microsoft\\.App/managedEnvironments/[\\w-]+$`, 'i').test(environment))
  check(new RegExp(`${rg}Microsoft\\.ManagedIdentity/userAssignedIdentities/[\\w-]+$`, 'i').test(pull))
  check(/^[a-z0-9][a-z0-9-]*\.azurecr\.io$/.test(registry) && /^[a-z0-9.-]+\.azurecontainerapps\.io$/.test(domain))
  const group = env.DEPLOYMENT_APPS_RESOURCE_GROUP_ID
  check(/^\/subscriptions\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\/resourceGroups\/[\w().-]{1,90}$/i.test(group) &&
    !group.endsWith('.') && sameId(group.split('/')[2], environment.split('/')[2]))
  check(env.DEPLOYMENT_ACA_TAGS_VERIFIED === 'true', 'ACA_PRECONDITIONS_UNVERIFIED')
  check(env.DEPLOYMENT_SINGLE_WRITER_VERIFIED === 'true', 'SINGLE_WRITER_REQUIRED')
  const mode = env.DEPLOYMENT_AUTO_PREPARE?.trim() || 'false'
  check(['true', 'false'].includes(mode))
  const auto = mode === 'true'
  const autoDelete = env.DEPLOYMENT_AUTO_DELETE?.trim() || 'false'
  check(autoDelete === 'false' || (autoDelete === 'true' && auto))
  const manualDeactivate = env.DEPLOYMENT_MANUAL_DEACTIVATE?.trim() || mode
  check(manualDeactivate === 'false' || (manualDeactivate === 'true' && auto))
  const location = env.DEPLOYMENT_ACA_LOCATION, bootstrapImage = env.DEPLOYMENT_BOOTSTRAP_IMAGE
  const names = value => value?.trim() ? value.split(',').map(s => s.trim()) : []
  const source = env.DEPLOYMENT_POLICY_SOURCE ?? 'env'
  check(['env', 'registry'].includes(source))
  const scoped = source === 'registry'
  if (scoped) check(policy && ['manual', 'automatic'].includes(policy.provisioning) &&
    typeof policy.autoCleanup === 'boolean' && (auto || policy.provisioning === 'manual'))
  const managed = new Set(scoped ? (policy.provisioning === 'manual' ? [policy.app] : []) : names(env.DEPLOYMENT_MANAGED_APPS))
  const reserved = new Set(['bootstrap', 'ikgw-build-input', ...names(env.DEPLOYMENT_RESERVED_APPS)])
  for (const name of reserved) check(/^[a-z0-9][a-z0-9._/-]*$/.test(name) && !managed.has(name))
  const eligible = name => typeof name === 'string' && /^[a-z](?![a-z0-9-]*--)[a-z0-9-]{0,29}[a-z0-9]$/.test(name) &&
    !name.endsWith('-stage') && !reserved.has(name)
  for (const name of managed) check(eligible(name))
  if (scoped) check(eligible(policy.app))
  if (auto) {
    check(env.DEPLOYMENT_RESERVED_APPS?.trim() && location && /^[a-z0-9]+$/.test(location))
    for (const resource of [environment, pull, task])
      check(!sameId(group, resource.split('/').slice(0, 5).join('/')))
    const prefix = `${registry}/bootstrap@`
    check(registry === `${task.split('/')[8].toLowerCase()}.azurecr.io` &&
      bootstrapImage?.startsWith(prefix) && validDigest(bootstrapImage.slice(prefix.length)))
  } else check(managed.size)
  // The offline maintenance CLI shares this adapter, but not the Worker's automatic scope.
  const automatic = app => auto && !env.MAINTENANCE_CLIENT_ID && (!scoped || policy.app === app) && eligible(app) && !managed.has(app)
  const deleteAllowed = app => managed.has(app) || (autoDelete === 'true' && automatic(app))
  const cleanup = new Set(scoped ? [] : names(env.DEPLOYMENT_CLEANUP_APPS))
  for (const name of cleanup) check(managed.has(name))
  if (scoped && policy.autoCleanup && (manualDeactivate === 'true' || (managed.has(policy.app) && policy.cleanupAuthorized === true)))
    cleanup.add(policy.app)
  const manualDeactivateAllowed = app => cleanup.has(app) ||
    (manualDeactivate === 'true' && (managed.has(app) || automatic(app)))
  const registryId = task.slice(0, task.toLowerCase().lastIndexOf('/tasks/'))
  const targetId = app => {
    check(managed.has(app) || automatic(app), 'APP_NOT_AUTHORIZED')
    return `${group}/providers/Microsoft.App/containerApps/${app}`
  }
  const host = name => `${name}.internal.${domain}`
  const taskRunId = r => {
    check(validId(r.deploymentId) && r.deploymentId.split('.')[0] === r.app, 'INVALID_DEPLOYMENT')
    return `${registryId}/taskRuns/d${r.deploymentId.split('.')[1].replaceAll('-', '')}`
  }
  const request = r => {
    check(/^"0x[a-f0-9]+"$/i.test(r.sourceEtag) && r.blobName === `${r.deploymentId}.tar.gz`, 'INVALID_SOURCE')
    return { type: 'TaskRunRequest', taskId: task, overrideTaskStepProperties: { values: Object.entries({
      blob_name: r.blobName, source_etag: r.sourceEtag.slice(1, -1), image_name: r.app,
      ...(r.tagPrefix && { tag_prefix: r.tagPrefix }),
    }).map(([name, value]) => ({ name, value, isSecret: false })) } }
  }
  async function arm(id, version, { method = 'GET', body, optional = false } = {}) {
    const token = await credential.getToken('https://management.azure.com/.default')
    if (scoped && method !== 'GET') check(await verifyPolicy?.(policy), 'TARGET_CHANGED')
    const res = await fetcher(`https://management.azure.com${id}${version ? `?api-version=${version}` : ''}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(45000),
      headers: { Authorization: `Bearer ${token.token}`, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    })
    if (res.status === 404 && optional) return null
    check(res.ok, res.status === 412 || res.status === 409 ? 'TARGET_CHANGED' : 'REMOTE_INDETERMINATE')
    if (method !== 'GET') return
    return check(await res.json(), 'REMOTE_INDETERMINATE')
  }
  async function readApp(r, { provisioning = false } = {}) {
    const id = targetId(r.app), cur = await arm(id, acaApi, { optional: true })
    if (!cur) return null
    const p = cur.properties, c = p?.configuration, ing = c?.ingress
    if (provisioning && p?.provisioningState !== 'Succeeded') {
      check(sameId(cur.id, id) && !['Failed', 'Canceled', 'Cancelled'].includes(p?.provisioningState), 'TARGET_CHANGED')
      return { id, ready: false }
    }
    const identities = Object.keys(cur.identity?.userAssignedIdentities ?? {})
    check(sameId(cur.id, id) && sameId(p?.environmentId ?? p?.managedEnvironmentId, environment) &&
      cur.identity?.type === 'UserAssigned' && identities.length === 1 && sameId(identities[0], pull) &&
      c?.registries?.length === 1 && sameId(c.registries[0].identity, pull) && c.registries[0].server === registry &&
      c.activeRevisionsMode === 'Multiple' && ing?.external === false && !ing.allowInsecure && ing.targetPort === 8080 &&
      ing.fqdn === host(r.app) && p.template?.containers?.length === 1 && p.template.containers[0].name === r.app &&
      !p.template.initContainers?.length && !p.template.volumes?.length, 'UNSAFE_TARGET')
    const tags = cur.tags ?? {}, generation = tags['appmgr-generation'], change = tags['appmgr-change']
    const owner = change?.split('/')[0]
    check(tags['appmgr-managed'] === 'true' && tags['appmgr-app'] === r.app &&
      validId(generation) && generation.startsWith(`${r.app}.`) &&
      (change === `${generation}/bootstrap` || (validId(owner) && owner.startsWith(`${r.app}.`) && change === `${owner}/switch`)),
    'TARGET_CHANGED')
    const templateHash = fingerprint([p.template, p.latestRevisionName])
    const snapshot = fingerprint([tags, cur.identity, c, templateHash])
    return { id, snapshot, templateHash, generation, upstream: `https://${ing.fqdn}`, stageUpstream: `https://${host(`${r.app}---stage`)}`,
      revision: p.latestRevisionName, traffic: ing.traffic, template: p.template, ready: p.provisioningState === 'Succeeded',
      readyRevision: p.latestReadyRevisionName, tags, change, marker: tags['appmgr-operation'] }
  }
  async function unchanged(r, snapshot) {
    check(snapshot, 'TARGET_CHANGED')
    const cur = await readApp(r)
    check(cur?.ready && cur.snapshot === snapshot, 'TARGET_CHANGED')
    return cur
  }
  async function patch(r, snapshot, step, properties, original) {
    const cur = await unchanged(r, snapshot)
    const marker = `${r.deploymentId}/${step}`
    const tags = { ...cur.tags, 'appmgr-operation': marker }
    if (step === 'switch') tags['appmgr-change'] = marker
    if (step === 'restore') tags['appmgr-change'] = check(original, 'TARGET_CHANGED')
    await arm(cur.id, acaApi, { method: 'PATCH', body: { tags, properties: properties(cur) } })
  }
  return {
    registry, targetId, automatic, deleteAllowed, bootstrapImage, app: readApp, registryPolicy: scoped,
    manualDeactivateAllowed, cleanupAllowed: app => cleanup.has(app),
    async createApp(r, generation) {
      const { app } = r
      check(automatic(app) && r.autoPrepare === true && r.operation === 'deploy' &&
        validId(generation) && generation.startsWith(`${app}.`), 'APP_NOT_AUTHORIZED')
      await arm(targetId(app), acaApi, { method: 'PUT', body: {
        location,
        tags: { 'appmgr-managed': 'true', 'appmgr-app': app, 'appmgr-generation': generation, 'appmgr-change': `${generation}/bootstrap` },
        identity: { type: 'UserAssigned', userAssignedIdentities: { [pull]: {} } },
        properties: {
          environmentId: environment,
          configuration: {
            activeRevisionsMode: 'Multiple', registries: [{ server: registry, identity: pull }],
            ingress: { external: false, allowInsecure: false, targetPort: 8080,
              traffic: [{ revisionName: `${app}--bootstrap`, weight: 100 }] },
          },
          template: { revisionSuffix: 'bootstrap', scale: { minReplicas: 1, maxReplicas: 2 },
            containers: [{ name: app, image: bootstrapImage, resources: { cpu: 0.25, memory: '0.5Gi' } }] },
        },
      } })
    },
    async activate(r, revision, snapshot) {
      check(managed.has(r.app), 'APP_NOT_AUTHORIZED')
      check(r.operation === 'rollback' && r.requesterAdmin && revision === r.targetRevision &&
        revision.startsWith(`${r.app}--`) && /^[a-z0-9-]+$/.test(revision), 'UNSAFE_TARGET')
      const current = await unchanged(r, snapshot)
      await arm(`${current.id}/revisions/${revision}/activate`, acaApi, { method: 'POST' })
    },
    async deactivate(r, revision, snapshot, guard) {
      if (r.operation === 'deactivate') check(r.requesterAdmin === true && manualDeactivateAllowed(r.app), 'APP_NOT_AUTHORIZED')
      else if (r.operation === 'cleanup') check(cleanup.has(r.app), 'APP_NOT_AUTHORIZED')
      else check(managed.has(r.app), 'APP_NOT_AUTHORIZED')
      const current = await unchanged(r, snapshot)
      check(revision.startsWith(`${r.app}--`) &&
        /^[a-z0-9-]+$/.test(revision) && current.revision !== revision &&
        !current.traffic.some(t => t.revisionName === revision), 'TARGET_CHANGED')
      await guard?.()
      await arm(`${current.id}/revisions/${revision}/deactivate`, acaApi, { method: 'POST' })
    },
    async removeApp(r, snapshot) {
      check(deleteAllowed(r.app) && r.operation === 'delete' && r.requesterAdmin === true, 'APP_NOT_AUTHORIZED')
      const current = await unchanged(r, snapshot)
      check(current.generation === r.generation && (!automatic(r.app) || current.change.endsWith('/switch')), 'TARGET_CHANGED')
      await arm(current.id, acaApi, { method: 'DELETE' })
    },
    async listRevisions(r) {
      const path = `${targetId(r.app)}/revisions`
      let next = `${path}?api-version=${acaApi}`
      const seen = new Set(), items = []
      while (next) {
        const url = new URL(next, 'https://management.azure.com')
        check(url.origin === 'https://management.azure.com' && !url.username && !url.password &&
          sameId(url.pathname, path) && !seen.has(url.href), 'INVALID_REVISION_PAGE')
        seen.add(url.href)
        const page = await arm(url.pathname + url.search)
        check(Array.isArray(page.value) && (page.nextLink == null || typeof page.nextLink === 'string'), 'INVALID_REVISION_PAGE')
        items.push(...page.value)
        next = page.nextLink
      }
      return items
    },
    async findRun(r, { preflight = false } = {}) {
      const id = taskRunId(r), taskRun = await arm(id, acrApi, { optional: true })
      if (!taskRun) return null
      if (preflight) return true
      const req = taskRun.properties?.runRequest, values = req?.overrideTaskStepProperties?.values
      const expected = request(r).overrideTaskStepProperties.values
      check(sameId(taskRun.id, id) && req?.type === 'TaskRunRequest' && sameId(req.taskId, task) &&
        values?.length === expected.length && expected.every(x =>
          values.some(v => v.name === x.name && v.value === x.value)), 'RUN_MISMATCH')
      return taskRun.properties.runResult?.properties?.runId ?? null
    },
    async getRun(_r, run) {
      const data = await arm(`${registryId}/runs/${run}`, acrApi)
      check(sameId(data.properties?.task ?? '', task) || data.properties?.task === task.split('/').pop(), 'RUN_MISMATCH')
      return data.properties
    },
    async publishedDigest(app, run) {
      const client = acrClient ?? new ContainerRegistryClient(`https://${registry}`, credential, { audience: KnownContainerRegistryAudience.AzureResourceManagerPublicCloud })
      return (await client.getRepository(app).getArtifact(run).getManifestProperties()).digest
    },
    async createRevision(r, digest, revision, snapshot) {
      check(validDigest(digest) && revision.startsWith(`${r.app}--`) && /^[a-z0-9-]+$/.test(revision), 'INVALID_DEPLOYMENT')
      await patch(r, snapshot, 'revision', ({ template }) => ({ template: {
        ...template, scale: revisionScale(template.scale), revisionSuffix: revision.slice(r.app.length + 2),
        containers: [{ ...template.containers[0], image: `${registry}/${r.app}@${digest}` }],
      } }))
    },
    async traffic(r, traffic, snapshot, step, original) {
      await patch(r, snapshot, step, () => ({ configuration: { ingress: { traffic } } }), original)
    },
    async revision(r, revision) {
      check(revision.startsWith(`${r.app}--`) && /^[a-z0-9-]+$/.test(revision), 'UNSAFE_TARGET')
      const id = `${targetId(r.app)}/revisions/${revision}`, resource = await arm(id, acaApi, { optional: true })
      if (!resource) return null
      const p = resource.properties
      check(sameId(resource.id, id) && resource.name === revision &&
        (p.fqdn === host(revision) || (p.active === false && !p.fqdn)), 'UNSAFE_TARGET')
      check(!['Failed', 'ProvisioningFailed'].includes(p.provisioningState) &&
        !['Failed', 'ActivationFailed'].includes(p.runningState), 'REVISION_FAILED')
      return { active: p.active, ready: p.active === true && p.healthState === 'Healthy' && p.provisioningState === 'Provisioned' &&
        ['Running', 'RunningAtMaxScale', 'ScaledToZero'].includes(p.runningState) && p.template?.containers?.length === 1, image: p.template?.containers?.[0]?.image }
    },
    async probe(r, revision) {
      const origin = `https://${host(revision)}`
      const prod = await verifySite(origin, r.app, fetcher, { retryColdStart: true })
      const stage = await verifySite(origin, `${r.app}-stage`, fetcher)
      return { prod, stage }
    },
    // A promotion warms the candidate, but the former PROD may still be scaled to zero.
    probeRoute: (r, { label, preview }) => verifySite(`https://${host(label ? `${r.app}---stage` : r.app)}`,
      preview ? `${r.app}-stage` : r.app, fetcher, { retryColdStart: r.operation === 'promote' && preview && label }),
  }
}
