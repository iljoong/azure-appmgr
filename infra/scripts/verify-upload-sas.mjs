import { pathToFileURL } from 'node:url'

export async function verifyUploadSas(input, send = fetch) {
  const invalid = () => new Error('upload/probe-… 전용 HTTPS 생성 권한 위임 SAS(유효기간 10분 이내)가 필요합니다.')
  let url
  try { url = new URL(input) } catch { throw invalid() }
  const q = url.searchParams
  const ttl = Date.parse(q.get('se')) - Date.now()
  if (url.protocol !== 'https:' || !/^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(url.hostname) ||
      url.port || url.username || url.password || url.hash || !/^\/upload\/probe-[a-f0-9-]{8,40}$/.test(url.pathname) ||
      new Set(q.keys()).size !== q.size || q.get('sp') !== 'c' || q.get('sr') !== 'b' ||
      q.get('spr') !== 'https' || !q.get('skoid') || !q.get('sig') || !(ttl > 0 && ttl <= 600_000)) throw invalid()

  async function put(target) {
    try {
      const response = await send(target, {
        method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain' },
        body: 'appmgr upload permission check\n',
      })
      await response.body?.cancel()
      return { status: response.status, code: response.headers.get('x-ms-error-code') }
    } catch { throw new Error('Blob 요청 실패: 개발망 연결·DNS·시간 제한을 확인하세요.') }
  }

  const created = await put(url)
  if (created.status !== 201) throw new Error(`테스트 Blob 생성 실패(HTTP ${created.status}).`)
  const repeated = await put(url)
  if (repeated.status !== 403 || repeated.code !== 'AuthorizationPermissionMismatch') {
    throw new Error(`기존 Blob 재작성 권한 거부를 확인하지 못했습니다(HTTP ${repeated.status}).`)
  }
  const other = new URL(url)
  other.pathname += '-control'
  const neighbor = await put(other)
  if (neighbor.status !== 403 || neighbor.code !== 'AuthenticationFailed') {
    throw new Error(`다른 테스트 Blob에 대한 서명 거부를 확인하지 못했습니다(HTTP ${neighbor.status}).`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== '--apply' || process.stdin.isTTY) {
      throw new Error('사용법: SAS URL을 파이프로 node infra/scripts/verify-upload-sas.mjs --apply 의 표준 입력에 전달하세요.')
    }
    process.stdin.setEncoding('utf8')
    let input = ''
    for await (const chunk of process.stdin) {
      input += chunk
      if (input.length > 8192) throw new Error('입력이 너무 깁니다.')
    }
    await verifyUploadSas(input.trim())
    console.log('SAS 검증 완료: 생성 허용, 재작성 및 다른 Blob 생성 거부.')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
