import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { CliError } from './client.mjs'

const maxConfigBytes = 128 * 1024 * 1024

export function parseConfig(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return JSON.parse(text, (_, value, context) => {
      // Keep exact numeric tokens for both Git comparisons and serialization.
      if (typeof value === 'number' && String(value) !== context.source) return JSON.rawJSON(context.source)
      return value
    })
  }
  catch { throw new CliError('app.config.json의 UTF-8 JSON 형식을 확인하세요.') }
}

export function mergeConfig(local, remote, origin) {
  const urls = [origin, `${origin}/`]
  if (!local?.app || local.app !== remote?.app || !urls.includes(remote.gatewayUrl)
    || !(local.gatewayUrl === '' || urls.includes(local.gatewayUrl))) {
    throw new CliError('app.config.json의 app 및 gatewayUrl이 앱 ID와 Gateway 프로필에 일치해야 합니다.')
  }
  const { displayName, description, apis } = remote
  if (typeof displayName !== 'string' || !displayName.trim() || typeof description !== 'string'
    || !Array.isArray(apis) || !apis.every(api => typeof api === 'string' && api.trim())) {
    throw new CliError('Gateway app.config.json의 displayName, description, apis를 확인하세요.')
  }
  return { ...local, gatewayUrl: local.gatewayUrl || remote.gatewayUrl, displayName, description, apis }
}

async function snapshot(path) {
  try {
    const stat = await lstat(path, { bigint: true })
    if (!stat.isFile() || stat.size > maxConfigBytes) throw new CliError()
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const actual = await file.stat({ bigint: true })
      if (!actual.isFile() || stat.dev !== actual.dev || stat.ino !== actual.ino) throw new CliError()
      return { dev: stat.dev, ino: stat.ino, ctime: stat.ctimeNs, mode: Number(stat.mode), bytes: await file.readFile() }
    } finally { await file.close() }
  } catch { throw new CliError('app.config.json은 읽을 수 있는 128 MiB 이하 일반 파일이어야 합니다.') }
}

export async function prepareConfig(cwd, app, origin, remote) {
  const path = join(cwd, 'app.config.json')
  const original = await snapshot(path)
  const local = parseConfig(original.bytes)
  if (remote?.app !== app) throw new CliError('Gateway app.config.json의 앱 ID가 일치하지 않습니다.')
  const merged = mergeConfig(local, remote, origin)
  const serialized = JSON.stringify(merged, null, 2) + '\n'
  if (Buffer.byteLength(serialized) > maxConfigBytes) throw new CliError('동기화된 app.config.json이 128 MiB 한도를 초과했습니다.')
  const bytes = Buffer.from(serialized)
  const changed = !bytes.equals(original.bytes)
  const changes = {}
  for (const key of ['gatewayUrl', 'displayName', 'description', 'apis']) {
    if (!isDeepStrictEqual(local[key], merged[key])) changes[key] = { before: local[key] ?? null, after: merged[key] }
  }
  async function apply() {
    const temp = `${path}.${randomUUID()}.tmp`
    let created = false
    try {
      if (changed) {
        const file = await open(temp, 'wx', original.mode & 0o777)
        created = true
        try { await file.writeFile(bytes) } finally { await file.close() }
      }
      if (!isDeepStrictEqual(original, await snapshot(path))) throw new CliError('확인 중 app.config.json이 변경되었습니다.')
      if (changed) {
        await rename(temp, path)
        created = false
      }
    } catch (error) {
      if (error instanceof CliError) throw error
      throw new CliError('app.config.json을 교체하지 못했습니다.')
    } finally {
      if (created) await unlink(temp).catch(() => {})
    }
  }
  return { bytes, merged, gatewayUrl: local.gatewayUrl, preview: { path, changed, changes }, apply }
}
