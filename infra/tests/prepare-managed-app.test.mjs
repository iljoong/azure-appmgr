import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const tenant = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const sub = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const root = `/subscriptions/${sub}/resourceGroups`
const platform = `${root}/platform/providers`
const image = `example.azurecr.io/bootstrap@sha256:${'1'.repeat(64)}`

test('operator preparation checks the target and never updates existing apps', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'prepare-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const scripts = join(dir, 'scripts')
  mkdirSync(scripts)
  for (const name of ['prepare-managed-app.ps1', 'verify-common.ps1']) {
    copyFileSync(new URL(`../scripts/${name}`, import.meta.url), join(scripts, name))
  }
  const folder = join(dir, 'environments', 'demo')
  mkdirSync(folder, { recursive: true })
  const env = join(folder, '.env')
  writeFileSync(env, `TENANT_ID=${tenant}\nSUBSCRIPTION_ID=${sub}\nRESOURCE_GROUP=platform\nAPPS_RESOURCE_GROUP=apps\nACA_ENV_NAME=shared\nGATEWAY_APP_NAME=gateway\nDEPLOYMENT_WORKER_JOB_NAME=worker\nACR_NAME=example\n`)
  const entry = { profile: 'demo', tenantId: tenant, subscriptionId: sub, resourceGroup: 'platform', gatewayAppName: 'gateway' }
  const settings = {
    DEPLOYMENT_ACA_ENVIRONMENT_ID: `${platform}/Microsoft.App/managedEnvironments/shared`,
    DEPLOYMENT_ACA_LOCATION: 'Korea Central', DEPLOYMENT_ACA_DOMAIN: 'demo.azurecontainerapps.io',
    DEPLOYMENT_PULL_IDENTITY_ID: `${platform}/Microsoft.ManagedIdentity/userAssignedIdentities/pull`,
    DEPLOYMENT_ACR_LOGIN_SERVER: 'example.azurecr.io', DEPLOYMENT_APPS_RESOURCE_GROUP_ID: `${root}/apps`,
  }
  function run(mode, flags = '') {
    const entries = mode === 'duplicate' ? [entry, { ...entry, profile: 'Demo' }]
      : [{ ...entry, gatewayAppName: mode === 'wrong-gateway' ? 'other' : 'gateway' }]
    writeFileSync(join(dir, 'environments', 'index.json'), JSON.stringify({ environments: entries }))
    writeFileSync(join(folder, 'deployments.md'), `# 환경별 배포 기록
- 프로필: demo
- Tenant ID: ${tenant}
- Subscription ID: ${sub}
- Resource Group: ${mode === 'wrong-history' ? 'other' : 'platform'}
- Gateway: gateway
`)
    const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
      $global:LASTEXITCODE = 0
      function az {
        [Console]::WriteLine('AZ_CALL')
        if ($args -notcontains '${sub}') { throw 'wrong subscription' }
        switch ($args[0]) {
          account { '{"tenantId":"${tenant}","id":"${sub}"}' }
          group { '{"id":"${root}/apps"}' }
          containerapp { $env:JOB }
          default { throw 'unexpected command' }
        }
      }
      function Invoke-WebRequest {
        param($Method,$Uri,$Headers,$Body,[switch]$SkipHttpErrorCheck)
        if ($Uri -notlike 'https://management.azure.com${root}/apps/providers/Microsoft.App/containerApps/orders?api-version=2025-01-01') { throw 'wrong target' }
        if ($Method -eq 'PUT') {
          [Console]::WriteLine('WRITE')
          $global:created = $Body | ConvertFrom-Json
          $tags = $global:created.tags
          if ($tags.'appmgr-managed' -cne 'true' -or $tags.'appmgr-app' -cne 'orders' -or
              $tags.'appmgr-generation' -cnotmatch '^orders\\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -or
              $tags.'appmgr-change' -cne ($tags.'appmgr-generation' + '/bootstrap')) { throw 'wrong tags' }
          if ($global:created.location -cne 'koreacentral') { throw 'wrong location' }
          $scale = $global:created.properties.template.scale
          if ($scale.minReplicas -ne 1 -or $scale.maxReplicas -ne 2) { throw 'wrong bootstrap scale' }
          return @{StatusCode=201}
        }
        if ($env:MODE -eq 'null') { return @{StatusCode=200; Content='null'} }
        if (!$global:created) {
          if ($env:MODE -eq 'race' -and $global:missing) {
            return @{StatusCode=200; Content='{"id":"${root}/apps/providers/Microsoft.App/containerApps/orders"}'}
          }
          $global:missing = $true
          return @{StatusCode=404}
        }
        $a = $global:created
        $a | Add-Member id '${root}/apps/providers/Microsoft.App/containerApps/orders'
        $a.properties | Add-Member provisioningState Succeeded
        $a.properties | Add-Member latestReadyRevisionName 'orders--bootstrap'
        $a.properties | Add-Member latestRevisionName 'orders--bootstrap'
        $a.properties.configuration.ingress | Add-Member fqdn 'orders.internal.demo.azurecontainerapps.io'
        if ($env:MODE -eq 'drift') { $a.properties.configuration.ingress.traffic[0].weight = 50 }
        if ($env:MODE -eq 'untagged') { $a.tags = $null }
        if ($env:MODE -eq 'foreign') {
          $a.tags.'appmgr-generation' = 'orders.12345678-1234-4234-8234-123456789abc'
          $a.tags.'appmgr-change' = $a.tags.'appmgr-generation' + '/bootstrap'
        }
        if ($env:MODE -eq 'changed') { $a.tags.'appmgr-change' = 'other' }
        @{StatusCode=200; Content=($a | ConvertTo-Json -Depth 20)}
      }
      if ($env:MODE -eq 'existing') { $global:created = [pscustomobject]@{properties=[pscustomobject]@{configuration=@{ingress=@{}}}} }
      & ./scripts/prepare-managed-app.ps1 -Profile $env:TARGET -App orders -Image '${image}' ${flags}
    `], { cwd: dir, encoding: 'utf8', timeout: 10000, env: {
      ...process.env, TARGET: mode === 'missing-profile' ? 'other' : 'demo', MODE: mode,
      JOB: JSON.stringify(Object.entries({
        ...settings,
        DEPLOYMENT_PULL_IDENTITY_ID: mode === 'azure-pull-id'
          ? settings.DEPLOYMENT_PULL_IDENTITY_ID.replace('/resourceGroups/', '/resourcegroups/')
          : mode === 'foreign-pull-id'
            ? settings.DEPLOYMENT_PULL_IDENTITY_ID.replace(sub, tenant)
            : settings.DEPLOYMENT_PULL_IDENTITY_ID,
        DEPLOYMENT_CLEANUP_APPS: mode === 'cleanup' ? 'inventory, orders' : 'inventory',
      }).map(([name, value]) => ({ name, value: mode === 'wrong' && name.endsWith('GROUP_ID') ? 'wrong' : value }))),
    } })
    assert.ifError(result.error)
    return result
  }
  const preview = run('missing')
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /MISSING/)
  assert.doesNotMatch(preview.stdout, /WRITE/)
  const apply = '-Apply -SingleWriterVerified'
  for (const mode of ['missing-profile', 'duplicate', 'wrong-gateway', 'wrong-history']) {
    await t.test(`rejects ${mode} before Azure access`, () => {
      const result = run(mode, apply)
      assert.notEqual(result.status, 0)
      assert.doesNotMatch(result.stdout, /AZ_CALL|WRITE/)
    })
  }
  for (const mode of ['null', 'race', 'cleanup', 'foreign-pull-id']) {
    await t.test(`rejects ${mode} before PUT`, () => {
      const result = run(mode, apply)
      assert.doesNotMatch(result.stdout, /WRITE/)
      assert.notEqual(result.status, 0)
    })
  }
  for (const [mode, flags] of [['missing', '-Apply'], ['wrong', apply], ['existing', apply]]) {
    const result = run(mode, flags)
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.stdout, /WRITE/)
  }
  for (const mode of ['missing', 'azure-pull-id']) {
    const created = run(mode, apply)
    assert.equal(created.status, 0, created.stderr)
    assert.match(created.stdout, /WRITE[\s\S]*CONFIG_OK/)
  }
  for (const mode of ['drift', 'untagged', 'foreign', 'changed']) {
    assert.match(run(mode, apply).stderr, /UNSAFE_TARGET/)
  }
})
