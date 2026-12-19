import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { ManagedIdentityCredential } from '@azure/identity'
import { verifySite } from './azure.mjs'

function check(value, error) {
  if (!value) throw new Error(error)
}

export async function preflight({ id, confirm, request, read }) {
  const match = /^\/subscriptions\/[a-f0-9-]{36}\/resourceGroups\/[\w.-]+\/providers\/Microsoft\.App\/containerApps\/(probe-[a-f0-9]{12})$/.exec(id)
  check(match && (!confirm || confirm === id), 'INVALID_PROBE')
  const app = match[1]
  async function inspect() {
    const resource = await request('GET')
    const config = resource.properties?.configuration, ingress = config?.ingress
    check(resource.id?.toLowerCase() === id.toLowerCase() && resource.tags?.['appmgr-disposable'] === app &&
      !resource.tags['appmgr-change'] && resource.properties.provisioningState === 'Succeeded' &&
      config.activeRevisionsMode === 'Multiple' && ingress?.external === false && !ingress.allowInsecure &&
      ingress.targetPort === 8080 && ingress.traffic?.length === 2 && ingress.fqdn?.startsWith(`${app}.internal.`) &&
      /^[a-z0-9.-]+\.azurecontainerapps\.io$/.test(ingress.fqdn), 'UNSAFE_PROBE')
    const names = new Set()
    for (const label of ['prod', 'stage']) {
      const entry = ingress.traffic.find(t => t.label === label)
      check(entry?.weight === (label === 'prod' ? 100 : 0) && !entry.latestRevision &&
        entry.revisionName?.startsWith(`${app}--`), 'INVALID_TRAFFIC')
      names.add(entry.revisionName)
      const host = ingress.fqdn.replace(`${app}.`, `${app}---${label}.`)
      check(await read(host, label === 'prod' ? app : `${app}-stage`) === entry.revisionName, 'LABEL_MISMATCH')
      if (label === 'prod') check(await read(ingress.fqdn, app) === entry.revisionName, 'DEFAULT_MISMATCH')
    }
    check(names.size === 2 && typeof resource.etag === 'string' && !/[\s*]/.test(resource.etag) && resource.etag, 'INVALID_ETAG_OR_ROLES')
    return resource
  }
  const first = await inspect()
  const stable = async etag => check((await inspect()).etag === etag, 'TARGET_CHANGED')
  await stable(first.etag)
  if (!confirm) return 'READ_ONLY_OK'
  const { location, identity, properties, tags } = first
  check(await request('PUT', { 'If-None-Match': '*' }, { location, identity, properties, tags }) === 412, 'PUT_NOT_REJECTED')
  await stable(first.etag)
  const marker = tags['appmgr-probe'] === 'checked' ? 'again' : 'checked'
  check([200, 202].includes(await request('PATCH', { 'If-Match': first.etag },
    { tags: { ...tags, 'appmgr-probe': marker } })), 'PATCH_FAILED')
  for (let i = 0; i < 30; i++) {
    const result = await request('GET')
    if (result.properties?.provisioningState === 'Succeeded' && result.tags?.['appmgr-probe'] === marker) break
    check(!['Failed', 'Canceled'].includes(result.properties?.provisioningState), 'PATCH_FAILED')
    await sleep(2000)
  }
  const changed = await inspect()
  check(changed.etag !== first.etag && changed.tags['appmgr-probe'] === marker, 'NO_NEW_ETAG')
  for (const method of ['PATCH', 'DELETE']) {
    check(await request(method, { 'If-Match': first.etag }, method === 'PATCH' ? { tags } : undefined) === 412,
      `${method}_NOT_REJECTED`)
    await stable(changed.etag)
  }
  return 'CONDITIONS_OK'
}

async function main() {
  const [id, flag, confirm, ...extra] = process.argv.slice(2)
  check(process.env.AZURE_CLIENT_ID && !extra.length && (flag === undefined || (flag === '--apply-disposable' && confirm === id)), 'INVALID_ARGUMENT')
  const credential = new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID })
  const request = async (method, headers, body) => {
    const { token } = await credential.getToken('https://management.azure.com/.default')
    const res = await fetch(`https://management.azure.com${id}?api-version=2025-01-01`, {
      method, redirect: 'error', signal: AbortSignal.timeout(60000), body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
    })
    if (method !== 'GET') return res.status
    check(res.status === 200, 'READ_FAILED')
    const value = await res.json()
    return { ...value, etag: res.headers.get('etag') ?? value.etag }
  }
  const read = async (host, path) => {
    await verifySite(`https://${host}`, path)
    const response = await fetch(`https://${host}/__revision`, { redirect: 'error', signal: AbortSignal.timeout(10000) })
    check(response.ok, 'PROBE_FAILED')
    return response.text()
  }
  console.log(await preflight({ id, confirm, request, read }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(e => { console.error(/^[A-Z_]+$/.test(e.message) ? e.message : 'PREFLIGHT_FAILED'); process.exitCode = 1 })
