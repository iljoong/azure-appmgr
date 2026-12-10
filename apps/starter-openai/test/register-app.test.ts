// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { buildAppRecord, buildRequestMessage } from '../scripts/register-app.mjs'
import type { AppConfig } from '../scripts/app-config.mjs'

const base: AppConfig = {
  app: 'todo-x',
  displayName: 'Todo X',
  description: '할 일',
  port: 5175,
  apis: ['example-api'],
  gatewayUrl: '',
  deploy: {
    resourceGroup: '',
    environmentName: '',
    registryName: '',
    pullIdentityId: '',
    pullIdentityResourceGroup: '',
    workloadProfileName: '',
    fqdn: '',
  },
}

describe('buildAppRecord', () => {
  it('필드와 기본값을 채운다', () => {
    const r = buildAppRecord(base, { members: ['a@x.com'] })
    expect(r).toEqual({
      app: 'todo-x',
      displayName: 'Todo X',
      description: '할 일',
      enabled: true,
      access: 'members',
      members: ['a@x.com'],
      apis: ['example-api'],
      staticUpstream: null,
    })
  })

  it('deploy.fqdn이 있으면 staticUpstream을 만든다', () => {
    const cfg = { ...base, deploy: { ...base.deploy, fqdn: 'todo-x.internal.example.io' } }
    expect(buildAppRecord(cfg, { members: [], access: 'all' })).toMatchObject({
      access: 'all',
      staticUpstream: 'https://todo-x.internal.example.io',
    })
  })

  it('members를 정리하고 중복을 제거한다', () => {
    expect(buildAppRecord(base, { members: [' a@x.com ', 'a@x.com', '', 'b@x.com'] }).members).toEqual([
      'a@x.com',
      'b@x.com',
    ])
  })
})

describe('buildRequestMessage', () => {
  const record = buildAppRecord(base, { members: ['a@x.com'] })

  it('경로, 레코드 JSON, 전체 교체 문구를 포함한다', () => {
    const msg = buildRequestMessage(record, { gatewayUrl: 'https://gw.example.io', reason: 'create' })
    expect(msg).toContain('신규')
    expect(msg).toContain('https://gw.example.io/gw/admin')
    expect(msg).toContain(JSON.stringify(record, null, 2))
    expect(msg).toContain('관리 API PUT은 전체 교체이므로 레코드 전체를 저장해 주세요.')
  })

  it('변경 요청과 빈 게이트웨이 URL을 처리한다', () => {
    const msg = buildRequestMessage(record, { gatewayUrl: '', reason: 'update' })
    expect(msg).toContain('변경')
    expect(msg).toContain('https://<gateway-fqdn>/gw/admin')
  })
})

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const registerScript = fileURLToPath(new URL('../scripts/register-app.mjs', import.meta.url))

function runCli(config: AppConfig) {
  const dir = mkdtempSync(join(tmpdir(), 'reg-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'app.config.json'), JSON.stringify(config))
  return spawnSync(process.execPath, [registerScript, '--dir', dir, '--member', 'a@x.com'], {
    encoding: 'utf8',
    env: { ...process.env, GATEWAY_URL: '' },
  })
}

describe('CLI', () => {
  it('deploy.fqdn이 앱 이름과 다르면 경고한다', () => {
    const stale = runCli({ ...base, deploy: { ...base.deploy, fqdn: 'old-app.internal.example.io' } })
    expect(stale.status, stale.stderr).toBe(0)
    expect(stale.stderr).toContain('경고: deploy.fqdn(old-app.internal.example.io)')
    const ok = runCli({ ...base, deploy: { ...base.deploy, fqdn: 'todo-x.internal.example.io' } })
    expect(ok.stderr).toBe('')
  })

  it('--member로 두 파일을 생성한다', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reg-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'app.config.json'), JSON.stringify(base))
    const res = spawnSync(
      process.execPath,
      [new URL('../scripts/register-app.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), '--dir', dir, '--member', 'a@x.com', '--update'],
      { encoding: 'utf8', env: { ...process.env, GATEWAY_URL: '' } },
    )
    expect(res.status, res.stderr).toBe(0)
    const json = join(dir, 'registration', 'todo-x.json')
    const md = join(dir, 'registration', 'todo-x.request.md')
    expect(existsSync(json)).toBe(true)
    expect(JSON.parse(readFileSync(json, 'utf8')).members).toEqual(['a@x.com'])
    expect(readFileSync(md, 'utf8')).toContain('변경')
  })
})
