import { DefaultAzureCredential } from '@azure/identity'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { loadConfig } from '../src/config.mjs'
import { createFileStore } from '../src/registry/file-store.mjs'
import { createRegistry } from '../src/registry/registry.mjs'
import { createTableStore } from '../src/registry/table-store.mjs'
import { validateApi, validateApp } from '../src/registry/validate.mjs'

const actor = 'seed-registry'
const fail = message => Object.assign(new Error(message), { safe: true })

async function main(file) {
  if (!file) throw fail('Usage: node gateway/scripts/seed-registry.mjs <file.json>')
  const data = JSON.parse(await readFile(file, 'utf8'))
  if (!Array.isArray(data?.apps) || !Array.isArray(data?.apis)) throw fail('File must be { "apps": [], "apis": [] }')

  const { registry: settings, staticUpstreamSuffix } = loadConfig({
    GATEWAY_PUBLIC_ORIGIN: 'http://localhost:8080',
    ENTRA_TENANT_ID: 'seed',
    ENTRA_CLIENT_ID: 'seed',
    ENTRA_CLIENT_AUTH_MODE: 'secret', ENTRA_CLIENT_SECRET: 'seed',
    ...process.env,
  })
  const store = settings.store === 'table'
    ? createTableStore({ endpoint: settings.tableEndpoint, credential: new DefaultAzureCredential() })
    : createFileStore(resolve(settings.file))
  const registry = createRegistry({ store, staticUpstreamSuffix })

  // Validate everything first so a bad record writes nothing.
  for (const app of data.apps) validateApp(app, { staticUpstreamSuffix })
  for (const api of data.apis) validateApi(api)

  for (const api of data.apis) {
    await registry.putApi(api)
    console.log(`api ${api.name}`)
  }
  for (const app of data.apps) {
    await registry.putApp(app, actor)
    console.log(`app ${app.app}`)
  }
}

try {
  await main(process.argv[2])
} catch (error) {
  // Never print error messages from config, store or SDK errors: they may carry env values.
  const reason = error.safe ? error.message : error.code ? `${error.code}${error.field ? `:${error.field}` : ''}` : error.name
  console.error(`Seed failed: ${reason}`)
  process.exit(1)
}
