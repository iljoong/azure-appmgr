import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const tenant = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const sub = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const root = `/subscriptions/${sub}/resourceGroups`
const pull = `${root}/platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/pull`
const worker = `example.azurecr.io/platform/worker@sha256:${'1'.repeat(64)}`
const digest = `sha256:${'2'.repeat(64)}`

test('new managed install builds committed bootstrap and requires both verifier checks', t => {
  const dir = join(process.cwd(), `install-${randomUUID()}`)
  const scripts = join(dir, 'scripts')
  const profile = join(dir, 'environments', 'demo')
  mkdirSync(scripts, { recursive: true })
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(profile, { recursive: true })
  for (const name of ['verify-common.ps1', 'initialize-managed-deployment.ps1']) {
    copyFileSync(new URL(`../scripts/${name}`, import.meta.url), join(scripts, name))
  }
  writeFileSync(join(dir, 'environments', 'index.json'), JSON.stringify({ environments: [{
    profile: 'demo', tenantId: tenant, subscriptionId: sub, resourceGroup: 'platform', gatewayAppName: 'gateway',
  }] }))
  writeFileSync(join(profile, 'deployments.md'), `- 프로필: demo
- Tenant ID: ${tenant}
- Subscription ID: ${sub}
- Resource Group: platform
- Gateway: gateway`)
  writeFileSync(join(scripts, 'verify-install-aca.ps1'), `
    param([Alias('Profile')]$Name, $WorkerImage, $BootstrapImage, $PullIdentityId, [switch]$SingleWriterConfirmed)
    [Console]::Error.WriteLine('VERIFY')
    if ($Name -cne 'demo' -or $WorkerImage -cne '${worker}' -or $PullIdentityId -ine '${pull}' -or
        !$SingleWriterConfirmed -or $BootstrapImage -cne 'example.azurecr.io/bootstrap@${digest}') { throw 'wrong inputs' }
    if ($env:MODE -eq 'extra') { 'unexpected verifier output' }
    [pscustomobject]@{
      AcaTagsVerified = $env:MODE -ne 'tags'
      SingleWriterVerified = ($env:MODE -eq 'writer' ? 'false' : $true)
    }
  `)
  function run(mode) {
    writeFileSync(join(profile, '.env'), `TENANT_ID=${tenant}
SUBSCRIPTION_ID=${sub}
RESOURCE_GROUP=platform
APPS_RESOURCE_GROUP=${mode === 'shared' ? 'PLATFORM' : 'apps'}
GATEWAY_APP_NAME=gateway
ACA_ENV_NAME=shared
ACR_NAME=example
ACR_RESOURCE_GROUP=images`)
    return spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $global:LASTEXITCODE = 0
      function az {
        $cmd = $args -join ' '
        if ($cmd -notlike '*--subscription ${sub}*') { throw 'wrong subscription' }
        switch -Wildcard ($cmd) {
          'account show *' {
            if ($env:MODE -eq 'tenant') { return '{"tenantId":"wrong","id":"${sub}"}' }
            return '{"tenantId":"${tenant}","id":"${sub}"}'
          }
          'group show *' {
            $group = $args[$args.IndexOf('--name') + 1]
            if ($env:MODE -eq 'group' -and $group -eq 'apps') { $group = 'other' }
            return @{ id = "${root}/$group" } | ConvertTo-Json
          }
          'resource list *' {
            if ($cmd -like '*--resource-group platform*' -and $env:MODE -eq 'gateway') {
              return '[{"type":"Microsoft.App/containerApps","name":"gateway"}]'
            }
            if ($cmd -like '*--resource-group apps*' -and $env:MODE -eq 'occupied') {
              return '[{"type":"Microsoft.Storage/storageAccounts","name":"store"}]'
            }
            return '[]'
          }
          'identity show *' {
            if ($cmd -notlike '*-g platform -n pull *') { throw 'wrong identity' }
            return '{"id":"${pull}"}'
          }
          'containerapp env show *' { return '{"id":"${root}/platform/providers/Microsoft.App/managedEnvironments/shared"}' }
          'acr show *' { return '{"id":"${root}/images/providers/Microsoft.ContainerRegistry/registries/example","loginServer":"example.azurecr.io"}' }
          'acr build *' {
            [Console]::Error.WriteLine('BUILD')
            $global:tag = $args[$args.IndexOf('--image') + 1]
            $ctx = $args[-2]
            if ($global:tag -notlike 'bootstrap:*' -or $cmd -notlike '*--registry example*' -or
                !(Test-Path (Join-Path $ctx 'Dockerfile')) -or !(Test-Path (Join-Path $ctx 'server.mjs'))) { throw 'wrong build' }
            if ($env:MODE -eq 'build') { $global:LASTEXITCODE = 1 }
            return 'build log'
          }
          'acr repository show *' {
            if ($args -contains 'platform/worker@sha256:${'1'.repeat(64)}') { return 'sha256:${'1'.repeat(64)}' }
            if (!$global:tag -or $args -notcontains $global:tag) { throw 'wrong image' }
            if ($env:MODE -eq 'digest') { return 'sha256:abc' }
            return '${digest}'
          }
          'acr repository list *' {
            if ($env:MODE -eq 'inventory') { return 'null' }
            return '["Other/Service","gateway","GATEWAY","bootstrap"]'
          }
          default { throw "unexpected command: $cmd" }
        }
      }
      $confirmed = $env:MODE -ne 'unconfirmed'
      & .\\scripts\\initialize-managed-deployment.ps1 -Profile demo -WorkerImage $env:WORKER -PullIdentityId '${pull}' -SingleWriterConfirmed:$confirmed |
        ConvertTo-Json -Compress
    `], { cwd: dir, encoding: 'utf8', timeout: 15000, env: {
      ...process.env, MODE: mode, WORKER: mode === 'registry' ? worker.replace('example', 'other') : worker,
    } })
  }
  const ok = run('ok')
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stderr, /BUILD[\s\S]*VERIFY/)
  assert.deepEqual(JSON.parse(ok.stdout), {
    BootstrapImage: `example.azurecr.io/bootstrap@${digest}`,
    ReservedRepositories: 'bootstrap,gateway,other/service,platform/worker',
    AcaTagsVerified: true, SingleWriterVerified: true,
  })
  for (const mode of ['unconfirmed', 'shared', 'registry', 'tenant', 'group', 'occupied', 'gateway',
    'build', 'digest', 'inventory', 'tags', 'writer', 'extra']) {
    const result = run(mode)
    assert.equal(result.status, 1, `${mode}: ${result.stderr}`)
    assert.equal(result.stdout.trim(), '', mode)
    if (['tags', 'writer', 'extra'].includes(mode)) assert.match(result.stderr, /VERIFY/, mode)
    else {
      assert.doesNotMatch(result.stderr, /VERIFY/, mode)
      if (!['build', 'digest', 'inventory'].includes(mode)) assert.doesNotMatch(result.stderr, /BUILD/, mode)
    }
  }
})
