import { DefaultAzureCredential } from '@azure/identity'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { loadConfig } from '../src/config.mjs'
import { createFileStore } from '../src/registry/file-store.mjs'
import { validateDirectory, validateMembers } from '../src/registry/members.mjs'
import { createTableStore } from '../src/registry/table-store.mjs'
import { isRegistryName } from '../src/registry/validate.mjs'

const fail = message => { throw Object.assign(new Error(message), { safe: true }) }
const concrete = tag => typeof tag === 'string' && tag.trim() !== '' && !tag.includes('*') && !/[\r\n]/.test(tag)

function planMembers(current, approved) {
  const byOid = new Map(), byUpn = new Map(), seen = new Set()
  let directory
  try { directory = validateDirectory(approved) } catch { fail('Invalid or ambiguous mapping pair') }
  for (const entry of directory) {
    const pair = { oid: entry.oid.toLowerCase(), upn: entry.upn.toLowerCase() }
    byOid.set(pair.oid, pair)
    byUpn.set(pair.upn, pair)
  }
  const members = [], changes = []
  for (const member of current) {
    let pair
    if (typeof member === 'string') {
      const key = member.toLowerCase()
      pair = byOid.get(key) ?? byUpn.get(key)
    } else {
      try { validateMembers([member]) } catch { fail('Invalid stored member') }
      pair = byOid.get(member.oid.toLowerCase()) ?? byUpn.get(member.upn?.toLowerCase())
      if (pair && member.oid.toLowerCase() !== pair.oid) fail('Stored member conflicts with mapping')
    }
    if (!pair) members.push(member)
    else if (seen.has(pair.oid)) changes.push({ from: member, to: null })
    else {
      members.push(pair)
      seen.add(pair.oid)
      if (member.oid !== pair.oid || member.upn !== pair.upn) changes.push({ from: member, to: pair })
    }
  }
  if (seen.size !== byOid.size) fail('Mapping contains an identity absent from the app')
  try { validateMembers(members) } catch { fail('Result contains conflicting identities; review the mapping') }
  return { members, changes }
}

export async function migrateMembers({ store, app, mapping, apply = false, expectedEtag }) {
  if (!isRegistryName(app) || mapping?.app !== app || !Array.isArray(mapping.members) || !mapping.members.length ||
      Object.keys(mapping).some(k => k !== 'app' && k !== 'members')) fail('Expected a non-empty mapping for the named app')
  if (apply && !concrete(expectedEtag)) fail('Apply requires a reviewed concrete ETag')
  const row = await store.getApp(app)
  if (row?.app !== app || !Array.isArray(row.members) || !concrete(row.etag)) fail('App, members or concrete ETag unavailable')
  if (apply && row.etag !== expectedEtag) fail('ETag changed; run dry-run again')
  const { members, changes } = planMembers(row.members, mapping.members)
  const report = { mode: apply ? 'apply' : 'dry-run', app, etag: row.etag, changes }
  if (apply && changes.length) report.newEtag = await store.updateApp({ ...row, members }, expectedEtag)
  return report
}

async function main(args) {
  const usage = 'Usage: node scripts/migrate-members.mjs --app NAME --mapping FILE [--apply --etag TAG]'
  let parsed
  try {
    parsed = parseArgs({ args, tokens: true, options: {
      app: { type: 'string' }, mapping: { type: 'string' }, apply: { type: 'boolean' }, etag: { type: 'string' },
    } })
  } catch { fail(usage) }
  const { app, mapping: file, apply, etag } = parsed.values
  if (!app || !file || Boolean(apply) !== (etag !== undefined) ||
      new Set(parsed.tokens.map(t => t.name)).size !== parsed.tokens.length) fail(usage)
  const mapping = JSON.parse(await readFile(file, 'utf8'))
  const { registry } = loadConfig({
    GATEWAY_PUBLIC_ORIGIN: 'http://localhost', ENTRA_TENANT_ID: 'migration',
    ENTRA_CLIENT_ID: 'migration', ENTRA_CLIENT_AUTH_MODE: 'secret', ENTRA_CLIENT_SECRET: 'migration',
    REGISTRY_STORE: process.env.REGISTRY_STORE, REGISTRY_FILE: process.env.REGISTRY_FILE,
    REGISTRY_TABLE_ENDPOINT: process.env.REGISTRY_TABLE_ENDPOINT,
  })
  const store = registry.store === 'file' ? createFileStore(resolve(registry.file))
    : createTableStore({ endpoint: registry.tableEndpoint, credential: new DefaultAzureCredential() })
  console.log(JSON.stringify(await migrateMembers({ store, app, mapping, apply, expectedEtag: etag }), null, 2))
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`Migration failed: ${error.safe ? error.message : error.code === 'RECORD_MODIFIED' ? 'ETag changed; run dry-run again' : error.name}`)
    process.exitCode = 1
  })
}
