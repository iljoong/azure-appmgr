import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { ManagedIdentityCredential } from '@azure/identity'
import { verifySite } from './azure.mjs'

function check(value, error) {
  if (!value) throw new Error(error)
}

export async function preflight({ id, confirm, request, read, pause = () => sleep(3000) }) {
  const match = /^\/subscriptions\/[a-f0-9-]{36}\/resourceGroups\/[\w.-]+\/providers\/Microsoft\.App\/containerApps\/(probe-[a-f0-9]{12})$/.exec(id)
  check(match && (!confirm || confirm === id), 'INVALID_PROBE')
  const app = match[1]
  async function snapshot() {
    const { etag, systemData, ...resource } = await request('GET')
    return resource
  }
  async function inspect(resource) {
    const config = resource.properties?.configuration, ingress = config?.ingress
    check(resource.id?.toLowerCase() === id.toLowerCase() && resource.tags?.['appmgr-disposable'] === app &&
      !Object.keys(resource.tags).some(k => /^appmgr-(managed|app|generation|change|operation)$/i.test(k)) &&
      resource.properties?.provisioningState === 'Succeeded' &&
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
    check(names.size === 2, 'INVALID_ROLES')
    check(isDeepStrictEqual(await snapshot(), resource), 'TARGET_CHANGED')
  }
  const first = await snapshot()
  await inspect(first)
  if (!confirm) return 'READ_ONLY_OK'
  let previous = first
  for (const tags of [{ ...first.tags, 'appmgr-probe': randomUUID() }, first.tags]) {
    check([200, 202].includes(await request('PATCH', {}, { tags })), 'PATCH_FAILED')
    const expected = { ...first, tags }
    for (let attempt = 0; ; attempt++) {
      const result = await snapshot()
      if (isDeepStrictEqual(result, expected)) {
        await inspect(result)
        previous = result
        break
      }
      const state = result.properties?.provisioningState
      check(['Succeeded', 'InProgress', 'Updating'].includes(state), 'PATCH_FAILED')
      const settled = { ...result, properties: { ...result.properties, provisioningState: 'Succeeded' } }
      check(isDeepStrictEqual(settled, previous) || isDeepStrictEqual(settled, expected), 'TARGET_CHANGED')
      check(attempt < 40, 'PATCH_UNCONFIRMED')
      await pause()
    }
  }
  return 'TAGS_OK'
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
    return res.json()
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
