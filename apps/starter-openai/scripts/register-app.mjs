import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadAppConfig, resolveGatewayUrl } from './app-config.mjs'

export function buildAppRecord(config, { members, access = 'members' }) {
  const cleaned = [...new Set(members.map((m) => m.trim()).filter(Boolean))]
  return {
    app: config.app,
    displayName: config.displayName,
    description: config.description,
    enabled: true,
    access,
    members: cleaned,
    apis: config.apis,
    staticUpstream: config.deploy?.fqdn ? `https://${config.deploy.fqdn}` : null,
  }
}

export function buildRequestMessage(record, { gatewayUrl, reason }) {
  const kind = reason === 'update' ? '변경 요청' : '신규 요청'
  const base = (gatewayUrl || 'https://<gateway-fqdn>').replace(/\/+$/, '')
  const list = (items) => (items.length ? items.join(', ') : '(없음)')
  return [
    `# 게이트웨이 앱 등록 요청 (${kind})`,
    '',
    `게이트웨이 관리자 화면 \`${base}/gw/admin\` 에서 아래 값으로 앱 \`${record.app}\` 을(를) 등록해 주세요.`,
    '',
    '## 입력할 필드 값',
    '',
    '| 필드 | 값 |',
    '| --- | --- |',
    `| app | ${record.app} |`,
    `| displayName | ${record.displayName} |`,
    `| description | ${record.description || '(없음)'} |`,
    `| enabled | ${record.enabled} |`,
    `| access | ${record.access} |`,
    `| members | ${list(record.members)} |`,
    `| apis | ${list(record.apis)} |`,
    `| staticUpstream | ${record.staticUpstream ?? '(배포 전 - 비워 둠)'} |`,
    '',
    '## 레코드 JSON',
    '',
    '```json',
    JSON.stringify(record, null, 2),
    '```',
    '',
    '## 확인 사항',
    '',
    `- \`apis\`(${list(record.apis)})의 각 API가 게이트웨이 카탈로그에 등록되어 있어야 합니다.`,
    '- 각 API에 대해 게이트웨이 앱에 위임 권한(delegated permission)이 추가되고 관리자 동의가 완료되어야 합니다.',
    '- 관리 API PUT은 전체 교체이므로 레코드 전체를 저장해 주세요.',
    '',
  ].join('\n')
}

function parseArgs(argv) {
  const opts = { members: [], access: 'members', update: false, dir: process.cwd() }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--member') opts.members.push(argv[++i] ?? '')
    else if (a === '--access') opts.access = argv[++i]
    else if (a === '--update') opts.update = true
    else if (a === '--dir') opts.dir = resolve(argv[++i] ?? '.')
    else throw new Error(`알 수 없는 옵션입니다: ${a}`)
  }
  if (opts.access !== 'members' && opts.access !== 'all') {
    throw new Error('--access는 members 또는 all 이어야 합니다.')
  }
  return opts
}

function readEnvGatewayUrl(dir) {
  const file = join(dir, '.env')
  if (!existsSync(file)) return undefined
  const line = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .find((l) => /^\s*GATEWAY_URL\s*=/.test(l))
  return line?.split('=').slice(1).join('=').trim().replace(/^["']|["']$/g, '')
}

function azUpn() {
  const r = spawnSync('az account show --query user.name -o tsv', { shell: true, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : ''
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2))
    const config = loadAppConfig(opts.dir)
    if (config.deploy?.fqdn && !config.deploy.fqdn.toLowerCase().startsWith(`${config.app}.`)) {
      console.warn(`경고: deploy.fqdn(${config.deploy.fqdn})이 앱 이름('${config.app}')으로 시작하지 않습니다. 앱 이름을 바꾼 뒤라면 deploy.fqdn이 이전 앱의 값일 수 있으니 확인하세요. staticUpstream에 잘못된 주소가 들어갈 수 있습니다.`)
    }
    let members = opts.members
    if (members.filter((m) => m.trim()).length === 0) {
      const upn = azUpn()
      if (!upn) throw new Error('--member <UPN>을 지정하세요.')
      members = [upn]
    }
    const record = buildAppRecord(config, { members, access: opts.access })
    const gatewayUrl = resolveGatewayUrl(config, {
      GATEWAY_URL: process.env.GATEWAY_URL || readEnvGatewayUrl(opts.dir),
    })
    const message = buildRequestMessage(record, { gatewayUrl, reason: opts.update ? 'update' : 'create' })
    const outDir = join(opts.dir, 'registration')
    mkdirSync(outDir, { recursive: true })
    const jsonPath = join(outDir, `${config.app}.json`)
    const mdPath = join(outDir, `${config.app}.request.md`)
    writeFileSync(jsonPath, JSON.stringify(record, null, 2) + '\n')
    writeFileSync(mdPath, message)
    console.log(`등록 요청서를 만들었습니다:\n  ${jsonPath}\n  ${mdPath}`)
    console.log('게이트웨이 관리자에게 요청서(request.md)를 전달해 주세요.')
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main()
