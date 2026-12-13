import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const bash = process.env.BASH_EXE ?? (process.platform === 'win32'
  ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
  : process.platform === 'darwin' ? '/bin/bash' : 'bash')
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
  const result = spawnSync(bash, [
    '--noprofile', '--norc', '-c', `${double}\nexec "$BASH" --noprofile --norc "$@"`, 'test', `infra/scripts/${script}.sh`, ...args,
  ], {
    cwd: root, encoding: 'utf8', timeout: 15_000, env: { ...process.env, ...env },
  })
  assert.ifError(result.error)
  return result
}

function testDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'verify-cloud-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function artifact(t, value) {
  const dir = testDir(t)
  const file = join(dir, 'result.json')
  writeFileSync(file, JSON.stringify(value))
  return file.replaceAll('\\', '/')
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
  return { dir: dir.replaceAll('\\', '/'), captured: join(repo, 'captured.tar.gz').replaceAll('\\', '/') }
}

const uploadStub = `
az() {
  [[ "$1 $2 $3" == 'storage blob upload' &&
     " $* " == *" --subscription $AZURE_SUBSCRIPTION_ID "* &&
     " $* " == *' --account-name ikgwreg '* &&
     " $* " == *' --container-name upload '* &&
     " $* " == *' --auth-mode login '* &&
     " $* " == *' --overwrite false '* ]] || return 99
  while [[ $# -gt 1 && $1 != --file ]]; do shift; done
  [[ $1 == --file ]] && cp -- "$2" "$CAPTURED"
}
export -f az`
const uploadEnv = { AZURE_SUBSCRIPTION_ID: subscriptionId, STORAGE_ACCOUNT: 'ikgwreg' }

test('upload packs committed app contents at the archive root and prints only the Blob name', (t) => {
  const { dir, captured } = appRepo(t)
  const result = run('verify-blob-upload', ['--apply', dir, app], uploadStub, { ...uploadEnv, CAPTURED: captured })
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
  const result = run('verify-blob-upload', ['--apply', dir, 'uncommitted'], uploadStub, { ...uploadEnv, CAPTURED: captured })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /app\.config\.json.*일치/)
  assert.equal(result.stdout, '')
  assert.equal(existsSync(captured), false)
})

const acrStub = `
az() {
  case "$1 $2 $3" in
    'acr show '*) printf '%s\\n' '{"name":"testacr","resourceGroup":"test-rg","loginServer":"testacr.azurecr.io"}' ;;
    'acr task show') printf '%s\\n' '{"status":"Enabled","identity":{"type":"UserAssigned"}}' ;;
    'acr repository list') printf '%s\\n' "$REPOSITORIES" ;;
    'acr task run')
      [[ " $* " == *' --no-wait '* ]] || return 88
      return 0 ;;
    'rest --method post')
      registry_id="/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/test-rg/providers/Microsoft.ContainerRegistry/registries/testacr"
      [[ "$4" == --url && "$5" == "$registry_id/scheduleRun?api-version=2025-03-01-preview" &&
         "$6" == --subscription && "$7" == "$AZURE_SUBSCRIPTION_ID" &&
         "$8" == --body && "\${10}" == --query && "\${11}" == properties.runId ]] || return 88
      jq -e --arg task_id "$registry_id/tasks/build-private-blob" '
        . == {type: "TaskRunRequest", taskId: $task_id, overrideTaskStepProperties: {values: [
          {name: "blob_url", value: "https://ikgwreg.blob.core.windows.net/upload/test.tar.gz", isSecret: false},
          {name: "image_name", value: "verify-spa", isSecret: false}
        ]}}
      ' <<< "$9" >/dev/null || return 88
      jq -r '.properties.runId // empty' <<< "$SCHEDULE_RESPONSE" ;;
    'acr task show-run')
      if [[ -n \${RUN_MARKER:-} && ! -s $RUN_MARKER ]]; then
        printf 'polled\\n' > "$RUN_MARKER"
        printf '%s\\n' '{"runId":"aa1","status":"Queued"}'
      else
        printf '%s\\n' "$RUN_RESULT"
      fi ;;
    'acr repository show')
      [[ " $* " == *' --image verify-spa:aa1 '* ]] || return 88
      printf '%s\\n' "$PUBLISHED_DIGEST" ;;
    *) return 99 ;;
  esac
}
export -f az`
const acrEnv = {
  AZURE_SUBSCRIPTION_ID: subscriptionId, ACR_NAME: build.registryName, ACR_TASK_NAME: 'build-private-blob',
  STORAGE_ACCOUNT: 'ikgwreg', REPOSITORIES: '[]', PUBLISHED_DIGEST: digest,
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
  const result = run('verify-acr-blob-build', ['--apply', app, 'test.tar.gz'], acrStub, {
    ...acrEnv, REPOSITORIES: JSON.stringify([app]), RUN_MARKER: marker, VERIFY_POLL_INTERVAL_SECONDS: '1',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /ACR run aa1: Queued[\s\S]*ACR run aa1: Succeeded/)
  assert.deepEqual(JSON.parse(result.stdout), {
    ...build, sourceUrl: 'https://ikgwreg.blob.core.windows.net/upload/test.tar.gz',
  })
})

test('build refuses a SAS URL before running the Task', () => {
  const sas = run('verify-acr-blob-build', ['--apply', app, 'test.tar.gz?sig=example'], acrStub, acrEnv)
  assert.equal(sas.status, 1, sas.stderr)
  assert.match(sas.stderr, /Blob/)
  assert.equal(sas.stdout, '')
})

test('build emits no handoff when the run fails or the published digest differs', () => {
  const failed = run('verify-acr-blob-build', ['--apply', app, 'test.tar.gz'], acrStub, {
    ...acrEnv, RUN_RESULT: '{"runId":"aa1","status":"Failed"}',
  })
  assert.equal(failed.status, 1, failed.stderr)
  assert.match(failed.stderr, /aa1.*Failed/)
  assert.equal(failed.stdout, '')
  const mismatch = run('verify-acr-blob-build', ['--apply', app, 'test.tar.gz'], acrStub, {
    ...acrEnv, PUBLISHED_DIGEST: `sha256:${'c'.repeat(64)}`,
  })
  assert.equal(mismatch.status, 1, mismatch.stderr)
  assert.match(mismatch.stderr, /digest/)
  assert.equal(mismatch.stdout, '')
})

test('build stops without a handoff if scheduling returns no run ID', () => {
  const result = run('verify-acr-blob-build', ['--apply', app, 'test.tar.gz'], acrStub, {
    ...acrEnv, SCHEDULE_RESPONSE: '{"properties":{"status":"Queued"}}',
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /ACR 실행 ID를 확인할 수 없습니다/)
  assert.doesNotMatch(result.stderr, /상태 확인 시작/)
  assert.equal(result.stdout, '')
})

const acaStub = `
az() {
  case "$1 $2 $3" in
    'containerapp list '*) printf '%s\\n' "$APPS" ;;
    'containerapp env show') printf '%s\\n' '{"location":"koreacentral"}' ;;
    'deployment group what-if') printf '%s\\n' "$WHAT_IF" ;;
    'deployment group create')
      [[ " $* " == *" imageDigest=$EXPECTED_DIGEST "* && " $* " == *' revisionSuffix=verify-aa1 '* ]] || return 88
      printf 'CREATED\\n' ;;
    'containerapp revision list') printf '%s\\n' "$REVISIONS" ;;
    'containerapp show '*) printf '%s\\n' "$AZ_APP" ;;
    *) return 99 ;;
  esac
}
export -f az`
const acaEnv = {
  ACA_RESOURCE_GROUP: resourceGroup, ACA_ENVIRONMENT: 'test-env',
  APP_PULL_IDENTITY_ID: `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/test-pull`,
  APPS: '[]', EXPECTED_DIGEST: digest, AZ_APP: JSON.stringify(azApp),
  WHAT_IF: JSON.stringify({ status: 'Succeeded', changes: [{ changeType: 'Create', resourceId: appResourceId }] }),
  REVISIONS: JSON.stringify([{
    name: revision,
    properties: { active: true, healthState: 'Healthy', runningState: 'Running', provisioningState: 'Provisioned' },
  }]),
}

test('ACA refuses to overwrite an existing app before previewing or deploying', (t) => {
  const result = run('verify-aca-deploy', ['--apply', artifact(t, build)], acaStub, {
    ...acaEnv, APPS: JSON.stringify([{ name: app }]),
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /기존.*Container App/)
  assert.doesNotMatch(result.stderr, /Create|CREATED/)
})

test('ACA previews by default and only hands off an applied, ready digest deployment', (t) => {
  const file = artifact(t, { ...build, runId: 'AA-1' })
  const preview = run('verify-aca-deploy', [file], acaStub, acaEnv)
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stderr, /Create/)
  assert.doesNotMatch(preview.stderr, /CREATED/)
  assert.equal(preview.stdout, '')
  const applied = run('verify-aca-deploy', ['--apply', file], acaStub, acaEnv)
  assert.equal(applied.status, 0, applied.stderr)
  assert.match(applied.stderr, /verify-spa--verify-aa1:.*Healthy.*Provisioned.*Running/)
  assert.deepEqual(JSON.parse(applied.stdout), { ...deployment, runId: 'AA-1' })
})

test('ACA refuses to apply a what-if result that includes an existing resource change', (t) => {
  const result = run('verify-aca-deploy', ['--apply', artifact(t, build)], acaStub, {
    ...acaEnv, WHAT_IF: JSON.stringify({
      status: 'Succeeded', changes: [{ resourceId: appResourceId, changeType: 'Modify' }],
    }),
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /what-if에서 지정한 테스트 앱 생성 외/)
  assert.doesNotMatch(result.stderr, /CREATED/)
  assert.equal(result.stdout, '')
})

test('ACA does not hand off an app routing traffic to a different revision', (t) => {
  const changed = structuredClone(azApp)
  changed.properties.configuration.ingress.traffic = [{ revisionName: `${app}--other`, weight: 100 }]
  const result = run('verify-aca-deploy', ['--apply', artifact(t, build)], acaStub, {
    ...acaEnv, AZ_APP: JSON.stringify(changed),
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /트래픽/)
  assert.equal(result.stdout, '')
})

const gatewayStub = `
az() {
  [[ "$1 $2" == 'containerapp show' ]] || return 99
  printf '%s\\n' "$AZ_APP"
}
gwctl() {
  case "$1 $2" in
    'apps config') printf '%s\\n' '{"app":"verify-spa","gatewayUrl":"https://gateway.example.test"}' ;;
    'apps show')
      if [[ -s \${GW_SAVED:-} ]]; then cat "$GW_SAVED"; else printf '%s\\n' "$GW_APP"; fi ;;
    'apps set')
      [[ "$5" == 'https://verify-spa.internal.env.example.test' ]] || return 88
      case "\${6:-}" in
        --dry-run) printf '%s\\n' "$GW_PREVIEW" ;;
        --if-match)
          [[ "$7" == "$GW_ETAG" ]] || { printf '412: stale ETag\\n' >&2; return 1; }
          [[ -n \${GW_SAVED:-} ]] || return 88
          printf '%s\\n' '{"app":"verify-spa","stage":"dev","staticUpstream":"https://verify-spa.internal.env.example.test/"}' > "$GW_SAVED" ;;
        *) return 88 ;;
      esac ;;
    *) return 99 ;;
  esac
}
export -f az gwctl`
const gatewayEnv = {
  GATEWAY_ORIGIN: 'https://gateway.example.test', AZ_APP: JSON.stringify(azApp),
  GW_ETAG: '"v1"',
  GW_APP: JSON.stringify({ app, stage: 'dev', staticUpstream: null }),
  GW_PREVIEW: JSON.stringify({
    app, gatewayOrigin: 'https://gateway.example.test', method: 'PATCH', etag: '"v1"',
    before: { staticUpstream: null }, body: { staticUpstream: `https://${fqdn}/` },
  }),
}

test('Gateway validation previews a change but refuses to replace a different upstream', (t) => {
  const file = artifact(t, deployment)
  const preview = run('verify-gateway-link', [file], gatewayStub, gatewayEnv)
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stderr, /staticUpstream.*미리 보기/)
  assert.equal(JSON.parse(preview.stdout).method, 'PATCH')
  const conflict = run('verify-gateway-link', ['--apply', file], gatewayStub, {
    ...gatewayEnv, GW_APP: JSON.stringify({ app, stage: 'dev', staticUpstream: 'https://other.internal.env.example.test/' }),
  })
  assert.equal(conflict.status, 1, conflict.stderr)
  assert.match(conflict.stderr, /기존.*staticUpstream/)
})

test('Gateway refuses a changed upstream in the preview and verifies an approved link', (t) => {
  const file = artifact(t, deployment)
  const save = artifact(t, {})
  writeFileSync(save, '')
  const conflict = run('verify-gateway-link', ['--apply', file], gatewayStub, {
    ...gatewayEnv, GW_SAVED: save, GW_PREVIEW: JSON.stringify({
      ...JSON.parse(gatewayEnv.GW_PREVIEW), before: { staticUpstream: 'https://other.example.test/' },
    }),
  })
  assert.equal(conflict.status, 1, conflict.stderr)
  assert.match(conflict.stderr, /미리 보기/)
  assert.equal(conflict.stdout, '')
  const raced = run('verify-gateway-link', ['--apply', file], gatewayStub, {
    ...gatewayEnv, GW_SAVED: save, GW_ETAG: '"v2"',
  })
  assert.equal(raced.status, 1, raced.stderr)
  assert.match(raced.stderr, /412/)
  assert.equal(raced.stdout, '')
  const result = run('verify-gateway-link', ['--apply', file], gatewayStub, { ...gatewayEnv, GW_SAVED: save })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), `https://gateway.example.test/app/${app}/`)
})
