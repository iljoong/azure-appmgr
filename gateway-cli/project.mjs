import { cp as fsCp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CliError } from './client.mjs'

// 스타터 scripts/app-config.mjs의 validateAppConfig와 같은 규칙입니다. 다운로드한 코드는 실행하지 않으므로 복제해 둡니다.
const RESERVED = ['auth', 'dev', 'gw', 'api', 'app', 'healthz']
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']
const DEPLOY_KEYS = [
  'resourceGroup', 'environmentName', 'registryName', 'pullIdentityId',
  'pullIdentityResourceGroup', 'workloadProfileName', 'fqdn'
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

const escapeHtml = text => text
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;')

const toJson = value => JSON.stringify(value, null, 2) + '\n'

async function readJsonFile(dir, file) {
  let parsed
  try {
    parsed = JSON.parse((await readFile(join(dir, file), 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    throw new CliError(`템플릿의 ${file}을(를) 읽을 수 없습니다.`)
  }
  if (!isObject(parsed)) throw new CliError(`템플릿의 ${file}이(가) 올바르지 않습니다.`)
  return parsed
}

export async function initProject(dir, appConfig) {
  const errors = validateAppConfig(appConfig)
  if (errors.length) throw new CliError(`app.config.json: ${errors.join('; ')}`)

  const html = await readFile(join(dir, 'index.html'), 'utf8')
  if (!/<title>[^<]*<\/title>/.test(html)) throw new CliError('템플릿의 index.html에서 <title>을 찾을 수 없습니다.')
  const pkg = await readJsonFile(dir, 'package.json')
  const lock = await readJsonFile(dir, 'package-lock.json')
  if (!isObject(lock.packages?.[''])) throw new CliError('템플릿의 package-lock.json에 루트 패키지 항목이 없습니다.')

  pkg.name = appConfig.app
  lock.name = appConfig.app
  lock.packages[''].name = appConfig.app

  // 모든 내용을 먼저 준비한 뒤 기록해 검증 실패 시 파일이 바뀌지 않게 합니다.
  const title = `<title>${escapeHtml(appConfig.displayName)}</title>`
  const outputs = [
    ['app.config.json', toJson(appConfig)],
    ['index.html', html.replace(/<title>[^<]*<\/title>/, () => title)],
    ['package.json', toJson(pkg)],
    ['package-lock.json', toJson(lock)]
  ]
  for (const [file, content] of outputs) await writeFile(join(dir, file), content, 'utf8')
}

export async function fallbackConfig(dir, registered) {
  const template = await readJsonFile(dir, 'app.config.json')
  const { app, displayName, description, apis } = registered
  return { ...template, app, displayName, description, apis, gatewayUrl: '' }
}

export async function placeProject(source, target, { cp = fsCp } = {}) {
  try {
    await mkdir(target)
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw Object.assign(new CliError(`대상 경로가 이미 있습니다: ${target}`), { code: 'EEXIST' })
    }
    throw error
  }
  try {
    // errorOnExist는 이미 만든 최상위 대상 디렉터리도 거부하므로 항목별로 복사합니다(숨김 항목 포함).
    for (const name of await readdir(source)) {
      await cp(join(source, name), join(target, name), { recursive: true, errorOnExist: true, force: false })
    }
  } catch (error) {
    await rm(target, { recursive: true, force: true })
    throw error
  }
}
