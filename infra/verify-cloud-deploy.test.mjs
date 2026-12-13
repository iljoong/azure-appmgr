import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const bash = process.env.BASH_EXE ?? (process.platform === 'win32'
  ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
  : 'bash')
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
    '--noprofile', '--norc', '-c', `${double}\nbash "$@"`, 'test', `infra/scripts/${script}.sh`, ...args,
  ], {
    cwd: root, encoding: 'utf8', timeout: 15_000, env: { ...process.env, ...env },
  })
  assert.ifError(result.error)
  return result
}

function artifact(t, value) {
  const dir = mkdtempSync(join(tmpdir(), 'verify-cloud-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'result.json')
  writeFileSync(file, JSON.stringify(value))
  return file.replaceAll('\\', '/')
}

const acrStub = `
az() {
  case "$1 $2 $3" in
    'acr show '*) printf '%s\\n' '{"name":"testacr","resourceGroup":"test-rg","loginServer":"testacr.azurecr.io"}' ;;
    'acr task show') printf '%s\\n' '{"status":"Enabled","identity":{"type":"UserAssigned"}}' ;;
    'acr repository list') printf '%s\\n' "$REPOSITORIES" ;;
    'acr task run')
      [[ " $* " == *' --set blob_url=https://ikgwreg.blob.core.windows.net/upload/test.tar.gz '* &&
         " $* " == *' --set image_name=verify-spa '* ]] || return 88
      printf 'aa1\\n' ;;
    'acr task show-run') printf '%s\\n' "$RUN_RESULT" ;;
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
  RUN_RESULT: JSON.stringify({
    runId: build.runId, status: 'Succeeded',
    outputImages: [
      { registry: build.loginServer, repository: app, tag: 'latest', digest: `sha256:${'b'.repeat(64)}` },
      { registry: build.loginServer, repository: app, tag: build.runId, digest },
    ],
  }),
}

test('build uses a SAS-free Blob URL and hands off only the run-specific digest', () => {
  const result = run('verify-acr-blob-build', ['--apply', app, 'test.tar.gz'], acrStub, acrEnv)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), {
    ...build, sourceUrl: 'https://ikgwreg.blob.core.windows.net/upload/test.tar.gz',
  })
})

test('build refuses a SAS URL or an existing image repository before running the Task', () => {
  const sas = run('verify-acr-blob-build', ['--apply', app, 'test.tar.gz?sig=example'], acrStub, acrEnv)
  assert.equal(sas.status, 1, sas.stderr)
  assert.match(sas.stderr, /Blob/)
  const existing = run('verify-acr-blob-build', ['--apply', app, 'test.tar.gz'], acrStub, {
    ...acrEnv, REPOSITORIES: JSON.stringify([app]),
  })
  assert.equal(existing.status, 1, existing.stderr)
  assert.match(existing.stderr, /기존.*저장소/)
  assert.equal(existing.stdout, '')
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

const acaStub = `
az() {
  case "$1 $2 $3" in
    'containerapp list '*) printf '%s\\n' "$APPS" ;;
    'containerapp env show') printf '%s\\n' '{"location":"koreacentral"}' ;;
    'deployment group what-if') printf '%s\\n' "$WHAT_IF" ;;
    'deployment group create')
      [[ " $* " == *" imageDigest=$EXPECTED_DIGEST "* ]] || return 88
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
  const file = artifact(t, build)
  const preview = run('verify-aca-deploy', [file], acaStub, acaEnv)
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stderr, /Create/)
  assert.doesNotMatch(preview.stderr, /CREATED/)
  assert.equal(preview.stdout, '')
  const applied = run('verify-aca-deploy', ['--apply', file], acaStub, acaEnv)
  assert.equal(applied.status, 0, applied.stderr)
  assert.deepEqual(JSON.parse(applied.stdout), deployment)
})

test('ACA refuses to apply a what-if result that includes an existing resource change', (t) => {
  const result = run('verify-aca-deploy', ['--apply', artifact(t, build)], acaStub, {
    ...acaEnv, WHAT_IF: JSON.stringify({
      status: 'Succeeded', changes: [{ resourceId: appResourceId, changeType: 'Modify' }],
    }),
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /what-if/)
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
