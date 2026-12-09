import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const RESERVED = ['auth', 'dev', 'gw', 'api', 'app', 'healthz']
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']
const DEPLOY_KEYS = [
  'resourceGroup', 'environmentName', 'registryName', 'pullIdentityId',
  'pullIdentityResourceGroup', 'workloadProfileName', 'fqdn',
]

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

function gatewayUrlError(value) {
  if (value === '') return null
  let url
  try { url = new URL(value) } catch { return 'gatewayUrl은 올바른 URL이어야 합니다.' }
  if (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.includes(url.hostname))) return null
  return 'gatewayUrl은 https여야 합니다(http는 loopback만 허용).'
}

export function validateAppConfig(config) {
  if (!isObject(config)) return ['설정은 객체여야 합니다.']
  const errors = []
  const { app, displayName, description, port, apis, gatewayUrl, deploy } = config
  if (typeof app !== 'string' || !/^[a-z0-9][a-z0-9-]{1,30}$/.test(app)) {
    errors.push('app은 ^[a-z0-9][a-z0-9-]{1,30}$ 형식이어야 합니다.')
  } else if (RESERVED.includes(app)) {
    errors.push(`app 이름 '${app}'은(는) 예약어입니다.`)
  }
  if (typeof displayName !== 'string' || !displayName.trim()) errors.push('displayName은 비어 있지 않은 문자열이어야 합니다.')
  if (typeof description !== 'string') errors.push('description은 문자열이어야 합니다.')
  if (!Number.isInteger(port) || port < 5173 || port > 5179) errors.push('port는 5173~5179 사이의 정수여야 합니다.')
  if (!Array.isArray(apis) || apis.some(api => typeof api !== 'string' || !api)) errors.push('apis는 문자열 배열이어야 합니다.')
  if (typeof gatewayUrl !== 'string') errors.push('gatewayUrl은 문자열이어야 합니다.')
  else {
    const error = gatewayUrlError(gatewayUrl)
    if (error) errors.push(error)
  }
  if (!isObject(deploy)) errors.push('deploy는 객체여야 합니다.')
  else {
    for (const key of DEPLOY_KEYS) {
      if (typeof deploy[key] !== 'string') errors.push(`deploy.${key}은(는) 문자열이어야 합니다.`)
    }
  }
  return errors
}

export function loadAppConfig(dir = process.cwd()) {
  const config = JSON.parse(readFileSync(join(dir, 'app.config.json'), 'utf8'))
  const errors = validateAppConfig(config)
  if (errors.length) throw new Error('app.config.json: ' + errors.join('; '))
  return config
}

export function resolveGatewayUrl(config, env) {
  return env.GATEWAY_URL || config.gatewayUrl
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [command, path] = process.argv.slice(2)
  try {
    const config = loadAppConfig(join(fileURLToPath(import.meta.url), '..', '..'))
    if (command === 'validate') process.exit(0)
    if (command === 'get' && path) {
      const value = path.split('.').reduce((node, key) => node?.[key], config)
      console.log(value !== null && typeof value === 'object' ? JSON.stringify(value) : (value ?? ''))
      process.exit(0)
    }
    if ((command === 'set' && path && process.argv[4] !== undefined) || (command === 'clear' && path)) {
      const value = command === 'clear' ? '' : process.argv[4]
      const file = join(fileURLToPath(import.meta.url), '..', '..', 'app.config.json')
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      const keys = path.split('.')
      const last = keys.pop()
      const parent = keys.reduce((node, key) => node?.[key], raw)
      if (!isObject(parent) || !(last in parent)) throw new Error(`알 수 없는 경로: ${path}`)
      parent[last] = value
      writeFileSync(file, JSON.stringify(raw, null, 2) + '\n', 'utf8')
      process.exit(0)
    }
    console.error('사용법: node scripts/app-config.mjs validate | get <dot.path> | set <dot.path> <value> | clear <dot.path>')
    process.exit(1)
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
