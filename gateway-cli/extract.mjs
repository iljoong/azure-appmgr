import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import yauzl from 'yauzl'
import { CliError } from './client.mjs'

export const REQUIRED_TEMPLATE_FILES = [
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
  'scripts/app-config.mjs'
]

const MiB = 1024 * 1024
const MAX_ENTRIES = 2000
const MAX_FILE_BYTES = 5 * MiB
const MAX_TOTAL_BYTES = 50 * MiB
const S_IFMT = 0o170000
const S_IFLNK = 0o120000
const yauzlNameError = /^(invalid characters in fileName|absolute path|invalid relative path):/
const unreadable = new CliError('ZIP을 읽을 수 없습니다. 다운로드한 파일이 손상되었을 수 있습니다.')

const unsafe = (name, reason = '') => new CliError(`안전하지 않은 ZIP 엔트리입니다: ${JSON.stringify(name)}${reason}`)

function toCliError(error) {
  if (error instanceof CliError) return error
  if (yauzlNameError.test(error?.message ?? '')) return new CliError(`안전하지 않은 ZIP 엔트리입니다: ${error.message.split(': ').slice(1).join(': ')}`)
  return unreadable
}

function openZip(zip) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(zip, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true }, (error, zipfile) => {
      if (error) reject(toCliError(error))
      else resolve(zipfile)
    })
  })
}

function nextEntry(zipfile) {
  return new Promise((resolve, reject) => {
    const settle = (fn, value) => {
      zipfile.off('entry', onEntry)
      zipfile.off('end', onEnd)
      zipfile.off('error', onError)
      fn(value)
    }
    const onEntry = entry => settle(resolve, entry)
    const onEnd = () => settle(resolve, null)
    const onError = error => settle(reject, toCliError(error))
    zipfile.on('entry', onEntry)
    zipfile.on('end', onEnd)
    zipfile.on('error', onError)
    zipfile.readEntry()
  })
}

function openStream(zipfile, entry) {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (error, stream) => {
      if (error) reject(toCliError(error))
      else resolve(stream)
    })
  })
}

async function readEntryData(zipfile, entry, remainingTotal) {
  const stream = await openStream(zipfile, entry)
  const chunks = []
  let size = 0
  try {
    for await (const chunk of stream) {
      size += chunk.length
      if (size > MAX_FILE_BYTES) throw new CliError('ZIP 안의 파일이 5 MiB 한도를 넘습니다.')
      if (size > remainingTotal) throw new CliError('ZIP 압축 해제 크기가 50 MiB 한도를 넘습니다.')
      chunks.push(chunk)
    }
  } catch (error) {
    stream.destroy()
    throw toCliError(error)
  }
  return Buffer.concat(chunks, size)
}

function entrySegments(entry) {
  const name = entry.fileName
  const isDirectory = name.endsWith('/')
  const segments = (isDirectory ? name.slice(0, -1) : name).split('/')
  if (name.includes('\\') || name.includes(':') || segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw unsafe(name)
  }
  if (((entry.externalFileAttributes >>> 16) & S_IFMT) === S_IFLNK) throw unsafe(name, ' (심볼릭 링크)')
  if (entry.isEncrypted()) throw unsafe(name, ' (암호화됨)')
  return { segments, isDirectory }
}

async function writeEntry(dir, segments, data) {
  const path = join(dir, ...segments)
  try {
    await mkdir(dirname(path), { recursive: true })
    if (data) await writeFile(path, data, { flag: 'wx' })
    else await mkdir(path, { recursive: true })
  } catch (error) {
    throw new CliError(`템플릿 파일을 저장하지 못했습니다: ${segments.join('/')} (${error.code ?? error.name})`)
  }
}

async function clear(dir) {
  for (const name of await readdir(dir)) await rm(join(dir, name), { recursive: true, force: true })
}

async function extractEntries(zipfile, dir) {
  if (zipfile.entryCount > MAX_ENTRIES) throw new CliError(`ZIP 엔트리가 너무 많습니다. 최대 ${MAX_ENTRIES.toLocaleString('en-US')}개까지 허용됩니다.`)
  const seen = new Set()
  const files = new Set()
  let total = 0
  for (let entry = await nextEntry(zipfile); entry; entry = await nextEntry(zipfile)) {
    const { segments, isDirectory } = entrySegments(entry)
    const key = segments.join('/').toLowerCase().normalize('NFC')
    if (seen.has(key)) throw new CliError(`중복된 ZIP 엔트리입니다: ${JSON.stringify(entry.fileName)}`)
    seen.add(key)
    if (isDirectory) {
      await writeEntry(dir, segments)
      continue
    }
    const data = await readEntryData(zipfile, entry, MAX_TOTAL_BYTES - total)
    total += data.length
    await writeEntry(dir, segments, data)
    files.add(segments.join('/'))
  }
  const missing = REQUIRED_TEMPLATE_FILES.filter(name => !files.has(name))
  if (missing.length) throw new CliError(`템플릿에 필수 파일이 없습니다: ${missing.join(', ')}. gwctl을 업데이트한 뒤 다시 시도하세요.`)
}

export async function extractTemplate(zip, dir) {
  const zipfile = await openZip(zip)
  try {
    await extractEntries(zipfile, dir)
  } catch (error) {
    await clear(dir)
    throw error
  } finally {
    zipfile.close()
  }
}
