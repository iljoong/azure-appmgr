// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'

const repo = resolve(__dirname, '..')
const skill = join('.github', 'skills', 'azure-deploy')
const shell = [process.env.APP_TEST_SHELL, 'pwsh', 'powershell'].filter((name): name is string => Boolean(name)).find(
  name => spawnSync(name, ['-NoProfile', '-Command', 'exit 0']).status === 0,
)
const { app } = JSON.parse(readFileSync(join(repo, 'app.config.json'), 'utf8')) as { app: string }
const appFqdn = `${app}.internal.example.io`
const identityId = (group: string) =>
  `/subscriptions/test/resourceGroups/${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/existing-pull`

const baseDeploy = {
  resourceGroup: 'existing-rg',
  environmentName: 'existing-env',
  environmentResourceGroup: '',
  registryName: 'existing',
  pullIdentityId: identityId('existing-rg'),
  pullIdentityResourceGroup: '',
  workloadProfileName: '',
  fqdn: '',
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Options {
  deploy?: Partial<typeof baseDeploy>
  failBuild?: boolean
  identityLookup?: 'success' | 'failed' | 'empty'
  appExists?: boolean
  existingFqdn?: string
  args?: string
}

function deploy({ deploy: overrides = {}, failBuild = false, identityLookup = 'success', appExists = false, existingFqdn = appFqdn, args = '' }: Options = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'app-deploy-')))
  dirs.push(dir)
  cpSync(join(repo, 'scripts'), join(dir, 'scripts'), { recursive: true })
  for (const name of ['scripts', 'assets']) {
    cpSync(join(repo, skill, name), join(dir, skill, name), { recursive: true })
  }
  writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n')
  const config = JSON.parse(readFileSync(join(repo, 'app.config.json'), 'utf8'))
  config.deploy = { ...baseDeploy, ...overrides }
  writeFileSync(join(dir, 'app.config.json'), JSON.stringify(config, null, 2) + '\n')

  const log = join(dir, 'calls.jsonl')
  const harness = join(dir, 'harness.ps1')
  writeFileSync(harness, `
function global:az {
  $global:LASTEXITCODE = 0
  ConvertTo-Json -InputObject @($args) -Compress | Add-Content -LiteralPath $env:APP_TEST_LOG
  switch ($args[0..2] -join ' ') {
    'identity show --name' {
      if ($env:APP_TEST_IDENTITY_LOOKUP -eq 'failed') { $global:LASTEXITCODE = 3; return }
      if ($env:APP_TEST_IDENTITY_LOOKUP -eq 'empty') { return }
      $group = $args[$args.IndexOf('--resource-group') + 1]
      "/subscriptions/test/resourceGroups/$group/providers/Microsoft.ManagedIdentity/userAssignedIdentities/existing-pull"
      return
    }
    'containerapp env show' { 'koreacentral'; return }
    'containerapp show --name' { if ($env:APP_TEST_APP_EXISTS -eq 'true') { $env:APP_TEST_APP_FQDN } else { $global:LASTEXITCODE = 3 }; return }
    'acr show --name' { 'existing-acr-rg'; return }
    'acr build --registry' { if ($env:APP_TEST_FAIL_BUILD -eq 'true') { $global:LASTEXITCODE = 17 }; return }
    'acr repository show' { 'sha256:' + ('a' * 64); return }
    'deployment group create' { $env:APP_TEST_DEPLOY_FQDN; return }
    default { throw "Unexpected Azure command: $args" }
  }
}
Invoke-Expression "& '$env:APP_TEST_SCRIPT' $env:APP_TEST_ARGS"
if (-not $?) { exit 1 }
`)
  const result = spawnSync(shell!, ['-NoProfile', '-NonInteractive', '-File', harness], {
    encoding: 'utf8',
    cwd: dir,
    env: {
      ...process.env,
      APP_TEST_LOG: log,
      APP_TEST_SCRIPT: join(dir, skill, 'scripts', 'deploy.ps1'),
      APP_TEST_ARGS: args,
      APP_TEST_FAIL_BUILD: String(failBuild),
      APP_TEST_IDENTITY_LOOKUP: identityLookup,
      APP_TEST_APP_EXISTS: String(appExists),
      APP_TEST_APP_FQDN: existingFqdn,
      APP_TEST_DEPLOY_FQDN: appFqdn,
    },
  })
  const calls: string[][] = existsSync(log)
    ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    : []
  return { dir, result, calls, output: result.stdout + result.stderr }
}

const isCall = (...words: string[]) => (call: string[]) => words.every((word, i) => call[i] === word)
// PowerShell wraps long error text at the terminal width, so compare without ANSI codes, whitespace and box characters.
const ESC = String.fromCharCode(27)
const squash = (text: string) => text.replace(new RegExp(`${ESC}\\[[0-9;]*m`, 'g'), '').replace(/[\s|]+/g, '')
const valueOf = (call: string[], flag: string) => call[call.indexOf(flag) + 1]

describe.skipIf(!shell)(join(skill, 'scripts', 'deploy.ps1'), { timeout: 60_000 }, () => {
  test('stops with missing deploy settings before any az call', () => {
    const { result, calls, output } = deploy({ deploy: { registryName: '', environmentName: '' } })
    expect(result.status).not.toBe(0)
    expect(output).toContain('Missing deploy settings in app.config.json: environmentName, registryName')
    expect(calls).toEqual([])
  })

  test('resolves identity name in deploy or identity resource group before building', () => {
    for (const [identityResourceGroup, expectedGroup] of [['', 'existing-rg'], ['identity-rg', 'identity-rg']]) {
      const { result, calls, output } = deploy({
        deploy: { pullIdentityId: 'existing-pull', pullIdentityResourceGroup: identityResourceGroup },
      })
      expect(result.status, output).toBe(0)
      const lookupIndex = calls.findIndex(isCall('identity', 'show'))
      expect(lookupIndex).not.toBe(-1)
      const lookup = calls[lookupIndex]
      expect(valueOf(lookup, '--name')).toBe('existing-pull')
      expect(valueOf(lookup, '--resource-group')).toBe(expectedGroup)
      expect(valueOf(lookup, '--query')).toBe('id')
      expect(lookupIndex).toBeLessThan(calls.findIndex(isCall('acr', 'build')))
      expect(calls.find(isCall('deployment'))).toContain(`pullIdentityId=${identityId(expectedGroup)}`)
    }
  })

  test('stops if identity lookup fails or is empty', () => {
    for (const identityLookup of ['failed', 'empty'] as const) {
      const { result, calls } = deploy({ deploy: { pullIdentityId: 'existing-pull' }, identityLookup })
      expect(result.status).not.toBe(0)
      expect(calls.some(isCall('identity'))).toBe(true)
      expect(calls.some(isCall('acr', 'build'))).toBe(false)
      expect(calls.some(isCall('deployment'))).toBe(false)
    }
  })

  test('looks up the shared environment without changing the app deployment group', () => {
    const { calls, result, output } = deploy({ deploy: { environmentResourceGroup: 'platform' } })
    expect(result.status, output).toBe(0)
    expect(valueOf(calls.find(isCall('containerapp', 'env'))!, '--resource-group')).toBe('platform')
    const deployment = calls.find(isCall('deployment'))!
    expect(valueOf(deployment, '--resource-group')).toBe('existing-rg')
    expect(deployment).toContain('environmentResourceGroup=platform')
  })

  test('deploys with the deployment skill script and asset inside the project', () => {
    const { dir, result, calls, output } = deploy()
    expect(result.status, output).toBe(0)
    const build = calls.find(isCall('acr', 'build'))!
    expect(build.some(arg => new RegExp(`^${app}:${app}-\\d+$`).test(arg))).toBe(true)
    expect(build).not.toContain('--no-wait')
    expect(build).not.toContain('--no-logs')
    expect(resolve(build.at(-1)!)).toBe(resolve(dir))
    expect(existsSync(resolve(dir, valueOf(build, '--file')))).toBe(true)
    const deployment = calls.find(isCall('deployment'))!
    const template = valueOf(deployment, '--template-file')
    expect(isAbsolute(template)).toBe(true)
    expect(resolve(template)).toBe(resolve(dir, skill, 'assets', 'app.bicep'))
    expect(existsSync(template)).toBe(true)
    for (const parameter of [
      `appName=${app}`, 'environmentName=existing-env', 'location=koreacentral',
      'registryName=existing', 'registryResourceGroup=existing-acr-rg',
      `pullIdentityId=${identityId('existing-rg')}`, `imageDigest=sha256:${'a'.repeat(64)}`,
    ]) expect(deployment).toContain(parameter)
    expect(valueOf(deployment, '--mode')).toBe('Incremental')
    expect(output).toContain(`Deployed: https://${appFqdn}`)
    expect(output).toContain(`Next: gwctl apps set ${app} --static-upstream https://${appFqdn} --dry-run`)
  })

  test('refuses to overwrite an existing app without fqdn record unless -Force', () => {
    const refused = deploy({ appExists: true })
    expect(refused.result.status).not.toBe(0)
    expect(squash(refused.output)).toContain(
      squash(`Container App '${app}' already exists and was not deployed from this project. Use -Force if it is yours.`),
    )
    expect(refused.calls.some(isCall('deployment'))).toBe(false)
    expect(refused.calls.some(isCall('acr', 'build'))).toBe(false)

    const forced = deploy({ appExists: true, args: '-Force' })
    expect(forced.result.status, forced.output).toBe(0)
    expect(forced.calls.some(isCall('deployment'))).toBe(true)

    const recorded = deploy({ appExists: true, deploy: { fqdn: appFqdn.toUpperCase() } })
    expect(recorded.result.status, recorded.output).toBe(0)
    expect(recorded.calls.some(isCall('deployment'))).toBe(true)
  })

  test('refuses when the existing app FQDN does not match a stale deploy.fqdn unless -Force', () => {
    const stale = { appExists: true, existingFqdn: 'other-team.internal.example.io', deploy: { fqdn: appFqdn } }
    const refused = deploy(stale)
    expect(refused.result.status).not.toBe(0)
    expect(squash(refused.output)).toContain(
      squash(`Container App '${app}' already exists with FQDN 'other-team.internal.example.io' which does not match deploy.fqdn '${appFqdn}'. Use -Force if it is yours.`),
    )
    expect(refused.calls.some(isCall('deployment'))).toBe(false)
    expect(refused.calls.some(isCall('acr', 'build'))).toBe(false)

    const forced = deploy({ ...stale, args: '-Force' })
    expect(forced.result.status, forced.output).toBe(0)
    expect(forced.calls.some(isCall('deployment'))).toBe(true)
  })

  test('does not deploy when ACR build fails', () => {
    const { result, calls } = deploy({ failBuild: true })
    expect(result.status).not.toBe(0)
    expect(calls.some(isCall('acr', 'build'))).toBe(true)
    expect(calls.some(isCall('deployment'))).toBe(false)
  })

  test('writes deploy.fqdn back to app.config.json and keeps other keys', () => {
    const { dir, result, output } = deploy()
    expect(result.status, output).toBe(0)
    const raw = readFileSync(join(dir, 'app.config.json'))
    expect(raw[0]).not.toBe(0xef)
    const expected = JSON.parse(readFileSync(join(repo, 'app.config.json'), 'utf8'))
    expected.deploy = { ...baseDeploy, fqdn: appFqdn }
    expect(raw.toString('utf8')).toBe(JSON.stringify(expected, null, 2) + '\n')
  })
})
