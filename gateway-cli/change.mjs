import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { checkApp, CliError } from './client.mjs'

const editable = ['displayName', 'description', 'icon', 'iconColor', 'members', 'apis', 'staticUpstream']
function normalize(key, value) {
  if (!editable.includes(key)) throw new CliError(`JSON에는 ${editable.join(', ')}만 지정할 수 있습니다.`)
  if (key === 'staticUpstream') {
    if (value === null) return null
    const url = typeof value === 'string' && URL.parse(value)
    if (url && ['https:', 'http:'].includes(url.protocol) && url.pathname === '/'
      && !url.search && !url.hash && !url.username && !url.password) return url.href
  } else if (key === 'apis' || key === 'members') {
    if (Array.isArray(value) && value.every(v => typeof v === 'string' && v !== '')) return value
  } else if (typeof value === 'string' && (key === 'description' || value !== '')) return value
  throw new CliError(`${key} 값이 올바르지 않습니다.`)
}

export async function parseChange(args, action) {
  const options = Object.fromEntries(['display-name', 'description', 'static-upstream', 'json'].map(k => [k, { type: 'string' }]))
  options.api = { type: 'string', multiple: true }
  options['dry-run'] = { type: 'boolean' }
  options['no-confirm'] = { type: 'boolean' }
  if (action === 'set') options['if-match'] = { type: 'string' }
  let parsed
  try { parsed = parseArgs({ args, options, tokens: true, allowPositionals: true }) }
  catch { throw new CliError('알 수 없는 옵션 또는 누락된 값입니다. gwctl --help를 확인하세요.') }
  const { values, positionals, tokens } = parsed
  const seen = new Set()
  for (const { kind, name } of tokens) {
    if (kind !== 'option') continue
    if (name !== 'api' && seen.has(name)) throw new CliError(`--${name} 옵션이 중복되었습니다.`)
    seen.add(name)
  }
  if (positionals.length !== 1) throw new CliError('앱 ID 한 개를 지정하세요. gwctl --help를 확인하세요.')
  const app = checkApp(positionals[0])
  const fields = {}
  function add(key, value) {
    if (Object.hasOwn(fields, key)) throw new CliError(`${key} 값이 중복되었습니다.`)
    fields[key] = normalize(key, value)
  }
  if (values.json !== undefined) {
    let data, text
    try {
      text = values.json.startsWith('@') ? await readFile(values.json.slice(1), 'utf8') : values.json
      data = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch { throw new CliError('--json에는 JSON 객체 또는 @파일 경로가 필요합니다.') }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new CliError('--json 값은 객체여야 합니다.')
    for (const [key, value] of Object.entries(data)) add(key, value)
    // Editable fields cannot contain objects. Count property tokens before JSON.parse's last-key-wins merge.
    const keys = [...text.matchAll(/"(?:\\.|[^"\\])*"\s*(:)?/g)].filter(match => match[1])
    if (keys.length !== Object.keys(data).length) throw new CliError('JSON 필드가 중복되었습니다.')
  }
  for (const [flag, key] of Object.entries({ 'display-name': 'displayName', description: 'description', api: 'apis', 'static-upstream': 'staticUpstream' })) {
    if (values[flag] !== undefined) add(key, values[flag])
  }
  const ifMatch = values['if-match']
  if (ifMatch !== undefined && !/^(?:W\/)?"[\x21\x23-\x7e]+"$/.test(ifMatch)) {
    throw new CliError('--if-match에는 미리 보기의 구체적인 ETag를 그대로 지정하세요.')
  }
  return { app, fields, dryRun: values['dry-run'] ?? false, noConfirm: values['no-confirm'] ?? false, ...(ifMatch && { ifMatch }) }
}

export async function changeApp(client, action, app, fields, approve, ifMatch) {
  checkApp(app)
  const creating = action === 'add'
  if (!creating && (action !== 'set' || !Object.keys(fields).length)) throw new CliError('set에는 변경할 필드가 필요합니다.')
  const entries = Object.entries(fields).map(([k, v]) => [k, normalize(k, v)])
  let current
  try { current = await client.read(app) } catch (e) { if (!creating || e.status !== 404) throw e }
  if (creating && current) throw Object.assign(new CliError('409: 같은 ID의 앱이 이미 있습니다.'), { status: 409 })
  if (ifMatch !== undefined && current?.etag !== ifMatch) {
    throw Object.assign(new CliError('412: 미리 보기 이후 앱 버전이 변경되었습니다. 다시 확인하세요.'), { status: 412 })
  }
  const before = {}, body = creating ? { app } : {}
  for (const [key, value] of entries) {
    if (current && isDeepStrictEqual(current.data[key], value)) continue
    if (current) before[key] = current.data[key]
    body[key] = value
  }
  const method = !current ? 'POST' : Object.keys(body).length ? 'PATCH' : 'unchanged'
  if (method === 'PATCH' && (!current.etag?.trim() || current.etag.trim() === '*')) throw new CliError('Gateway가 구체적인 ETag를 반환하지 않았습니다.')
  const preview = { ...client.target, app, method, etag: current?.etag ?? null, before, body }
  if (method === 'unchanged' || !approve) return preview
  if (!(await approve(preview))) return { ...preview, applied: false }
  const result = current ? await client.patch(app, body, current.etag) : await client.create(body)
  return { ...preview, applied: true, etag: result.etag }
}
