// @vitest-environment node
import { expect, test } from 'vitest'
import { validateAppConfig, resolveGatewayUrl } from '../scripts/app-config.mjs'
import template from '../app.config.json'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const base = template

test('accepts the template config', () => expect(validateAppConfig(base)).toEqual([]))

test.each(['a', 'Sample', '-x', 'x_y', 'auth', 'dev', 'gw', 'api', 'app', 'healthz', 'a'.repeat(32)])(
  'rejects app name %s',
  app => expect(validateAppConfig({ ...base, app })).not.toEqual([]),
)

test.each([5172, 5180, 5175.5])('rejects port %s', port =>
  expect(validateAppConfig({ ...base, port })).not.toEqual([]))

test('rejects empty displayName and non-array apis', () => {
  expect(validateAppConfig({ ...base, displayName: '' })).not.toEqual([])
  expect(validateAppConfig({ ...base, apis: 'example-api' })).not.toEqual([])
})

test('rejects non-https gatewayUrl except loopback http', () => {
  expect(validateAppConfig({ ...base, gatewayUrl: 'http://gw.example.com' })).not.toEqual([])
  expect(validateAppConfig({ ...base, gatewayUrl: 'http://localhost:8080' })).toEqual([])
  expect(validateAppConfig({ ...base, gatewayUrl: '' })).toEqual([])
})

test('GATEWAY_URL env overrides config', () =>
  expect(resolveGatewayUrl({ ...base, gatewayUrl: 'https://a' }, { GATEWAY_URL: 'https://b' })).toBe('https://b'))

test('CLI set updates an existing key, keeps formatting, rejects unknown paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-config-'))
  try {
    mkdirSync(join(dir, 'scripts'))
    copyFileSync('scripts/app-config.mjs', join(dir, 'scripts', 'app-config.mjs'))
    copyFileSync('app.config.json', join(dir, 'app.config.json'))
    const run = (...args: string[]) => spawnSync('node', [join(dir, 'scripts', 'app-config.mjs'), ...args], { encoding: 'utf8' })
    expect(run('set', 'deploy.fqdn', 'x.example.io').status).toBe(0)
    expect(run('get', 'deploy.fqdn').stdout.trim()).toBe('x.example.io')
    const text = readFileSync(join(dir, 'app.config.json'), 'utf8')
    expect(text).toBe(JSON.stringify({ ...template, deploy: { ...template.deploy, fqdn: 'x.example.io' } }, null, 2) + '\n')
    expect(run('set', 'deploy.nope', 'x').status).toBe(1)
    expect(run('clear', 'deploy.fqdn').status).toBe(0)
    expect(run('get', 'deploy.fqdn').stdout.trim()).toBe('')
    expect(readFileSync(join(dir, 'app.config.json'), 'utf8')).toBe(JSON.stringify({ ...template, deploy: { ...template.deploy, fqdn: '' } }, null, 2) + '\n')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
