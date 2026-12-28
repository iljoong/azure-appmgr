import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const app = 'verify-spa'
const resourceGroup = 'test-rg'
const subscriptionId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const digest = `sha256:${'a'.repeat(64)}`
const fqdn = `${app}.internal.env.example.test`
const build = {
  app, subscriptionId, registryName: 'testacr', registryResourceGroup: resourceGroup,
  loginServer: 'testacr.azurecr.io', runId: 'aa1', digest,
}
const image = `${build.loginServer}/${app}@${digest}`
const appResourceId = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.App/containerApps/${app}`
const revision = `${app}--verify-aa1`
const deployment = { ...build, resourceGroup, appResourceId, revision, fqdn, image }
const azApp = {
  id: appResourceId, name: app,
  properties: {
    latestRevisionName: revision,
    latestReadyRevisionName: revision,
    configuration: { ingress: { external: false, fqdn, traffic: [{ latestRevision: true, weight: 100 }] } },
    template: { containers: [{ name: app, image }] },
  },
}

function run(script, args, double, env = {}) {
  const result = spawnSync('pwsh', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    function az { throw 'unexpected Azure CLI call' }
    function gwctl { throw 'unexpected gwctl call' }
    function Invoke-WebRequest { throw 'unexpected HTTP call' }
    ${double}
    $global:LASTEXITCODE = 0
    $argv = @(ConvertFrom-Json $env:VERIFY_ARGS)
    $switches = @{}
    $operands = @(for ($i = 0; $i -lt $argv.Count; $i++) {
      $arg = $argv[$i]
      if ($arg -in '-Apply','-ConditionalCreateVerified') { $switches[$arg.Substring(1)] = $true }
      elseif ($arg -eq '-Profile') { $switches.Profile = $argv[++$i] }
      else { $arg }
    })
    & './infra/scripts/${script}.ps1' @switches @operands`,
  ], {
    cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env, VERIFY_ARGS: JSON.stringify(args) },
  })
  assert.ifError(result.error)
  return result
}

function testDir(t) {
  const dir = mkdtempSync(join(root, 'verify-cloud-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function artifact(t, value) {
  const dir = testDir(t)
  const file = join(dir, 'result.json')
  writeFileSync(file, JSON.stringify(value))
  return file
}

function appRepo(t) {
  const repo = testDir(t)
  const dir = join(repo, 'nested app')
  mkdirSync(dir)
  writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n')
  writeFileSync(join(dir, 'app.config.json'), JSON.stringify({ app }))
  writeFileSync(join(dir, '.env.production'), 'NOT_FOR_UPLOAD=fixture\n')
  for (const args of [
    ['init', '-q', '--template='],
    ['add', '-f', '--', 'nested app'],
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'app'],
  ]) {
    const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  writeFileSync(join(dir, 'app.config.json'), JSON.stringify({ app: 'uncommitted' }))
  writeFileSync(join(dir, 'untracked.txt'), 'Not committed\n')
  return { dir, captured: join(repo, 'captured.tar.gz') }
}

const uploadStub = `
function az {
  foreach ($required in @('storage blob upload', "--subscription $env:AZURE_SUBSCRIPTION_ID", '--account-name ikgwreg',
      '--container-name upload', '--auth-mode login', '--overwrite false')) {
    if (!(" $args ".Contains(" $required "))) { throw "missing $required" }
  }
  Copy-Item -LiteralPath $args[1 + $args.IndexOf('--file')] -Destination $env:CAPTURED
}`
const uploadEnv = { AZURE_SUBSCRIPTION_ID: subscriptionId, STORAGE_ACCOUNT: 'ikgwreg' }

test('upload and build do not contact Azure without explicit apply', () => {
  for (const [script, args] of [
    ['verify-blob-upload', ['missing app', app]],
    ['verify-acr-blob-build', [app, 'test.tar.gz']],
  ]) {
    const result = run(script, args, '')
    assert.equal(result.status, 1)
    assert.match(result.stderr, /-Apply/)
    assert.equal(result.stdout, '')
  }
})

test('upload packs committed app contents at the archive root and prints only the Blob name', (t) => {
  const { dir, captured } = appRepo(t)
  const result = run('verify-blob-upload', ['-Apply', dir, app], uploadStub, { ...uploadEnv, CAPTURED: captured })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^verify-spa-[A-Za-z0-9._-]+\.tar\.gz\r?\n$/)
  assert.match(result.stderr, /업로드 완료/)
  const listing = spawnSync('tar', ['-tzf', captured], { encoding: 'utf8' })
  assert.equal(listing.status, 0, listing.stderr)
  assert.deepEqual(listing.stdout.trim().split(/\r?\n/).sort(), ['Dockerfile', 'app.config.json'])
  const config = spawnSync('tar', ['-xOzf', captured, 'app.config.json'], { encoding: 'utf8' })
  assert.equal(config.status, 0, config.stderr)
  assert.deepEqual(JSON.parse(config.stdout), { app })
})

test('upload refuses a source archive whose committed app ID differs from the requested ID', (t) => {
  const { dir, captured } = appRepo(t)
  const result = run('verify-blob-upload', ['-Apply', dir, 'uncommitted'], uploadStub, { ...uploadEnv, CAPTURED: captured })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /app\.config\.json.*일치/)
  assert.equal(result.stdout, '')
  assert.equal(existsSync(captured), false)
})

const acrStub = `
function az {
  switch -Wildcard ("$args") {
    'acr show *' { '{"resourceGroup":"test-rg","loginServer":"testacr.azurecr.io"}' }
    'acr task show *' { '{"status":"Enabled","identity":{"type":"UserAssigned"}}' }
    'rest --method post *' {
      $registryId = "/subscriptions/$env:AZURE_SUBSCRIPTION_ID/resourceGroups/test-rg/providers/Microsoft.ContainerRegistry/registries/testacr"
      if ($args[4] -cne "$registryId/scheduleRun?api-version=2025-03-01-preview" -or
          $args -notcontains 'properties.runId') { throw 'wrong schedule target/query' }
      $request = Get-Content -Raw -LiteralPath $args[$args.IndexOf('--body') + 1].Substring(1) | ConvertFrom-Json
      $values = $request.overrideTaskStepProperties.values
      if ($request.type -cne 'TaskRunRequest' -or $request.taskId -cne "$registryId/tasks/build-private-blob" -or
          $values.Count -ne 2 -or $values[0].name -cne 'blob_url' -or
          $values[0].value -cne 'https://ikgwreg.blob.core.windows.net/upload/test.tar.gz' -or
          $values[1].name -cne 'image_name' -or $values[1].value -cne 'verify-spa') { throw 'wrong schedule request' }
      ($env:SCHEDULE_RESPONSE | ConvertFrom-Json).properties.runId
    }
    'acr task show-run *' {
      if ($env:RUN_MARKER -and !(Get-Content -Raw $env:RUN_MARKER)) {
        Set-Content $env:RUN_MARKER polled
        '{"runId":"aa1","status":"Queued"}'
      } else { $env:RUN_RESULT }
    }
    'acr repository show *' {
      if ($args -notcontains 'verify-spa:aa1') { throw 'wrong image' }
      $env:PUBLISHED_DIGEST
    }
    default { throw "unexpected az $args" }
  }
}`
const acrEnv = {
  AZURE_SUBSCRIPTION_ID: subscriptionId, ACR_NAME: build.registryName, ACR_TASK_NAME: 'build-private-blob',
  STORAGE_ACCOUNT: 'ikgwreg', PUBLISHED_DIGEST: digest,
  SCHEDULE_RESPONSE: '{"name":"aa1","properties":{"runId":"aa1","status":"Queued"}}',
  RUN_RESULT: JSON.stringify({
    runId: build.runId, status: 'Succeeded',
    outputImages: [
      { registry: build.loginServer, repository: app, tag: 'latest', digest: `sha256:${'b'.repeat(64)}` },
      { registry: build.loginServer, repository: app, tag: build.runId, digest },
    ],
  }),
}

test('build reuses an existing repository and hands off only the new run-specific image', (t) => {
  const marker = artifact(t, {})
  writeFileSync(marker, '')
  const result = run('verify-acr-blob-build', ['-Apply', app, 'test.tar.gz'], acrStub, {
    ...acrEnv, RUN_MARKER: marker, VERIFY_POLL_INTERVAL_SECONDS: '1',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /ACR run aa1: Queued[\s\S]*ACR run aa1: Succeeded/)
  assert.deepEqual(JSON.parse(result.stdout), {
    ...build, sourceUrl: 'https://ikgwreg.blob.core.windows.net/upload/test.tar.gz',
  })
})

test('build refuses a SAS URL before running the Task', () => {
  const sas = run('verify-acr-blob-build', ['-Apply', app, 'test.tar.gz?sig=example'], acrStub, acrEnv)
  assert.equal(sas.status, 1, sas.stderr)
  assert.match(sas.stderr, /Blob/)
  assert.equal(sas.stdout, '')
})

test('build emits no handoff when the run fails or the published digest differs', () => {
  const failed = run('verify-acr-blob-build', ['-Apply', app, 'test.tar.gz'], acrStub, {
    ...acrEnv, RUN_RESULT: '{"runId":"aa1","status":"Failed"}',
  })
  assert.equal(failed.status, 1, failed.stderr)
  assert.match(failed.stderr, /aa1.*Failed/)
  assert.equal(failed.stdout, '')
  const mismatch = run('verify-acr-blob-build', ['-Apply', app, 'test.tar.gz'], acrStub, {
    ...acrEnv, PUBLISHED_DIGEST: `sha256:${'c'.repeat(64)}`,
  })
  assert.equal(mismatch.status, 1, mismatch.stderr)
  assert.match(mismatch.stderr, /digest/)
  assert.equal(mismatch.stdout, '')
})

test('build stops without a handoff if scheduling returns no run ID', () => {
  const result = run('verify-acr-blob-build', ['-Apply', app, 'test.tar.gz'], acrStub, {
    ...acrEnv, SCHEDULE_RESPONSE: '{"properties":{"status":"Queued"}}',
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /ACR 실행 ID를 확인할 수 없습니다/)
  assert.doesNotMatch(result.stderr, /상태 확인 시작/)
  assert.equal(result.stdout, '')
})

const acaStub = `
function az {
  switch -Wildcard ("$args") {
    'containerapp list *' { $env:APPS }
    'containerapp env show *' { '{"location":"koreacentral"}' }
    'deployment group what-if *' {
      if ($args -notcontains "imageDigest=$env:EXPECTED_DIGEST" -or $args -notcontains 'revisionSuffix=verify-aa1' -or
          $args -notcontains 'FullResourcePayloads') { throw 'wrong preview' }
      $env:WHAT_IF
    }
    'account get-access-token *' { 'test-token' }
    'containerapp revision list *' { $env:REVISIONS }
    'containerapp show *' { $env:AZ_APP }
    default { throw "unexpected az $args" }
  }
}
function Invoke-WebRequest($Uri,$Method,$Headers,$Authentication,$Token,$Body,$ContentType,$MaximumRetryCount,$MaximumRedirection,[switch]$SkipHttpErrorCheck,$TimeoutSec) {
  if ($Uri -cne "https://management.azure.com$env:APP_ID\`?api-version=2025-01-01" -or $Method -ine 'PUT' -or
      $Headers['If-None-Match'] -cne '*' -or $MaximumRetryCount -ne 0 -or $MaximumRedirection -ne 0 -or
      $Authentication -ne 'Bearer' -or $Token -isnot [securestring]) { throw 'unsafe HTTP request' }
  $sent = $Body | ConvertFrom-Json
  if ($sent.properties.template.containers[0].image -cne $env:IMAGE -or $sent.id) { throw 'wrong PUT body' }
  [Console]::Error.WriteLine('PUT_ATTEMPT')
  if ($env:PUT_STATUS -eq 'disconnect') { throw 'connection lost' }
  @{ StatusCode = [int]$env:PUT_STATUS; Content = $env:PUT_RESULT }
}`
const environmentId = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.App/managedEnvironments/test-env`
const pullId = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/test-pull`
const planned = {
  location: 'koreacentral', identity: { type: 'UserAssigned', userAssignedIdentities: { [pullId]: {} } },
  properties: {
    environmentId, configuration: { ingress: { external: false, traffic: [{ latestRevision: true, weight: 100 }] },
      registries: [{ server: build.loginServer, identity: pullId }] },
    template: { revisionSuffix: 'verify-aa1', containers: [{ name: app, image }] },
  },
}
const acaEnv = {
  ACA_RESOURCE_GROUP: resourceGroup, ACA_ENVIRONMENT: 'test-env',
  APP_PULL_IDENTITY_ID: pullId, APP_ID: appResourceId, IMAGE: image, PUT_STATUS: '201', PUT_RESULT: JSON.stringify({ id: appResourceId }),
  APPS: '[]', EXPECTED_DIGEST: digest, AZ_APP: JSON.stringify(azApp),
  WHAT_IF: JSON.stringify({ status: 'Succeeded', changes: [{ changeType: 'Create', resourceId: appResourceId, after: planned }] }),
  REVISIONS: JSON.stringify([{
    name: revision,
    properties: { active: true, healthState: 'Healthy', runningState: 'Running', provisioningState: 'Provisioned' },
  }]),
}

test('ACA refuses to overwrite an existing app before previewing or deploying', (t) => {
  const result = run('verify-aca-deploy', ['-Apply', artifact(t, build)], acaStub, {
    ...acaEnv, APPS: JSON.stringify([{ name: app }]),
  })

  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /기존.*Container App/)
  assert.doesNotMatch(result.stderr, /ACA what-if|PUT_ATTEMPT/)
})

test('historical Bash apply refuses before invoking Azure and points to PowerShell', () => {
  const bash = process.env.BASH_EXE ?? (process.platform === 'win32'
    ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash')
  const result = spawnSync(bash, ['--noprofile', '--norc', '-c', `
    az() { echo UNEXPECTED_AZ >&2; return 99; }
    export -f az
    bash infra/scripts/verify-aca-deploy.sh --apply does-not-exist.json
  `], { cwd: root, encoding: 'utf8', env: { ...process.env, BASH_ENV: '' } })
  assert.ifError(result.error)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /verify-aca-deploy\.ps1/)
  assert.doesNotMatch(result.stderr, /UNEXPECTED_AZ/)
  assert.equal(result.stdout, '')
})

test('ACA previews by default and only hands off an applied, ready digest deployment', (t) => {
  const file = artifact(t, { ...build, runId: 'AA-1' })
  const preview = run('verify-aca-deploy', [file], acaStub, acaEnv)
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stderr, /Create/)
  assert.doesNotMatch(preview.stderr, /PUT_ATTEMPT/)
  assert.equal(preview.stdout, '')
  const unverified = run('verify-aca-deploy', ['-Apply', file], acaStub, acaEnv)
  assert.equal(unverified.status, 1)
  assert.match(unverified.stderr, /ConditionalCreateVerified/)
  assert.doesNotMatch(unverified.stderr, /PUT_ATTEMPT/)
  const applied = run('verify-aca-deploy', ['-Apply', '-ConditionalCreateVerified', file], acaStub, acaEnv)
  assert.equal(applied.status, 0, applied.stderr)
  assert.match(applied.stderr, /verify-spa--verify-aa1:.*Healthy.*Provisioned.*Running/)
  assert.deepEqual(JSON.parse(applied.stdout), { ...deployment, runId: 'AA-1' })
})

test('ACA refuses to apply a what-if result that includes an existing resource change', (t) => {
  const result = run('verify-aca-deploy', ['-Apply', '-ConditionalCreateVerified', artifact(t, build)], acaStub, {
    ...acaEnv, WHAT_IF: JSON.stringify({
      status: 'Succeeded', changes: [{ resourceId: appResourceId, changeType: 'Modify' }],
    }),
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /what-if에서 지정한 테스트 앱 생성 외/)
  assert.doesNotMatch(result.stderr, /PUT_ATTEMPT/)
  assert.equal(result.stdout, '')
})

test('ACA does not hand off an app routing traffic to a different revision', (t) => {
  const changed = structuredClone(azApp)
  changed.properties.configuration.ingress.traffic = [{ revisionName: `${app}--other`, weight: 100 }]
  const result = run('verify-aca-deploy', ['-Apply', '-ConditionalCreateVerified', artifact(t, build)], acaStub, {
    ...acaEnv, AZ_APP: JSON.stringify(changed),
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /트래픽/)
  assert.equal(result.stdout, '')
})

test('ACA refuses malformed what-if status and non-numeric traffic weight', (t) => {
  const file = artifact(t, build)
  const malformed = run('verify-aca-deploy', ['-Apply', '-ConditionalCreateVerified', file], acaStub, {
    ...acaEnv, WHAT_IF: JSON.stringify({ ...JSON.parse(acaEnv.WHAT_IF), status: [] }),
  })
  assert.equal(malformed.status, 1, malformed.stderr)
  assert.doesNotMatch(malformed.stderr, /PUT_ATTEMPT/)
  const observed = structuredClone(azApp)
  observed.properties.configuration.ingress.traffic[0].weight = true
  const unhealthy = run('verify-aca-deploy', ['-Apply', '-ConditionalCreateVerified', file], acaStub, { ...acaEnv, AZ_APP: JSON.stringify(observed) })
  assert.equal(unhealthy.status, 1, unhealthy.stderr)
  assert.equal(unhealthy.stdout, '')
})

test('ACA never retries, falls back or hands off after a race or ambiguous PUT', (t) => {
  for (const [status, body] of [['412', ''], ['disconnect', ''], ['200', '{}'], ['201', '']]) {
    const file = artifact(t, build)
    const result = run('verify-aca-deploy', ['-Apply', '-ConditionalCreateVerified', file], acaStub, {
      ...acaEnv, PUT_STATUS: status, PUT_RESULT: body,
    })
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr.match(/PUT_ATTEMPT/g)?.length, 1, result.stderr)
    assert.match(result.stderr, /재실행 금지/)
    assert.doesNotMatch(result.stderr, /unexpected az|health=/)
    if (status === 'disconnect') {
      const rerun = run('verify-aca-deploy', ['-Apply', '-ConditionalCreateVerified', file], acaStub, acaEnv)
      assert.equal(rerun.status, 1)
      assert.match(rerun.stderr, /재실행 금지/)
      assert.doesNotMatch(rerun.stderr, /PUT_ATTEMPT/)
    }
  }
})

test('ACA does not send an unresolved or mismatched what-if resource body', (t) => {
  const file = artifact(t, build)
  const after = structuredClone(planned)
  after.properties.template.containers[0].image = '[reference(...)]'
  const result = run('verify-aca-deploy', ['-Apply', '-ConditionalCreateVerified', file], acaStub, {
    ...acaEnv, WHAT_IF: JSON.stringify({ status: 'Succeeded', changes: [{ changeType: 'Create', resourceId: appResourceId, after }] }),
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /본문/)
  assert.doesNotMatch(result.stderr, /PUT_ATTEMPT|health=/)
  assert.equal(result.stdout, '')
})

const gatewayStub = `
function az {
  if ("$args" -notlike 'containerapp show *') { throw 'unexpected az command' }
  $env:AZ_APP
}
function gwctl {
  if ($args[-2] -cne '--profile' -or $args[-1] -cne 'team-dev') { throw 'wrong profile' }
  $args = $args[0..($args.Count - 3)]
  switch -Wildcard ("$args") {
    'apps config verify-spa' { '{"app":"verify-spa","gatewayUrl":"https://gateway.example.test"}' }
    'apps show verify-spa' {
      if ($env:GW_SAVED -and (Get-Content -Raw $env:GW_SAVED)) { Get-Content -Raw $env:GW_SAVED }
      else { $env:GW_APP }
    }
    'apps set verify-spa --static-upstream https://verify-spa.internal.env.example.test --dry-run' { $env:GW_PREVIEW }
    'apps set verify-spa --static-upstream https://verify-spa.internal.env.example.test --if-match *' {
      if ($args.Count -ne 7 -or $args[6] -cne $env:GW_ETAG) {
        [Console]::Error.WriteLine('412: stale ETag')
        $global:LASTEXITCODE = 1
        return
      }
      Set-Content $env:GW_SAVED '{"app":"verify-spa","stage":"dev","staticUpstream":"https://verify-spa.internal.env.example.test/"}'
    }
    default { throw "unexpected gwctl $args" }
  }
}`
const gatewayEnv = {
  GATEWAY_ORIGIN: 'https://gateway.example.test', AZ_APP: JSON.stringify(azApp),
  GW_ETAG: '"v1"',
  GW_APP: JSON.stringify({ app, stage: 'dev', staticUpstream: null }),
  GW_PREVIEW: JSON.stringify({
    app, gatewayOrigin: 'https://gateway.example.test', method: 'PATCH', etag: '"v1"',
    before: { staticUpstream: null }, body: { staticUpstream: `https://${fqdn}/` },
  }),
}

test('Gateway does not write when the verified address is already linked', (t) => {
  const result = run('verify-gateway-link', ['-Profile', 'team-dev', '-Apply', artifact(t, deployment)], gatewayStub, {
    ...gatewayEnv, GW_APP: JSON.stringify({ app, stage: 'dev', staticUpstream: `https://${fqdn}/` }), GW_PREVIEW: '',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), `https://gateway.example.test/app/${app}/`)
})

test('Gateway validation previews a change but refuses to replace a different upstream', (t) => {
  const file = artifact(t, deployment)
  const preview = run('verify-gateway-link', ['-Profile', 'team-dev', file], gatewayStub, gatewayEnv)
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stderr, /staticUpstream.*미리 보기/)
  assert.equal(JSON.parse(preview.stdout).method, 'PATCH')
  const conflict = run('verify-gateway-link', ['-Profile', 'team-dev', '-Apply', file], gatewayStub, {
    ...gatewayEnv, GW_APP: JSON.stringify({ app, stage: 'dev', staticUpstream: 'https://other.internal.env.example.test/' }),
  })
  assert.equal(conflict.status, 1, conflict.stderr)
  assert.match(conflict.stderr, /기존.*staticUpstream/)
})

test('Gateway refuses a changed upstream in the preview and verifies an approved link', (t) => {
  const file = artifact(t, deployment)
  const save = artifact(t, {})
  writeFileSync(save, '')
  const conflict = run('verify-gateway-link', ['-Profile', 'team-dev', '-Apply', file], gatewayStub, {
    ...gatewayEnv, GW_SAVED: save, GW_PREVIEW: JSON.stringify({
      ...JSON.parse(gatewayEnv.GW_PREVIEW), before: { staticUpstream: 'https://other.example.test/' },
    }),
  })
  assert.equal(conflict.status, 1, conflict.stderr)
  assert.match(conflict.stderr, /미리 보기/)
  assert.equal(conflict.stdout, '')
  const raced = run('verify-gateway-link', ['-Profile', 'team-dev', '-Apply', file], gatewayStub, {
    ...gatewayEnv, GW_SAVED: save, GW_ETAG: '"v2"',
  })
  assert.equal(raced.status, 1, raced.stderr)
  assert.match(raced.stderr, /412/)
  assert.equal(raced.stdout, '')
  const result = run('verify-gateway-link', ['-Profile', 'team-dev', '-Apply', file], gatewayStub, { ...gatewayEnv, GW_SAVED: save })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), `https://gateway.example.test/app/${app}/`)
})
