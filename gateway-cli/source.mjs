import { spawnSync } from 'node:child_process'
import { createGzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { homedir } from 'node:os'
import tar from 'tar-stream'
import { CliError } from './client.mjs'
import { mergeConfig, parseConfig, prepareConfig } from './sync.mjs'

const MiB = 1024 * 1024
const excluded = /^(?:\.git|\.env.*|node_modules|dist|build|coverage|\.vite|\.cache|\.next|\.turbo|registration|_test\.md|\.npmrc|\.yarnrc(?:\.yml)?|\.netrc|\.git-credentials|\.ssh|\.azure|\.aws|\.docker|secrets?|credentials(?:\.json)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|.*\.(?:pem|key|pfx|p12|jks|keystore|har))$/i

function git(cwd, args, { maxBuffer = 8 * MiB, input } = {}) {
  // Resolve Git outside the submitted project (Windows searches the process working directory).
  const result = spawnSync('git', ['--no-replace-objects', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', cwd, ...args], {
    cwd: process.platform === 'win32' ? join(process.env.SystemRoot, 'System32') : homedir(),
    input, maxBuffer, windowsHide: true, timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  })
  if (result.error || result.status !== 0) throw new CliError('Git에서 커밋된 앱 소스를 읽지 못했습니다. 앱 폴더와 Git HEAD를 확인하세요.')
  return result.stdout
}

const dirty = () => new CliError('앱 폴더에 커밋하지 않은 변경이 있습니다. 먼저 커밋하세요.')

export async function packageSource(cwd, app, origin, remote) {
  const config = await prepareConfig(cwd, app, origin, remote)
  const commit = git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new CliError('Git HEAD 커밋을 확인하세요.')
  const status = () => git(cwd, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignore-submodules=none', '--', '.'])
  const initial = status()
  let staged
  if (initial.length) {
    // Only one ordinary modification is allowed, with no file type or mode change.
    const match = /^1 ([.M])[.M] N\.\.\. (100644|100755) \2 \2 [a-f0-9]+ ([a-f0-9]+) ([^\0]+)\0$/.exec(initial.toString())
    const prefix = git(cwd, ['rev-parse', '--show-prefix']).toString().replace(/\r?\n$/, '')
    if (!match || match[4] !== `${prefix}app.config.json`) throw dirty()
    if (match[1] === 'M') staged = parseConfig(git(cwd, ['cat-file', 'blob', match[3]], { maxBuffer: 128 * MiB }))
  }
  const listing = git(cwd, ['ls-tree', '-rlz', commit, '--', '.'])
  const files = []
  let total = 0
  for (const entry of new TextDecoder('utf-8', { fatal: true }).decode(listing).split('\0').filter(Boolean)) {
    const match = /^([0-7]+) (\w+) ([a-f0-9]+) +(\d+|-)\t(.+)$/su.exec(entry)
    if (!match) throw new CliError('Git 파일 목록을 확인할 수 없습니다.')
    const [, mode, , hash, length, path] = match
    const parts = path.split('/')
    if (parts.some(p => excluded.test(p))) continue
    if (!['100644','100755'].includes(mode) || /[\\:\x00-\x1f\x7f]/.test(path)
      || parts.some(p => !p || p === '.' || p === '..')) throw new CliError('소스에는 안전한 상대 경로의 일반 파일만 허용됩니다.')
    const size = Number(length)
    total += size
    if (files.length >= 5000 || total > 128 * MiB) throw new CliError('소스 한도(파일 5,000개, 해제 128 MiB)를 초과했습니다.')
    files.push({ hash, size, path, mode: mode === '100755' ? 0o755 : 0o644 })
  }
  if (!files.some(f => f.path === 'app.config.json')) throw new CliError('앱 폴더의 app.config.json을 먼저 커밋하세요.')
  // Read immutable blob objects in one Git invocation; no checkout, filters or submitted build scripts.
  const blobs = git(cwd, ['cat-file', '--batch'], {
    input: files.map(f => f.hash + '\n').join(''), maxBuffer: total + files.length * 100 + 1,
  })
  let offset = 0
  for (const file of files) {
    const header = Buffer.from(`${file.hash} blob ${file.size}\n`)
    if (!header.equals(blobs.subarray(offset, offset + header.length))) throw new CliError('커밋의 Git blob을 확인할 수 없습니다.')
    offset += header.length
    file.bytes = blobs.subarray(offset, offset + file.size)
    offset += file.size + 1
    if (file.path === 'app.config.json') {
      const head = parseConfig(file.bytes)
      const expected = mergeConfig(head, remote, origin)
      if (!isDeepStrictEqual(expected, config.merged) || (head.gatewayUrl && !config.gatewayUrl)) throw dirty()
      if (staged !== undefined && (!isDeepStrictEqual(expected, mergeConfig(staged, remote, origin))
        || (head.gatewayUrl && !staged.gatewayUrl))) throw dirty()
      file.bytes = config.bytes
      file.size = config.bytes.length
    }
  }
  const pack = tar.pack()
  const chunks = []
  const compressed = pipeline(pack, async function* (source) {
    let raw = 0
    for await (const chunk of source) {
      raw += chunk.length
      if (raw > 128 * MiB) throw new CliError('압축 전 tar 크기가 128 MiB 한도를 초과했습니다.')
      yield chunk
    }
  }, createGzip(), async source => {
    let size = 0
    for await (const chunk of source) {
      size += chunk.length
      if (size > 32 * MiB) throw new CliError('압축 소스가 32 MiB 한도를 초과했습니다.')
      chunks.push(chunk)
    }
  })
  const fill = async () => {
    for (const file of files) {
      await new Promise((resolve, reject) => pack.entry({
        name: file.path, size: file.size, mtime: new Date(0), mode: file.mode,
      }, file.bytes, e => e ? reject(e) : resolve()))
    }
    pack.finalize()
  }
  await Promise.all([compressed, fill()])
  async function apply() {
    if (!initial.equals(status()) || git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim() !== commit) throw dirty()
    await config.apply()
  }
  return { commit, bytes: Buffer.concat(chunks), gatewayUrl: config.gatewayUrl, preview: config.preview, apply }
}
