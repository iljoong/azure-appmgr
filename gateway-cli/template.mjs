import { createHash } from 'node:crypto'
import { CliError } from './client.mjs'

export const TEMPLATE_REPOSITORY = 'iljoong/azure-appmgr'
export const TEMPLATE_ASSET = 'starter-template.zip'

const CHECKSUM_ASSET = `${TEMPLATE_ASSET}.sha256`
const MAX_METADATA_BYTES = 1024 * 1024
const MAX_ZIP_BYTES = 10 * 1024 * 1024
const MAX_CHECKSUM_BYTES = 1024
const TIMEOUT_MS = 30_000
const tagPattern = /^v\d+\.\d+\.\d+$/
const checksumPattern = /^([0-9a-f]{64}) {2}starter-template\.zip\n?$/
const downloadFailed = '템플릿을 다운로드하지 못했습니다. 네트워크 연결을 확인한 뒤 다시 시도하세요.'

function rateLimitError(response) {
  const reset = Number(response.headers.get('x-ratelimit-reset'))
  const when = Number.isFinite(reset) && reset > 0 ? ` ${new Date(reset * 1000).toLocaleString('ko-KR')} 이후에 다시 시도하세요.` : ' 잠시 후 다시 시도하세요.'
  return new CliError(`GitHub 요청 제한에 도달했습니다.${when}`)
}

async function readLimited(response, limit) {
  const reader = response.body?.getReader()
  if (!reader) throw new CliError(downloadFailed)
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => {})
      throw new CliError(`응답 크기가 한도(${limit} bytes)를 초과했습니다.`)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks, total)
}

async function request(fetcher, url, accept, limit) {
  let response
  try {
    response = await fetcher(url, {
      headers: { Accept: accept, 'User-Agent': 'gwctl' },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
    if (response.status === 404) throw new CliError('릴리즈 또는 asset이 없습니다.')
    if (response.status === 403 || response.status === 429) throw rateLimitError(response)
    if (!response.ok) throw new CliError(downloadFailed)
    if (new URL(response.url || url).protocol !== 'https:') throw new CliError('HTTPS가 아닌 주소로 리디렉션되어 다운로드를 중단했습니다.')
    return await readLimited(response, limit)
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError(downloadFailed)
  }
}

function parseRelease(body) {
  let release
  try { release = JSON.parse(body.toString('utf8')) } catch { /* rejected below */ }
  const assets = Array.isArray(release?.assets) ? release.assets : []
  const zipAsset = assets.find(asset => asset?.name === TEMPLATE_ASSET)
  if (typeof release?.tag_name !== 'string' || !tagPattern.test(release.tag_name) || release.draft !== false || release.prerelease !== false
    || !zipAsset || !assets.some(asset => asset?.name === CHECKSUM_ASSET)) {
    throw new CliError('배포 계약 오류: 최신 릴리즈가 정식 버전이 아니거나 필수 asset이 없습니다.')
  }
  return { tag: release.tag_name, digest: zipAsset.digest ?? null }
}

export async function downloadTemplate(fetcher = fetch) {
  const metadata = await request(fetcher, `https://api.github.com/repos/${TEMPLATE_REPOSITORY}/releases/latest`, 'application/vnd.github+json', MAX_METADATA_BYTES)
  const { tag, digest } = parseRelease(metadata)
  const assetUrl = name => `https://github.com/${TEMPLATE_REPOSITORY}/releases/download/${tag}/${name}`
  const zip = await request(fetcher, assetUrl(TEMPLATE_ASSET), 'application/octet-stream', MAX_ZIP_BYTES)
  const checksum = await request(fetcher, assetUrl(CHECKSUM_ASSET), 'application/octet-stream', MAX_CHECKSUM_BYTES)
  const expected = checksumPattern.exec(checksum.toString('utf8'))?.[1]
  if (!expected) throw new CliError('checksum 파일 형식이 올바르지 않습니다.')
  const actual = createHash('sha256').update(zip).digest('hex')
  if (actual !== expected) throw new CliError('템플릿 ZIP의 checksum이 일치하지 않습니다.')
  if (digest !== null && digest !== `sha256:${actual}`) throw new CliError('템플릿 ZIP이 GitHub asset digest와 일치하지 않습니다.')
  return { tag, zip }
}
