// @vitest-environment node
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { build, resolveConfig } from 'vite'

const appDir = fileURLToPath(new URL('../', import.meta.url))
const appConfig = JSON.parse(readFileSync(join(appDir, 'app.config.json'), 'utf8')) as { app: string; port: number }
const dirs: string[] = []
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('prepare-docker-build removes the local dependency and its lockfile links without changing build dependencies', () => {
  const dir = tempDir('sample-docker-')
  const manifest = {
    name: 'sample',
    scripts: { build: 'vite build' },
    devDependencies: { '@iljoong/gateway-dev': 'file:../../packages/gateway-dev', vite: '^8.0.12' },
  }
  const vite = { version: '8.4.1', integrity: 'unchanged', dev: true }
  const lock = {
    name: 'sample',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'sample', devDependencies: { ...manifest.devDependencies } },
      '../../packages/gateway-dev': { name: '@iljoong/gateway-dev', version: '0.0.0', dev: true },
      'node_modules/@iljoong/gateway-dev': { resolved: '../../packages/gateway-dev', link: true },
      'node_modules/vite': vite,
    },
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock))
  const result = spawnSync(process.execPath, [join(appDir, 'scripts', 'prepare-docker-build.mjs')], { cwd: dir, encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))).toEqual({
    name: 'sample',
    scripts: { build: 'vite build' },
    devDependencies: { vite: '^8.0.12' },
  })
  expect(JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'))).toEqual({
    name: 'sample',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'sample', devDependencies: { vite: '^8.0.12' } },
      'node_modules/vite': vite,
    },
  })
})

test('production build succeeds without gateway-dev', async () => {
  const dir = tempDir('sample-production-')
  for (const name of ['package.json', 'index.html', 'vite.config.ts', 'app.config.json', 'src', 'scripts/app-config.mjs']) {
    cpSync(join(appDir, name), join(dir, name), { recursive: true })
  }
  mkdirSync(join(dir, 'node_modules', '@vitejs'), { recursive: true })
  const { dependencies } = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'))
  for (const name of new Set(['vite', 'scheduler', ...Object.keys(dependencies)])) {
    if (name.startsWith('@')) mkdirSync(join(dir, 'node_modules', name.split('/')[0]), { recursive: true })
    symlinkSync(join(appDir, 'node_modules', name), join(dir, 'node_modules', name), 'junction')
  }
  symlinkSync(join(appDir, 'node_modules', '@vitejs', 'plugin-react'), join(dir, 'node_modules', '@vitejs', 'plugin-react'), 'junction')
  await build({ root: dir, logLevel: 'silent' })
  const html = readFileSync(join(dir, 'dist', 'index.html'), 'utf8')
  expect(html).toMatch(new RegExp(`/app/${appConfig.app}/assets/[^"]+\\.js`))
  expect(existsSync(join(dir, 'dist', 'assets'))).toBe(true)
})

test('serve config enables gateway-dev with configured port', async () => {
  const previous = process.env.GATEWAY_URL
  process.env.GATEWAY_URL = 'http://localhost:8080'
  try {
    const config = await resolveConfig({ root: appDir }, 'serve')
    expect(config.plugins.some(plugin => plugin.name === 'gateway-dev')).toBe(true)
    expect(config.base).toBe(`/app/${appConfig.app}/`)
    expect(config.server.port).toBe(appConfig.port)
    expect(config.server.strictPort).toBe(true)
  } finally {
    if (previous === undefined) delete process.env.GATEWAY_URL
    else process.env.GATEWAY_URL = previous
  }
})
