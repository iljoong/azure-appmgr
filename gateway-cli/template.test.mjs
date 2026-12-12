import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { CliError } from './client.mjs'
import { downloadTemplate, TEMPLATE_ASSET, TEMPLATE_REPOSITORY } from './template.mjs'

const MiB = 1024 * 1024
const zip = Buffer.from('not-really-a-zip-but-bytes')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const base = `https://github.com/${TEMPLATE_REPOSITORY}/releases/download`
const metadataUrl = `https://api.github.com/repos/${TEMPLATE_REPOSITORY}/releases/latest`
const release = (overrides = {}) => ({
  tag_name: 'v0.1.0', draft: false, prerelease: false,
  assets: [{ name: TEMPLATE_ASSET, digest: null }, { name: `${TEMPLATE_ASSET}.sha256` }],
  ...overrides
})

function reply(body, { status = 200, headers = {}, url } = {}) {
  const response = new Response(body, { status, headers })
  if (url !== undefined) Object.defineProperty(response, 'url', { value: url })
  return response
}

function fixture({ metadata = release(), zipBytes = zip, checksum = `${sha(zip)}  ${TEMPLATE_ASSET}\n`, handlers = {} } = {}) {
  const requests = []
  let metadataCalls = 0
  const fetcher = async (url, init = {}) => {
    const target = String(url)
    requests.push({ url: target, ...init })
    if (handlers[target]) return handlers[target](init)
    if (target === metadataUrl) {
      metadataCalls += 1
      return Response.json(metadataCalls === 1 ? metadata : release({ tag_name: 'v9.9.9' }))
    }
    if (target.endsWith('.sha256')) return reply(checksum)
    return reply(zipBytes)
  }
  return { fetcher, requests, binaries: () => requests.filter(r => r.url.startsWith(base)) }
}

test('downloads ZIP and checksum from the tag resolved once', async () => {
  const { fetcher, requests } = fixture()
  const result = await downloadTemplate(fetcher)
  assert.deepEqual(result, { tag: 'v0.1.0', zip })
  assert.equal(requests.filter(r => r.url === metadataUrl).length, 1)
  assert.deepEqual(requests.map(r => r.url).filter(u => u !== metadataUrl).sort(), [
    `${base}/v0.1.0/starter-template.zip`,
    `${base}/v0.1.0/starter-template.zip.sha256`
  ])
  for (const request of requests) {
    assert.equal(request.redirect, 'follow')
    assert.ok(request.signal instanceof AbortSignal)
  }
  assert.equal(requests[0].headers.Accept, 'application/vnd.github+json')
  assert.equal(requests[1].headers.Accept, 'application/octet-stream')
})

test('never sends credentials', async () => {
  const { fetcher, requests } = fixture()
  await downloadTemplate(fetcher)
  for (const request of requests) {
    assert.deepEqual(Object.keys(request.headers).map(k => k.toLowerCase()).sort(), ['accept', 'user-agent'])
    assert.equal(request.headers['User-Agent'], 'gwctl')
  }
})

test('rejects broken release contracts before download', async () => {
  const assets = release().assets
  const cases = [
    release({ tag_name: 'v1.0' }),
    release({ tag_name: 'v1.0.0-rc.1' }),
    release({ draft: true }),
    release({ prerelease: true }),
    release({ assets: assets.slice(0, 1) }),
    release({ assets: assets.slice(1) })
  ]
  for (const metadata of cases) {
    const { fetcher, binaries } = fixture({ metadata })
    await assert.rejects(downloadTemplate(fetcher), error => error instanceof CliError && /배포 계약 오류/.test(error.message))
    assert.equal(binaries().length, 0)
  }
})

test('rejects non-HTTPS final URLs', async () => {
  const { fetcher } = fixture({ handlers: { [`${base}/v0.1.0/starter-template.zip`]: () => reply(zip, { url: 'http://example.org/x.zip' }) } })
  await assert.rejects(downloadTemplate(fetcher), error => error instanceof CliError)
})

test('maps HTTP failures', async () => {
  const failing = response => fixture({ handlers: { [metadataUrl]: response } }).fetcher
  await assert.rejects(downloadTemplate(failing(() => reply('', { status: 404 }))), /릴리즈 또는 asset이 없습니다/)
  await assert.rejects(downloadTemplate(failing(() => reply('', { status: 403 }))), /GitHub 요청 제한/)
  await assert.rejects(downloadTemplate(failing(() => reply('', { status: 429, headers: { 'x-ratelimit-reset': '1900000000' } }))), /GitHub 요청 제한.*\d{4}.*다시 시도/)
  await assert.rejects(downloadTemplate(failing(() => reply('', { status: 500 }))), /다운로드하지 못했습니다/)
  await assert.rejects(downloadTemplate(failing(() => { throw new TypeError('fetch failed') })), /다운로드하지 못했습니다/)
  await assert.rejects(downloadTemplate(failing(() => { throw new DOMException('timed out', 'TimeoutError') })), /다운로드하지 못했습니다/)
  const zipUrl = `${base}/v0.1.0/starter-template.zip`
  await assert.rejects(downloadTemplate(fixture({ handlers: { [zipUrl]: () => reply('', { status: 404 }) } }).fetcher), /릴리즈 또는 asset이 없습니다/)
})

test('verifies checksum and digest', async () => {
  const good = sha(zip)
  const bad = sha(Buffer.from('other'))
  const rejected = [
    `${good} ${TEMPLATE_ASSET}\n`,
    `${good.toUpperCase()}  ${TEMPLATE_ASSET}\n`,
    `${good}  other.zip\n`,
    `${bad}  ${TEMPLATE_ASSET}\n`,
    `${good}  ${TEMPLATE_ASSET}\n${'#'.repeat(1024)}`
  ]
  for (const checksum of rejected) {
    await assert.rejects(downloadTemplate(fixture({ checksum }).fetcher), error => error instanceof CliError)
  }
  const withDigest = digest => release({ assets: [{ name: TEMPLATE_ASSET, digest }, { name: `${TEMPLATE_ASSET}.sha256` }] })
  await downloadTemplate(fixture({ metadata: withDigest(null) }).fetcher)
  await downloadTemplate(fixture({ metadata: withDigest(`sha256:${good}`) }).fetcher)
  await assert.rejects(downloadTemplate(fixture({ metadata: withDigest(`sha256:${bad}`) }).fetcher), error => error instanceof CliError)
})

test('limits body size by bytes read', async () => {
  let cancelled = false
  const chunk = new Uint8Array(MiB)
  let sent = 0
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(sent++ < 10 ? chunk : new Uint8Array(1))
    },
    cancel() { cancelled = true }
  }, { highWaterMark: 0 })
  const handlers = { [`${base}/v0.1.0/starter-template.zip`]: () => reply(stream) }
  await assert.rejects(downloadTemplate(fixture({ handlers }).fetcher), error => error instanceof CliError && /크기/.test(error.message))
  assert.ok(cancelled)
})
