import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const tenant = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const sub = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const root = `/subscriptions/${sub}/resourceGroups`
const group = `${root}/apps`
const writer = `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/9b242c2a-9832-5af3-b6be-7943103ac726`
const platform = `${root}/platform/providers`
const pull = `${platform}/Microsoft.ManagedIdentity/userAssignedIdentities/demo-acr-pull-mi`
const environment = `${platform}/Microsoft.App/managedEnvironments/shared`
const worker = `example.azurecr.io/demo-deployment-worker@sha256:${'1'.repeat(64)}`
const bootstrap = `example.azurecr.io/bootstrap@sha256:${'2'.repeat(64)}`

test('new-install ACA checks require an isolated, successful disposable round trip and verified cleanup', t => {
  const dir = mkdtempSync(join(process.cwd(), 'verify-install-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const scripts = join(dir, 'scripts')
  mkdirSync(scripts)
  for (const file of ['verify-install-aca.ps1', 'verify-common.ps1']) {
    copyFileSync(new URL(`../scripts/${file}`, import.meta.url), join(scripts, file))
  }
  const folder = join(dir, 'environments', 'demo')
  mkdirSync(folder, { recursive: true })
  const entry = { profile: 'demo', tenantId: tenant, subscriptionId: sub, resourceGroup: 'platform', gatewayAppName: 'gateway' }
  writeFileSync(join(dir, 'environments', 'index.json'), JSON.stringify({ environments: [entry] }))
  writeFileSync(join(folder, '.env'), `TENANT_ID=${tenant}
SUBSCRIPTION_ID=${sub}
RESOURCE_GROUP=platform
APPS_RESOURCE_GROUP=apps
RESOURCE_PREFIX=demo
LOCATION=koreacentral
ACA_ENV_NAME=shared
GATEWAY_APP_NAME=gateway
DEPLOYMENT_WORKER_JOB_NAME=
ACR_NAME=example
`)
  writeFileSync(join(folder, 'deployments.md'), `- 프로필: demo
- Tenant ID: ${tenant}
- Subscription ID: ${sub}
- Resource Group: platform
- Gateway: gateway
`)
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $global:LASTEXITCODE = 0
    function Start-Sleep {}
    function az {
      $a = $args
      function opt($key) { $a[[array]::IndexOf($a, $key) + 1] }
      if ((opt '--subscription') -ne '${sub}') { throw 'wrong subscription' }
      $reply = switch -Wildcard ($a -join ' ') {
        'account show *' { @{id='${sub}';tenantId='${tenant}'} }
        'group show *' { @{id='${root}/' + (opt '-n')} }
        'resource list *' {
          if ((opt '-g') -eq 'platform') {
            if ($mode -eq 'existing') { return '[{"id":"${platform}/Microsoft.App/jobs/worker"}]' }
            return '[]'
          }
          if ($mode -eq 'occupied') { return '[{"id":"${group}/providers/Microsoft.App/containerApps/other"}]' }
          if ($mode -eq 'stale-list' -and $state.started -and $db.Count -gt 1) { return '[]' }
          return ConvertTo-Json -InputObject @($db.Values | Where-Object id -notlike '*/roleAssignments/*') -Depth 20 -Compress
        }
        'containerapp env show *' { @{id='${environment}';location='Korea Central';properties=@{provisioningState='Succeeded'}} }
        'acr show *' { @{id='${platform}/Microsoft.ContainerRegistry/registries/example';loginServer='example.azurecr.io'} }
        'identity show *' {
          if ((opt '-g') -ne 'platform' -or (opt '-n') -ne 'demo-acr-pull-mi') { throw 'wrong identity' }
          @{id='${pull}';tenantId='${tenant}'}
        }
        'role definition list *' {
          $actions = @('Microsoft.App/containerApps/read','Microsoft.App/containerApps/write','Microsoft.App/containerApps/revisions/read')
          if ($mode -eq 'broad') { $actions += '*' }
          return ConvertTo-Json -InputObject @(@{roleName='App Manager app writer abc';roleType='CustomRole'
            id=($mode -eq 'lookalike' ? '/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${tenant}' : '${writer}')
            assignableScopes=@('${group}');permissions=@(@{actions=$actions;notActions=@();dataActions=@();notDataActions=@()})}) -Depth 8
        }
        'role assignment list *' {
          if ((opt '--scope') -eq '${group}') {
            if ($a -notcontains '--include-inherited') { throw 'missing inherited assignments' }
            if ($mode -eq 'writer') { return '[{"scope":"${group}","principalId":"${tenant}","roleDefinitionId":"/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${tenant}","roleDefinitionName":"App Manager app writer abc"}]' }
            return '[{"scope":"/subscriptions/${sub}","principalId":"${tenant}","roleDefinitionId":"/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${sub}","roleDefinitionName":"Owner"}]'
          }
          return ConvertTo-Json -InputObject @($db.Values | Where-Object id -like '*/roleAssignments/*' | ForEach-Object {
            @{id=$_.id;scope=(opt '--scope');principalId=$_.properties.principalId;roleDefinitionId=$_.properties.roleDefinitionId}
          }) -Depth 8
        }
        'rest *' {
          $id = ((opt '--url') -split '\\?')[0] -replace '^https://management.azure.com',''
          $method = opt '--method'
          if ($method -eq 'get') { $db[$id]; break }
          if ($method -eq 'delete') {
            $deleted.Add($id)
            if ($mode -ne 'residue' -or $id -notlike '*/jobs/*') { $db.Remove($id) }
            return
          }
          $body = Get-Content -LiteralPath (opt '--body').Substring(1) -Raw | ConvertFrom-Json -AsHashtable
          $writes.Add(@{method=$method;id=$id;body=$body})
          if ($method -eq 'put' -and $a -notcontains 'If-None-Match=*') { throw 'unconditional create' }
          $r = $db[$id] ?? @{id=$id;properties=@{}}
          foreach ($key in $body.Keys) {
            if ($key -ne 'properties') { $r[$key]=$body[$key]; continue }
            foreach ($k in $body.properties.Keys) { $r.properties[$k]=$body.properties[$k] }
          }
          $r.properties.provisioningState='Succeeded'
          if ($id -like '*/userAssignedIdentities/*') { $r.properties.clientId='${tenant}'; $r.properties.principalId='${sub}' }
          if ($id -like '*/containerApps/*' -and $id -notlike '*/roleAssignments/*') {
            $r.properties.latestReadyRevisionName=($id.Split('/')[-1] + '--' + $r.properties.template.revisionSuffix)
            $r.properties.latestRevisionName=$r.properties.latestReadyRevisionName
          }
          $db[$id]=$r
          $r
        }
        'containerapp job start *' {
          $state.started++
          $name = opt '-n'
          if ($mode -eq 'replaced') { $db['${group}/providers/Microsoft.App/jobs/'+$name].tags=@{} }
          @{name="$name-run";id="${group}/providers/Microsoft.App/jobs/$name/executions/$name-run"}
        }
        'containerapp job execution show *' {
          $name = opt '-n'
          @{name="$name-run";id="${group}/providers/Microsoft.App/jobs/$name/executions/$name-run";properties=@{status=($mode -in 'failed','stale-list' ? 'Failed' : 'Succeeded')}}
        }
        'containerapp job logs show *' {
          if ((opt '--execution') -ne ((opt '-n')+'-run')) { throw 'unbound logs' }
          if ($mode -eq 'no-marker') { return '{"Log":"NOT_TAGS_OK"}' }
          if ($mode -eq 'timestamp') { return '{"Log":"2026-12-29T10:11:12.0000000Z TAGS_OK"}' }
          return '{"Log":"TAGS_OK"}'
        }
        default { throw "unexpected command $a" }
      }
      ConvertTo-Json -InputObject $reply -Depth 20 -Compress
    }
    foreach ($mode in 'ok','timestamp','unconfirmed','wrong-pull','existing','occupied','broad','writer','lookalike','failed','no-marker','replaced','residue','stale-list') {
      $writes = [Collections.Generic.List[object]]::new()
      $deleted = [Collections.Generic.List[string]]::new()
      $db=@{}; $state=@{started=0}; $failure=''; $output=$null
      $pull = $mode -eq 'wrong-pull' ? '${pull}x' : '${pull}'
      try {
        $output = & '.\\scripts\\verify-install-aca.ps1' -Profile demo -WorkerImage '${worker}' -BootstrapImage '${bootstrap}' -PullIdentityId $pull -SingleWriterConfirmed:($mode -ne 'unconfirmed')
      } catch { $failure = "$_ $($_.ScriptStackTrace)" }
      @{mode=$mode;error=$failure;output=$output;writes=$writes;deleted=$deleted;started=$state.started;left=@($db.Keys)} | ConvertTo-Json -Depth 20 -Compress
    }
  `], { cwd: dir, encoding: 'utf8', timeout: 30000, env: { ...process.env, VERIFY_TIMEOUT_SECONDS: '1' } })
  assert.equal(result.status, 0, result.stderr)
  const [ok, timestamp, ...failures] = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  assert.equal(ok.error, '')
  assert.deepEqual(ok.output, { AcaTagsVerified: true, SingleWriterVerified: true })
  assert.deepEqual(timestamp.output, ok.output, timestamp.error)
  assert.deepEqual(ok.left, [])
  assert.equal(ok.started, 1)
  const app = ok.writes.find(w => w.id.includes('/containerApps/'))
  assert.match(app.id.slice(group.length), /^\/providers\/Microsoft\.App\/containerApps\/probe-[a-f0-9]{12}$/)
  const name = app.id.split('/').at(-1)
  assert.equal(app.body.tags['appmgr-disposable'], name)
  assert.equal(app.body.properties.environmentId, environment)
  assert.equal(app.body.properties.configuration.ingress.external, false)
  const revisions = ok.writes.filter(w => w.id === app.id && w.body.properties.template)
  assert.deepEqual(revisions.map(w => w.body.properties.template.containers[0].image), [bootstrap, bootstrap])
  const [prod, stage] = revisions.map(w => `${name}--${w.body.properties.template.revisionSuffix}`)
  assert.notEqual(prod, stage)
  assert.deepEqual(ok.writes.filter(w => w.id === app.id).at(-1).body.properties.configuration.ingress.traffic,
    [{ label: 'prod', weight: 100, revisionName: prod }, { label: 'stage', weight: 0, revisionName: stage }])
  const job = ok.writes.find(w => w.id.includes('/jobs/')).body.properties
  assert.equal(job.configuration.triggerType, 'Manual')
  assert.equal(job.configuration.replicaRetryLimit, 0)
  const container = job.template.containers[0]
  assert.equal(container.image, worker)
  assert.deepEqual([...container.command, ...container.args], ['node', 'preflight.mjs', app.id, '--apply-disposable', app.id])
  const roles = ok.writes.filter(w => w.id.includes('/roleAssignments/'))
  assert.equal(roles.length, 1)
  assert.ok(roles[0].id.startsWith(`${app.id}/providers/Microsoft.Authorization/roleAssignments/`))
  assert.equal(roles[0].body.properties.principalId, sub)
  assert.equal(roles[0].body.properties.roleDefinitionId, writer)
  assert.equal(failures.length, 12)
  for (const f of failures) {
    assert.ok(f.error && !f.output, f.mode)
    if (f.mode === 'replaced') assert.ok(!f.deleted.some(id => id.includes('/jobs/')))
    else if (['failed', 'no-marker', 'residue', 'stale-list'].includes(f.mode)) {
      assert.equal(f.started, 1)
      if (f.mode !== 'residue') assert.deepEqual(f.left, [])
    } else assert.deepEqual(f.writes, [], f.mode)
  }
})
