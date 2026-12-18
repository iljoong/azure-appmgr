import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CliError, validateConfig } from './client.mjs'

export async function loadProfiles(dir) {
  const file = join(dir, 'config.json')
  let value
  try { value = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')) }
  catch { throw new CliError('~/.gwctl/config.json 파일을 읽을 수 없습니다. gwctl profile --help를 확인하세요.') }
  const legacy = value && !Object.hasOwn(value, 'profiles') && !Object.hasOwn(value, 'defaultProfile')
  const { defaultProfile, profiles } = legacy ? { defaultProfile: 'default', profiles: { default: value } } : value ?? {}
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles) ||
      typeof defaultProfile !== 'string' || !Object.hasOwn(profiles, defaultProfile)) {
    throw new CliError('config.json의 defaultProfile은 profiles에 등록된 이름이어야 합니다.')
  }
  const names = Object.keys(profiles)
  if (names.some(name => !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name))) {
    throw new CliError('프로필 이름은 영문·숫자로 시작하고 영문·숫자·점·하이픈·밑줄만 사용할 수 있습니다.')
  }
  function get(name) {
    if (!Object.hasOwn(profiles, name)) throw new CliError('등록되지 않은 프로필입니다. gwctl profile list로 확인하세요.')
    return validateConfig(profiles[name])
  }
  async function set(name) {
    get(name)
    if (name === defaultProfile) return
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, JSON.stringify({ ...value, defaultProfile: name }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      await rename(temp, file)
    } catch {
      await rm(temp, { force: true }).catch(() => {})
      throw new CliError('config.json에 기본 프로필을 저장할 수 없습니다.')
    }
  }
  return { names, defaultProfile, get, set }
}
