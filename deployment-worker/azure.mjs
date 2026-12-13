import { parse } from 'parse5'
import { ContainerRegistryClient, KnownContainerRegistryAudience } from '@azure/container-registry'
import { fail, validDigest, validId } from './worker.mjs'
import { candidateName } from './pilot.mjs'

const acrApi = '2025-03-01-preview', acaApi = '2025-01-01'
const check = (v, code = 'INVALID_CONFIGURATION') => { if (!v) throw fail(code); return v }
const tag = v => typeof v === 'string' && v !== '*' && v.length > 0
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

export async function verifySite(origin, app, fetcher = fetch) {
  const base = `${origin}/app/${app}/`
  const read = async (url, kind, limit) => {
    const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(15000), credentials: 'omit' })
    const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    check(response.status === 200 && kind.test(type), 'INVALID_ASSET')
    return boundedBody(response, limit)
  }
  const doc = parse((await read(base, /^text\/html$/, 512 * 1024)).toString('utf8'))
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
  let budget = 32 * 1024 * 1024
  for (const [url, type] of assets) {
    const bytes = await read(url, type, Math.min(budget, 8 * 1024 * 1024))
    check(!/^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(bytes.subarray(0, 512).toString('utf8')), 'INVALID_ASSET')
    budget -= bytes.length
  }
}

export function createAzureCloud({ env, credential, fetcher = fetch, acrClient }) {
  const task = env.DEPLOYMENT_ACR_TASK_ID, environment = env.DEPLOYMENT_ACA_ENVIRONMENT_ID
  const pull = env.DEPLOYMENT_PULL_IDENTITY_ID, registry = env.DEPLOYMENT_ACR_LOGIN_SERVER, domain = env.DEPLOYMENT_ACA_DOMAIN
  const rg = '^/subscriptions/[a-f0-9-]{36}/resourceGroups/[\\w().-]+/providers/'
  check(new RegExp(`${rg}Microsoft\\.ContainerRegistry/registries/[a-z0-9]{5,50}/tasks/[\\w-]+$`, 'i').test(task))
  check(new RegExp(`${rg}Microsoft\\.App/managedEnvironments/[\\w-]+$`, 'i').test(environment))
  check(new RegExp(`${rg}Microsoft\\.ManagedIdentity/userAssignedIdentities/[\\w-]+$`, 'i').test(pull))
  check(/^[a-z0-9][a-z0-9-]*\.azurecr\.io$/.test(registry) && /^[a-z0-9.-]+\.azurecontainerapps\.io$/.test(domain))
  const location = check(env.DEPLOYMENT_ACA_LOCATION)
  const registryId = task.slice(0, task.toLowerCase().lastIndexOf('/tasks/'))
  const targetId = app => {
    check(/^[a-z][a-z0-9-]{0,29}[a-z0-9]$/.test(app), 'INVALID_DEPLOYMENT')
    return `${environment.split(/\/managedEnvironments\//i)[0]}/containerApps/${app}`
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
    }).map(([name, value]) => ({ name, value, isSecret: false })) } }
  }
  async function arm(id, version, { method = 'GET', body, headers = {}, optional = false } = {}) {
    const token = await credential.getToken('https://management.azure.com/.default')
    const res = await fetcher(`https://management.azure.com${id}?api-version=${version}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(45000),
      headers: { Authorization: `Bearer ${token.token}`, 'Content-Type': 'application/json', ...headers },
      ...(body && { body: JSON.stringify(body) }),
    })
    if (res.status === 404 && optional) return null
    check(res.ok, res.status === 412 || res.status === 409 ? 'TARGET_CHANGED' : 'REMOTE_INDETERMINATE')
    if (method !== 'GET') return
    const json = await res.json()
    return { ...json, etag: res.headers.get('etag') ?? json.etag }
  }
  const writable = () => check(env.DEPLOYMENT_ACA_CONDITIONS_VERIFIED === 'true', 'ACA_PRECONDITIONS_UNVERIFIED')
  const conditional = etag => { check(tag(etag), 'TARGET_CHANGED'); return { 'If-Match': etag } }
  async function readApp(r) {
    const id = targetId(r.app), cur = await arm(id, acaApi, { optional: true })
    if (!cur) return null
    const p = cur.properties, c = p?.configuration, ing = c?.ingress
    const identities = Object.keys(cur.identity?.userAssignedIdentities ?? {})
    check(sameId(cur.id, id) && sameId(p?.environmentId ?? p?.managedEnvironmentId, environment) &&
      cur.identity?.type === 'UserAssigned' && identities.length === 1 && sameId(identities[0], pull) &&
      c?.registries?.length === 1 && sameId(c.registries[0].identity, pull) && c.registries[0].server === registry &&
      c.activeRevisionsMode === 'Multiple' && ing?.external === false && !ing.allowInsecure && ing.targetPort === 8080 &&
      ing.fqdn === host(r.app) && p.template?.containers?.length === 1 && p.template.containers[0].name === r.app &&
      !p.template.initContainers?.length && !p.template.volumes?.length && tag(cur.etag), 'UNSAFE_TARGET')
    return { id, etag: cur.etag, upstream: `https://${ing.fqdn}`, revision: p.latestRevisionName, traffic: ing.traffic,
      tags: cur.tags ?? {}, origin: cur.tags?.['appmgr-origin'], change: cur.tags?.['appmgr-change'] }
  }
  const changeTags = async (r, etag, step) => {
    const cur = await readApp(r)
    check(cur && cur.etag === etag, 'TARGET_CHANGED')
    return { ...cur.tags, 'appmgr-change': `${r.deploymentId}/${step}` }
  }
  const group = env.DEPLOYMENT_CANDIDATE_RESOURCE_GROUP_ID
  const previousGroup = env.DEPLOYMENT_PREVIOUS_RESOURCE_GROUP_ID
  const trustedApps = env.DEPLOYMENT_TRUSTED_APPS === 'true'
  if (trustedApps) check(group && env.DEPLOYMENT_BUILD_SUBMITTER === 'gateway')
  let pilot
  if (group) {
    const shared = environment.split(/\/providers\//i)[0]
    const subscription = shared.split('/')[2]
    const localGroup = g => /^\/subscriptions\/[a-f0-9-]{36}\/resourceGroups\/[\w().-]+$/i.test(g) &&
      sameId(g.split('/')[2], subscription)
    check(localGroup(group) && env.DEPLOYMENT_PILOT_ENABLED === 'true' &&
      (trustedApps ? sameId(group, `/subscriptions/${subscription}/resourceGroups/test-app-rg`) : !sameId(group, shared)))
    if (previousGroup) check(trustedApps && localGroup(previousGroup))
    const candidateId = (g, name) => `${g}/providers/Microsoft.App/containerApps/${name}`
    const address = id => {
      const name = candidateName(id)
      return { name, id: candidateId(group, name), upstream: `https://${host(name)}` }
    }
    pilot = {
      address,
      matchesPriorTarget(marker, resourceId) {
        const { id, name } = address(marker)
        return sameId(resourceId, id) || Boolean(previousGroup && sameId(resourceId, candidateId(previousGroup, name)))
      },
      async create(r, digest) {
        const { id, name } = address(r.deploymentId)
        check((r.app === 'test-starter' || trustedApps) && r.deploymentId.split('.')[0] === r.app && r.app !== 'ikgw-build-input' && validDigest(digest), 'INVALID_DEPLOYMENT')
        await arm(id, acaApi, { method: 'PUT', body: { location, tags: { 'appmgr-origin': r.deploymentId },
          identity: { type: 'UserAssigned', userAssignedIdentities: { [pull]: {} } }, properties: {
            environmentId: environment, configuration: { activeRevisionsMode: 'Single',
              ingress: { external: false, allowInsecure: false, targetPort: 8080, transport: 'auto' },
              registries: [{ server: registry, identity: pull }] },
            template: { revisionSuffix: 'pilot', containers: [{ name, image: `${registry}/${r.app}@${digest}`,
              resources: { cpu: 0.25, memory: '0.5Gi' }, probes: [{ type: 'Readiness', httpGet: { path: '/healthz', port: 8080 } }] }],
              scale: { minReplicas: 0, maxReplicas: 1 } },
          } } })
      },
      async inspect(r, digest) {
        const { id, name } = address(r.deploymentId)
        const cur = await arm(id, acaApi, { optional: true })
        if (!cur) return null
        const p = cur.properties, c = p?.configuration, ing = c?.ingress
        check(sameId(cur.id, id) && cur.tags?.['appmgr-origin'] === r.deploymentId, 'TARGET_NOT_OWNED')
        check(!['Failed', 'Canceled'].includes(p?.provisioningState), 'CANDIDATE_FAILED')
        if (p?.provisioningState !== 'Succeeded') return { ready: false }
        const ids = Object.keys(cur.identity?.userAssignedIdentities ?? {})
        check(sameId(p.environmentId ?? p.managedEnvironmentId, environment) && c.activeRevisionsMode === 'Single' &&
          cur.identity.type === 'UserAssigned' && ids.length === 1 && sameId(ids[0], pull) &&
          c.registries?.length === 1 && sameId(c.registries[0].identity, pull) && c.registries[0].server === registry &&
          ing?.external === false && !ing.allowInsecure && ing.targetPort === 8080 && ing.fqdn === host(name) &&
          !p.template.initContainers?.length && !p.template.volumes?.length && p.template.containers?.length === 1 &&
          p.template.containers[0].name === name && p.template.containers[0].image === `${registry}/${r.app}@${digest}`, 'UNSAFE_TARGET')
        return { ready: p.latestReadyRevisionName === `${name}--pilot` && p.latestRevisionName === p.latestReadyRevisionName }
      },
      probe: r => verifySite(address(r.deploymentId).upstream, r.app, fetcher),
    }
  }
  return {
    pilot,
    trustedApps,
    gatewayBuild: env.DEPLOYMENT_BUILD_SUBMITTER === 'gateway',
    registry, targetId, app: readApp,
    async startRun(r) {
      const resource = await arm(registryId, '2023-07-01')
      check(resource.location && resource.properties?.loginServer === registry, 'INVALID_CONFIGURATION')
      await arm(taskRunId(r), acrApi, { method: 'PUT', headers: { 'If-None-Match': '*' },
        body: { location: resource.location, properties: { runRequest: request(r) } } })
    },
    async findRun(r, { preflight = false } = {}) {
      const id = taskRunId(r), taskRun = await arm(id, acrApi, { optional: true })
      if (!taskRun) return null
      if (preflight) return true
      const req = taskRun.properties?.runRequest, values = req?.overrideTaskStepProperties?.values
      check(sameId(taskRun.id, id) && req?.type === 'TaskRunRequest' && sameId(req.taskId, task) &&
        values?.length === 3 && request(r).overrideTaskStepProperties.values.every(x =>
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
    async candidate(r, digest, revision, old, etag) {
      writable()
      check(validDigest(digest) && revision.startsWith(`${r.app}--`), 'INVALID_DEPLOYMENT')
      const id = targetId(r.app), template = {
        revisionSuffix: revision.slice(r.app.length + 2),
        containers: [{ name: r.app, image: `${registry}/${r.app}@${digest}`, resources: { cpu: 0.25, memory: '0.5Gi' },
          probes: [{ type: 'Readiness', httpGet: { path: '/healthz', port: 8080 } }] }], scale: { minReplicas: 1, maxReplicas: 2 },
      }
      if (old) return arm(id, acaApi, { method: 'PATCH', headers: conditional(etag),
        body: { tags: await changeTags(r, etag, 'candidate'), properties: { template } } })
      await arm(id, acaApi, { method: 'PUT', headers: { 'If-None-Match': '*' }, body: {
        location, tags: { 'appmgr-origin': r.deploymentId, 'appmgr-change': `${r.deploymentId}/candidate` },
        identity: { type: 'UserAssigned', userAssignedIdentities: { [pull]: {} } }, properties: {
          environmentId: environment, template, configuration: { activeRevisionsMode: 'Multiple',
            ingress: { external: false, allowInsecure: false, targetPort: 8080, transport: 'auto', traffic: [{ latestRevision: true, weight: 100 }] },
            registries: [{ server: registry, identity: pull }] },
        },
      } })
    },
    async traffic(r, traffic, etag, step) {
      const headers = conditional(etag)
      writable()
      await arm(targetId(r.app), acaApi, { method: 'PATCH', headers,
        body: { tags: await changeTags(r, etag, step), properties: { configuration: { ingress: { traffic } } } } })
    },
    async revision(r, revision) {
      check(revision.startsWith(`${r.app}--`) && /^[a-z0-9-]+$/.test(revision), 'UNSAFE_TARGET')
      const id = `${targetId(r.app)}/revisions/${revision}`, resource = await arm(id, acaApi, { optional: true })
      if (!resource) return null
      const p = resource.properties
      check(sameId(resource.id, id) && resource.name === revision && p.fqdn === host(revision), 'UNSAFE_TARGET')
      check(!['Failed', 'ProvisioningFailed'].includes(p.provisioningState) &&
        !['Failed', 'ActivationFailed'].includes(p.runningState), 'CANDIDATE_FAILED')
      return { ready: p.active === true && p.healthState === 'Healthy' && p.provisioningState === 'Provisioned' &&
        ['Running', 'RunningAtMaxScale'].includes(p.runningState) && p.template?.containers?.length === 1, image: p.template?.containers?.[0]?.image }
    },
    probe: (r, revision) => verifySite(`https://${host(revision)}`, r.app, fetcher),
  }
}
