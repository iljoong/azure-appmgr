import { parseArgs } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { checkApp, checkDeploymentId, CliError, guid } from './client.mjs'
import { packageSource } from './source.mjs'
import { prepareConfig } from './sync.mjs'

const states = new Set(['awaitingUpload', 'queued', 'building', 'deploying', 'verifying', 'linking', 'succeeded', 'failed', 'expired', 'needsOperator'])
const finished = new Set(['succeeded', 'failed', 'expired', 'needsOperator'])

export function parseDeployment(group, action, args) {
  const appCommand = group === 'apps' && ['deploy', 'sync'].includes(action)
  if (!appCommand && !(group === 'deployments' && ['status', 'wait', 'logs'].includes(action))) return
  const deploy = action === 'deploy'
  const options = { json: { type: 'boolean' } }
  if (appCommand) for (const key of ['no-confirm', 'dry-run']) options[key] = { type: 'boolean' }
  if (deploy) options['no-wait'] = { type: 'boolean' }
  if (deploy) options['upload-mode'] = { type: 'string', default: 'sas' }
  if (action === 'logs') options.cursor = { type: 'string' }
  let parsed
  try { parsed = parseArgs({ args, options, allowPositionals: true }) }
  catch { throw new CliError('배포 명령 옵션을 확인하세요. gwctl --help') }
  if (parsed.positionals.length !== 1) throw new CliError('앱 또는 배포 ID 한 개를 지정하세요.')
  const { values, positionals: [id] } = parsed
  if (deploy && !['sas', 'gateway'].includes(values['upload-mode'])) throw new CliError('--upload-mode는 sas 또는 gateway여야 합니다.')
  return { action, id: appCommand ? checkApp(id) : checkDeploymentId(id), noConfirm: values['no-confirm'],
    noWait: values['no-wait'], dryRun: values['dry-run'], cursor: values.cursor, uploadMode: values['upload-mode'] }
}

function readStatus(value, id) {
  if (value?.deploymentId !== id || !states.has(value.status)) throw new CliError('Gateway 배포 상태 응답을 확인하세요.')
  const { status, digest, error, appPath } = value
  const result = { deploymentId: id, status }
  if (/^sha256:[a-f0-9]{64}$/.test(digest)) result.digest = digest
  if (appPath === `/app/${id.split('.')[0]}/`) result.appPath = appPath
  if (status === 'succeeded' && value.previewUrl === `/app/${id.split('.')[0]}-stage/`) result.previewUrl = value.previewUrl
  if (typeof error === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error)) result.error = error
  return result
}

function readLogs(value) {
  const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/
  if (!Array.isArray(value?.events) || !value.events.every(e => states.has(e?.status) && iso.test(e.at))
    || !(value.nextCursor === null || (typeof value.nextCursor === 'string' && /^\d{1,8}$/.test(value.nextCursor)))) {
    throw new CliError('Gateway 배포 이벤트 응답을 확인하세요.')
  }
  return { events: value.events.map(({ status, at }) => ({ status, at })), nextCursor: value.nextCursor }
}

function blobUrl(value, id, expiresAt) {
  const url = typeof value === 'string' && URL.parse(value)
  const invalid = () => { throw new CliError('Gateway 업로드 주소 또는 만료 시간이 올바르지 않습니다.') }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
    || !/^[a-z0-9]{3,24}\.blob\.core\.(?:windows\.net|usgovcloudapi\.net|chinacloudapi\.cn)$/.test(url.hostname)
    || !/^\/[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\/[^/]+$/.test(url.pathname)
    || !url.pathname.endsWith(`/${id}.tar.gz`)) invalid()
  const q = url.searchParams
  if (q.get('sp') !== 'c' || q.get('sr') !== 'b' || q.get('spr') !== 'https' || !q.get('sig')
    || !guid.test(q.get('skoid')) || !guid.test(q.get('sktid'))
    || [...q.keys()].some(k => q.getAll(k).length !== 1)
    || !(Date.parse(expiresAt) > Date.now()) || !(Date.parse(q.get('se')) > Date.now())) invalid()
  return url
}

async function upload(ticket, id, bytes, fetcher) {
  const url = blobUrl(ticket.uploadUrl, id, ticket.expiresAt)
  let response
  try {
    response = await fetcher(url, {
      method: 'PUT', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(600_000),
      headers: { 'x-ms-blob-type': 'BlockBlob', 'If-None-Match': '*', 'Content-Type': 'application/gzip' }, body: bytes,
    })
  } catch { throw new CliError('Blob 업로드에 연결하지 못했습니다. 배포 완료 요청은 보내지 않았습니다.') }
  if (response.status !== 201) throw new CliError(`Blob 업로드 실패 (HTTP ${response.status}). 배포 완료 요청은 보내지 않았습니다.`)
}

async function wait(client, id, log) {
  const deadline = performance.now() + 30 * 60_000
  let previous
  while (performance.now() < deadline) {
    const state = readStatus((await client.deployment(id)).data, id)
    if (state.status !== previous) log(`${id}: ${state.status}`)
    if (finished.has(state.status)) return state
    previous = state.status
    await sleep(3000)
  }
  throw new CliError(`로컬 대기 시간이 초과되었습니다. 서버 배포를 취소하지 않았습니다. gwctl deployments wait ${id}`)
}

export async function runDeployment(command, { client, cwd, confirm, log, fetcher = fetch }) {
  const { action, id } = command
  if (action === 'logs') return readLogs((await client.deploymentLogs(id, command.cursor)).data)
  if (action === 'status') return readStatus((await client.deployment(id)).data, id)
  if (action === 'wait') return wait(client, id, log)
  const { gatewayOrigin } = client.target
  const { data: app } = await client.read(id)
  if (app?.app !== id || app.stage !== 'dev' || !guid.test(client.target.account)) throw new CliError('개발 앱과 로그인 계정을 확인하세요.')
  const { data: remote, etag } = await client.read(id, true)
  const deploy = action === 'deploy'
  if (deploy && (typeof etag !== 'string' || !etag.trim() || etag.trim() === '*')) {
    throw new CliError('앱 설정의 구체적인 ETag가 없습니다. Gateway를 업데이트하세요.')
  }
  const plan = await (deploy ? packageSource : prepareConfig)(cwd, id, gatewayOrigin, remote)
  const preview = { ...client.target, gatewaySource: plan.gatewayUrl === '' ? 'verifiedProfile' : 'app.config.json',
    app: id, ...plan.preview, ...(deploy && { commit: plan.commit, compressedBytes: plan.bytes.length, uploadMode: command.uploadMode }) }
  if (command.dryRun) return preview
  if (!await confirm(preview)) throw new CliError(deploy ? '배포를 취소했습니다.' : '동기화를 취소했습니다.')
  await plan.apply()
  if (!deploy) return { ...preview, applied: true }
  try {
    const result = await submit(command, client, plan, etag, log, fetcher)
    if (preview.changed && finished.has(result.status) && result.status !== 'succeeded') log(retained)
    return result
  } catch (error) {
    if (preview.changed) log(retained)
    throw error
  }
}

const retained = '로컬 app.config.json은 동기화된 상태로 유지됩니다.'

async function submit(command, client, { commit, bytes }, etag, log, fetcher) {
  const { id } = command
  const { data: ticket } = await client.startDeployment(id, commit, command.uploadMode, etag)
  const deploymentId = checkDeploymentId(ticket?.deploymentId, id)
  log(`배포 ID: ${deploymentId} (재조회: gwctl deployments status ${deploymentId})`)
  if (command.uploadMode === 'gateway') {
    if (ticket.uploadMode !== 'gateway' || ticket.uploadUrl !== undefined || !(Date.parse(ticket.expiresAt) > Date.now())) {
      throw new CliError('Gateway 중계 티켓이 올바르지 않습니다.')
    }
    await client.uploadSource(id, deploymentId, bytes)
  } else await upload(ticket, deploymentId, bytes, fetcher)
  const accepted = readStatus((await client.completeDeployment(id, deploymentId)).data, deploymentId)
  if (accepted.status === 'awaitingUpload') throw new CliError('Gateway가 업로드를 접수하지 않았습니다.')
  return command.noWait ? accepted : wait(client, deploymentId, log)
}
