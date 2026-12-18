import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { checkStarterPackage } from '../starter-package.mjs'

async function archivedTemplate(t) {
  const root = await mkdtemp(join(tmpdir(), 'starter-package-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const tarFile = join(root, 'starter.tar')
  const dir = join(root, 'pkg')
  execFileSync('git', ['archive', '--format=tar', `--output=${tarFile}`, 'HEAD:apps/starter-template'])
  await mkdir(dir)
  execFileSync('tar', ['-xf', tarFile, '-C', dir])
  return dir
}

async function touch(dir, path) {
  const file = join(dir, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, 'x')
}

test('accepts the archived starter template', async (t) => {
  assert.deepEqual(await checkStarterPackage(await archivedTemplate(t)), [])
})

test('reports missing required and present forbidden paths', async (t) => {
  const dir = await archivedTemplate(t)
  await rm(join(dir, 'packages', 'gateway-dev', 'package.json'))
  const forbidden = ['.env', 'node_modules/x', 'dist/a.js', 'registration/r.json', '.superpowers/s', '.gwctl/config.json']
  for (const path of forbidden) await touch(dir, path)

  const errors = (await checkStarterPackage(dir)).join('\n')
  for (const path of ['packages/gateway-dev/package.json', ...forbidden]) assert.ok(errors.includes(path), `${path} missing from:\n${errors}`)
  assert.ok(!errors.includes('.env.example'))
})

test('rejects non-empty gatewayUrl or deploy values', async (t) => {
  const dir = await archivedTemplate(t)
  const file = join(dir, 'app.config.json')
  const config = JSON.parse(await readFile(file, 'utf8'))
  config.gatewayUrl = 'https://gw.example'
  config.deploy.fqdn = 'x'
  await writeFile(file, `\uFEFF${JSON.stringify(config)}`)

  const errors = (await checkStarterPackage(dir)).join('\n')
  assert.ok(errors.includes('gatewayUrl'), errors)
  assert.ok(errors.includes('deploy.fqdn'), errors)
})
