import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const requiredPaths = [
  '.github/copilot-instructions.md',
  '.github/skills/azure-deploy/assets/app.bicep',
  '.github/skills/azure-deploy/scripts/deploy.ps1',
  '.env.example',
  'AGENTS.md',
  'app.config.json',
  'index.html',
  'package.json',
  'package-lock.json',
  'packages/gateway-dev/package.json',
  'scripts/app-config.mjs',
]
const forbiddenNames = new Set(['.env', 'node_modules', 'dist', 'registration', '.superpowers', '.gwctl'])
const deployKeys = ['resourceGroup', 'environmentName', 'registryName', 'pullIdentityId', 'pullIdentityResourceGroup', 'workloadProfileName', 'fqdn']

async function listPaths(dir, prefix = '') {
  const paths = []
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    paths.push(path)
    if (entry.isDirectory()) paths.push(...await listPaths(dir, path))
  }
  return paths
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function checkAppConfig(dir) {
  let config
  try {
    config = JSON.parse((await readFile(join(dir, 'app.config.json'), 'utf8')).replace(/^\uFEFF/, ''))
  } catch (error) {
    return [`app.config.json cannot be parsed: ${error.message}`]
  }
  const errors = []
  if (config?.gatewayUrl !== '') errors.push('app.config.json gatewayUrl must be an empty string')
  const deploy = config?.deploy
  if (!deploy || typeof deploy !== 'object' || Array.isArray(deploy)) {
    errors.push('app.config.json deploy must be an object with empty strings')
    return errors
  }
  for (const key of new Set([...deployKeys, ...Object.keys(deploy)])) {
    if (deploy[key] !== '') errors.push(`app.config.json deploy.${key} must be an empty string`)
  }
  return errors
}

export async function checkStarterPackage(dir) {
  const errors = []
  for (const path of await listPaths(dir)) {
    if (path.split('/').some((segment) => forbiddenNames.has(segment))) errors.push(`Forbidden path in package: ${path}`)
  }
  for (const path of requiredPaths) {
    if (!await isFile(join(dir, ...path.split('/')))) errors.push(`Missing required file: ${path}`)
  }
  if (await isFile(join(dir, 'app.config.json'))) errors.push(...await checkAppConfig(dir))
  return errors
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2]
  if (!dir) {
    console.error('Usage: node infra/starter-package.mjs <directory>')
    process.exit(1)
  }
  const errors = await checkStarterPackage(dir)
  if (errors.length) {
    console.error(errors.join('\n'))
    process.exit(1)
  }
}
