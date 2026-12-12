import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CliError } from './client.mjs'
import { extractTemplate, REQUIRED_TEMPLATE_FILES } from './extract.mjs'
import { makeZip } from './zip-fixture.mjs'

const MiB = 1024 * 1024
const requiredEntries = () => REQUIRED_TEMPLATE_FILES.map(name => ({ name, data: `content of ${name}` }))

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'gwctl-extract-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const rejection = pattern => error => error instanceof CliError && pattern.test(error.message)

async function assertRejectedAndEmpty(entries, pattern, dir) {
  await assert.rejects(extractTemplate(makeZip([{ name: 'AGENTS.md', data: 'ok' }, ...entries]), dir), rejection(pattern))
  assert.deepEqual(await readdir(dir), [])
}

test('extracts the required template including directory entries', async () => {
  await withDir(async dir => {
    const entries = [{ name: '.github/' }, { name: 'packages/' }, ...requiredEntries()]
    await extractTemplate(makeZip(entries), dir)
    for (const name of REQUIRED_TEMPLATE_FILES) {
      assert.equal(await readFile(join(dir, name), 'utf8'), `content of ${name}`)
    }
    assert.ok((await readdir(join(dir, 'packages'))).includes('gateway-dev'))
  })
})

test('rejects unsafe names', async () => {
  for (const name of ['../x', '/abs', 'C:/x', 'a\\b', '//server/share/x', 'a:stream', 'a//b', 'a/./b']) {
    await withDir(dir => assertRejectedAndEmpty([{ name, data: 'x' }], /안전하지 않은 ZIP 엔트리/, dir))
  }
})

test('rejects symlinks, encryption and duplicates', async () => {
  const cases = [
    [{ name: 'link', data: 'target', mode: 0o120777 }],
    [{ name: 'secret.txt', data: 'x', flags: 1 }],
    [{ name: 'README.md', data: 'a' }, { name: 'readme.md', data: 'b' }],
    [{ name: '\u00e9.txt', data: 'a' }, { name: 'e\u0301.txt', data: 'b' }]
  ]
  const patterns = [/심볼릭 링크/, /암호화/, /중복/, /중복/]
  for (const [index, entries] of cases.entries()) {
    await withDir(dir => assertRejectedAndEmpty(entries, patterns[index], dir))
  }
})

test('enforces count and size limits', async () => {
  const many = Array.from({ length: 2001 }, (_, i) => ({ name: `f${i}`, data: '' }))
  await withDir(dir => assertRejectedAndEmpty(many, /엔트리가 너무 많습니다/, dir))

  await withDir(dir => assertRejectedAndEmpty([{ name: 'big.bin', data: Buffer.alloc(5 * MiB + 1) }], /5 MiB/, dir))

  const chunks = Array.from({ length: 11 }, (_, i) => ({ name: `part${i}`, data: Buffer.alloc(5 * MiB) }))
  await withDir(dir => assertRejectedAndEmpty(chunks, /50 MiB/, dir))
})

test('requires template files', async () => {
  await withDir(async dir => {
    const entries = requiredEntries().filter(entry => entry.name !== 'packages/gateway-dev/package.json')
    await assert.rejects(extractTemplate(makeZip(entries), dir), rejection(/필수 파일.*packages\/gateway-dev\/package\.json/))
    assert.deepEqual(await readdir(dir), [])
  })
})

test('reports corrupt archives', async () => {
  await withDir(async dir => {
    await assert.rejects(extractTemplate(Buffer.from('definitely not a zip archive'), dir), rejection(/ZIP을 읽을 수 없습니다/))
    assert.deepEqual(await readdir(dir), [])
  })
})
