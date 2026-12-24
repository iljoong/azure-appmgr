import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createClient } from './client.mjs'
import { runDeployment } from './deployment.mjs'
import { prepareConfig } from './sync.mjs'
import tar from 'tar-stream'

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const authUrl = new URL('./auth.mjs', import.meta.url).href
const app = 'todo-x'
const id = `${app}.aaaaaaaa-aaaa-4444-aaaa-aaaaaaaaaaaa`
const origin = 'https://gw.example'
const remote = { app, gatewayUrl: origin, displayName: '웹', description: '', apis: ['todo'] }
const oid = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
const profile = {
  gatewayOrigin: origin, allowApply: true, tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  apiClientId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', cliClientId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
}

test('lock guidance only suggests a validated deployment for the requested app', async () => {
  for (const [kind, deploymentId, pattern] of [
    ['routing', 'private', /라우팅.*운영자/], ['needsOperator', id, /운영자 확인/],
    ['deploy', id, new RegExp(`gwctl deployments status ${id}`)], ['deploy', `other.${oid}`, /활성 배포/],
  ]) {
    const client = createClient(profile, async () => ({ oid }), async () =>
      Response.json({ code: 'DEPLOYMENT_ACTIVE', activity: { kind, deploymentId, startedAt: 'private' } }, { status: 409 }))
    await assert.rejects(client.startDeployment(app, undefined, 'gateway'), error =>
      pattern.test(error.message) && !/private|other/.test(error.message))
  }
})

test('deployment admission gives fixed operator guidance without echoing server details', async () => {
  for (const [status, code, text] of [
    [503, 'ACA_PRECONDITIONS_UNVERIFIED', /ACA.*검증/],
    [409, 'APP_NOT_AUTHORIZED', /허용 목록/],
    [409, 'APP_MIGRATION_REQUIRED', /이관/],
    [409, 'DEPLOYMENT_ACTIVE', /활성 배포/],
  ]) {
    const client = createClient(profile, async () => ({ oid }), async () => Response.json({ code, detail: 'private' }, { status }))
    await assert.rejects(client.startDeployment(app, undefined, 'gateway'), error =>
      error.status === status && text.test(error.message) && !error.message.includes('private'))
  }
})

async function fixture(t) {
  const home = await mkdtemp(join(fileURLToPath(new URL('.', import.meta.url)), '.deploy-test-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }))
  const cwd = join(home, 'nested project')
  await mkdir(cwd)
  await mkdir(join(home, '.gwctl'))
  const saveProfile = settings => writeFile(join(home, '.gwctl', 'config.json'), JSON.stringify(settings))
  await saveProfile(profile)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', ...args], { cwd: home })
  git('init', '--quiet')
  const config = { app, gatewayUrl: origin }
  const saveConfig = settings => writeFile(join(cwd, 'app.config.json'), JSON.stringify(settings))
  await saveConfig(config)
  for (const [file, text] of [['index.html', '<!doctype html>'], ['.env.local', 'excluded private value'],
    ['secret.pem', 'excluded private key'], ['.npmrc', 'excluded private token']]) await writeFile(join(cwd, file), text)
  await writeFile(join(home, 'sibling'), 'excluded sibling')
  git('add', '--force', 'nested project', 'sibling')
  git('commit', '--quiet', '-m', 'fixture')
  const commit = git('rev-parse', 'HEAD').toString().trim()
  await writeFile(join(home, 'sibling'), 'outside app is dirty')
  const run = (args, { terminal = 'succeeded', uploadStatus = 201, swap = false, http = false, interrupt = false,
    remoteConfig = remote, configStatus = 200, etag = '"v2"', answer } = {}) => {
    const hook = `
      import { registerHooks } from 'node:module'
      import { gunzipSync } from 'node:zlib'
      ${answer === undefined ? '' : 'process.stdin.isTTY = process.stderr.isTTY = true'}
      let tokens = 0
      globalThis.login = () => ({ oid: (++tokens > 1 && ${swap}) ? ${JSON.stringify(profile.tenantId)} : ${JSON.stringify(oid)}, token: 'test-bearer' })
      registerHooks({load(url,c,next) {
        return url === ${JSON.stringify(authUrl)} ? {format:'module',shortCircuit:true,source:'export const openAuth = () => ({getToken: globalThis.login})'} : next(url,c)
      }})
      const id = ${JSON.stringify(id)}, requests = []
      globalThis.fetch = async (target, init) => {
        const url = new URL(target), path = url.pathname
        requests.push({method:init.method, path, search: url.hostname === 'gw.example' ? url.search : '', auth: new Headers(init.headers).get('authorization'), redirect:init.redirect})
        if (url.hostname !== 'gw.example') {
          if (new Headers(init.headers).get('x-ms-blob-type') !== 'BlockBlob') throw Error('missing blob type')
          requests.at(-1).tar = gunzipSync(init.body).toString('base64')
          return new Response(null, {status:${uploadStatus}})
        }
        if (path.endsWith('/apps/todo-x')) return Response.json({app:'todo-x',stage:'dev'})
        if (path.endsWith('/app.config.json')) return Response.json(${JSON.stringify(remoteConfig)}, {status:${configStatus},headers:${JSON.stringify(etag ? { etag } : {})}})
        if (path.endsWith('/apps/todo-x/deployments')) {
          requests.at(-1).match = new Headers(init.headers).get('if-match')
          requests.at(-1).body = JSON.parse(init.body)
          const expiresAt = new Date(Date.now()+599000).toISOString()
          if (requests.at(-1).body.uploadMode === 'gateway') return Response.json({deploymentId:id,expiresAt,uploadMode:'gateway'}, {status:201})
          return Response.json({deploymentId:id,expiresAt,uploadUrl:(${http}?'http':'https')+'://acct.blob.core.windows.net/upload/'+id+'.tar.gz?sp=c&spr=https&sr=b&skoid=${oid}&sktid=${profile.tenantId}&sig=secret-SAS&se='+encodeURIComponent(expiresAt)}, {status:201})
        }
        if (path.endsWith('/source')) {
          requests.at(-1).tar = gunzipSync(init.body).toString('base64')
          return Response.json({}, {status:${uploadStatus}})
        }
        if (path.endsWith('/complete')) return Response.json({deploymentId:id,status:'queued'}, {status:202})
        if (path.endsWith('/logs')) return Response.json({events:[{status:'queued',at:'2026-01-01T00:00:00.000Z',internalUrl:'secret-SAS'}],nextCursor:'4'})
        if (path.endsWith('/'+id)) {
          if (${interrupt}) setTimeout(() => process.kill(process.pid,'SIGINT'), 100)
          return Response.json({deploymentId:id,status:${JSON.stringify(terminal)},previewUrl:'/app/${app}-stage/',uploadUrl:'secret-SAS'})
        }
        throw Error('unexpected path')
      }
      process.on('exit',()=>console.error('\\nTRACE '+JSON.stringify(requests)))
    `
    const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, cli, ...args],
      { cwd, env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', input: answer === undefined ? undefined : `${answer}\n` })
    const trace = result.stderr.split('\n').find(line => line.startsWith('TRACE '))
    return { ...result, requests: trace ? JSON.parse(trace.slice(6)) : [] }
  }
  return { cwd, saveConfig, saveProfile, git, config, run, commit }
}

const deploy = ['apps', 'deploy', app, '--json', '--no-confirm']
const sync = ['apps', 'sync', app, '--no-confirm']

test('CLI prompts once for the exact app ID and keeps synchronized settings after upload failure', async t => {
  const f = await fixture(t)
  const read = async () => JSON.parse(await readFile(join(f.cwd, 'app.config.json')))
  for (const action of ['sync', 'deploy']) {
    const cancelled = f.run(['apps', action, app], { answer: 'wrong' })
    assert.match(cancelled.stderr, /취소/)
    assert.ok(cancelled.requests.every(r => r.method === 'GET'))
    assert.deepEqual(await read(), f.config)
  }
  const failed = f.run(['apps', 'deploy', app], { answer: app, uploadStatus: 412 })
  assert.equal(failed.status, 1)
  assert.equal(failed.stderr.match(/승인하려면/g)?.length, 1)
  assert.match(failed.stderr, /app.config.json.*유지/)
  assert.deepEqual(await read(), remote)
})

test('sync previews without writing, applies web fields only, and respects explicit API removal', async t => {
  const f = await fixture(t)
  const local = { ...f.config, gatewayUrl: '', port: 5175, deploy: { name: 'local' }, extra: 42 }
  await f.saveConfig(local)
  const read = async () => JSON.parse(await readFile(join(f.cwd, 'app.config.json')))
  const dry = f.run([...sync, '--dry-run'])
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /"todo"/)
  assert.deepEqual(await read(), local)
  assert.match(f.run(sync.slice(0, 3)).stderr, /TTY/)
  for (const apis of [['todo'], []]) {
    const result = f.run(sync, { remoteConfig: { ...remote, apis, port: 80, deploy: {} } })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.requests.every(r => r.method === 'GET'))
    assert.deepEqual(await read(), { ...local, ...remote, apis })
  }
})

test('sync preserves unmanaged numeric tokens and deploy detects edits hidden by Number rounding', async t => {
  const f = await fixture(t)
  const path = join(f.cwd, 'app.config.json')
  const raw = `{"app":"${app}","gatewayUrl":"${origin}","extra":[9007199254740993,0.10000000000000001,1e400]}`
  await writeFile(path, raw)
  f.git('commit', '-qam', 'numeric settings')
  assert.equal(f.run(sync).status, 0)
  const synced = await readFile(path, 'utf8')
  assert.match(synced, /9007199254740993,\s+0\.10000000000000001,\s+1e400/)
  await writeFile(path, synced.replace('9007199254740993', '9007199254740992'))
  assert.match(f.run([...deploy, '--dry-run']).stderr, /커밋/)
  f.git('add', 'nested project/app.config.json')
  await writeFile(path, synced)
  assert.match(f.run([...deploy, '--dry-run']).stderr, /커밋/)
})

test('sync rejects compact input expanding beyond 128 MiB before returning a preview', async t => {
  const f = await fixture(t)
  // Indentation alone adds over 2 KiB per element to this small input.
  let extra = Array(65536).fill(0)
  for (let i = 0; i < 1024; i++) extra = [extra]
  await f.saveConfig({ ...f.config, extra })
  const path = join(f.cwd, 'app.config.json')
  const before = await readFile(path)
  await assert.rejects(prepareConfig(f.cwd, app, origin, remote), /128 MiB/)
  assert.deepEqual(await readFile(path), before)
})

test('invalid config or missing concrete deployment ETag cannot update files or start deployment', async t => {
  const f = await fixture(t)
  for (const opts of [{ etag: null }, { etag: '*' }, ...[undefined, null, {}, [''], [1]].map(apis => ({ remoteConfig: { ...remote, apis } }))]) {
    const result = f.run(deploy, opts)
    assert.equal(result.status, 1)
    assert.match(result.stderr, opts.remoteConfig ? /app.config.json/ : /ETag/)
    assert.ok(result.requests.every(r => r.method === 'GET'))
    assert.deepEqual(JSON.parse(await readFile(join(f.cwd, 'app.config.json'))), f.config)
  }
})

test('approval cancellation and concurrent edits leave local config untouched and prevent admission', async t => {
  const f = await fixture(t)
  const client = createClient(profile, async () => ({ oid }), async url => Response.json(
    String(url).endsWith('.json') ? remote : { app, stage: 'dev' }, { headers: { etag: '"v2"' } }))
  for (const action of ['sync', 'deploy']) {
    for (const edit of [false, true]) {
      await f.saveConfig(f.config)
      const confirm = async preview => {
        assert.match(JSON.stringify(preview), /todo"/)
        if (edit) await f.saveConfig({ ...f.config, port: 90 })
        return edit
      }
      await assert.rejects(runDeployment({ action, id: app }, { client, cwd: f.cwd, confirm }), edit ? /변경/ : /취소/)
      assert.deepEqual(JSON.parse(await readFile(join(f.cwd, 'app.config.json'))), edit ? { ...f.config, port: 90 } : f.config)
    }
  }
})

test('repeated deployment replaces tar config with local bytes, never stages, and blocks unrelated changes', async t => {
  const f = await fixture(t)
  await f.saveConfig({ ...f.config, gatewayUrl: '', port: 5175 })
  f.git('commit', '-qam', 'starter')
  const head = f.git('rev-parse', 'HEAD')
  for (const apis of [['todo'], ['todo'], []]) {
    const result = f.run([...deploy, '--no-wait'], { remoteConfig: { ...remote, apis } })
    assert.equal(result.status, 0, result.stderr)
    const local = await readFile(join(f.cwd, 'app.config.json'))
    assert.deepEqual(JSON.parse(local), { ...remote, port: 5175, apis })
    const extract = tar.extract()
    let config
    await new Promise((resolve, reject) => {
      extract.on('entry', (header, stream, next) => {
        const chunks = []
        stream.on('data', chunk => chunks.push(chunk)).on('end', () => {
          if (header.name === 'app.config.json') config = Buffer.concat(chunks)
          next()
        })
      }).on('finish', resolve).on('error', reject)
      extract.end(Buffer.from(result.requests.find(r => r.tar).tar, 'base64'))
    })
    assert.deepEqual(config, local)
    assert.deepEqual(f.git('rev-parse', 'HEAD'), head)
    assert.equal(f.git('diff', '--cached').length, 0)
  }
  await f.saveConfig({ ...remote, port: 90 })
  assert.match(f.run(deploy).stderr, /커밋/)
  f.git('add', 'nested project/app.config.json')
  await f.saveConfig({ ...remote, port: 5175 })
  assert.match(f.run(deploy).stderr, /커밋/)
})

test('a staged removal of a committed profile address cannot be hidden by restoring only the worktree', async t => {
  const f = await fixture(t)
  await f.saveConfig({ ...f.config, gatewayUrl: '' })
  f.git('add', 'nested project/app.config.json')
  await f.saveConfig(f.config)
  const result = f.run([...deploy, '--dry-run'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /커밋/)
})

test('explicit gateway mode sends gzip to the authenticated source route and completes only on 201', async t => {
  const { run } = await fixture(t)
  const args = [...deploy, '--upload-mode', 'gateway', '--no-wait']
  for (const uploadStatus of [201, 307]) {
    const result = run(args, { uploadStatus })
    assert.equal(result.status, uploadStatus === 201 ? 0 : 1, result.stderr)
    const put = result.requests.find(r => r.method === 'PUT')
    assert.equal(put.path, `/gw/api/dev/apps/${app}/deployments/${id}/source`)
    assert.equal(put.auth, 'Bearer test-bearer')
    assert.notEqual(put.redirect, 'follow')
    assert.equal(result.requests.some(r => r.path.endsWith('/complete')), uploadStatus === 201)
  }
  const dry = run([...args, '--dry-run'])
  assert.equal(JSON.parse(dry.stdout).uploadMode, 'gateway')
  assert.ok(dry.requests.every(r => r.method === 'GET'))
  assert.equal(run([...deploy, '--upload-mode', 'unknown']).requests.length, 0)
})

test('starter with an empty gatewayUrl resolves its target from the authorized profile before approval', async t => {
  const f = await fixture(t)
  const template = JSON.parse(await readFile(new URL('../apps/starter-template/app.config.json', import.meta.url), 'utf8'))
  assert.equal(template.gatewayUrl, '')
  await f.saveConfig({ ...template, app })
  f.git('commit', '-qam', 'clean starter configuration')
  const remoteConfig = { ...template, app, gatewayUrl: origin }
  const result = f.run([...deploy, '--no-wait'], { remoteConfig })
  assert.equal(result.status, 0, result.stderr)
  const check = `/gw/api/dev/apps/${app}/app.config.json`
  assert.deepEqual(result.requests.slice(0, 3).map(r => [r.method, r.path]), [
    ['GET', `/gw/api/dev/apps/${app}`], ['GET', check], ['POST', `/gw/api/dev/apps/${app}/deployments`],
  ])
  assert.equal(result.requests[1].auth, 'Bearer test-bearer')
  const preview = JSON.parse(result.stderr.slice(0, result.stderr.indexOf('\n배포 ID:')).trim())
  assert.equal(preview.gatewayOrigin, origin)
  assert.equal(preview.profile, 'default')
  assert.equal(preview.gatewaySource, 'verifiedProfile')
  assert.equal(preview.account, oid)
  for (const opts of [{ configStatus: 404 }, { remoteConfig: { ...remoteConfig, app: 'other-app' } },
    { remoteConfig: { ...remoteConfig, gatewayUrl: 'https://other.example' } }]) {
    const blocked = f.run(deploy, opts)
    assert.equal(blocked.status, 1)
    assert.ok(blocked.requests.every(({ method }) => method === 'GET'))
  }
})

test('no-wait submits only the committed app files, without forwarding Gateway credentials or printing SAS', async t => {
  const { run, commit } = await fixture(t)
  const result = run([...deploy, '--no-wait'])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.requests.map(r => [r.method, r.path]), [
    ['GET', '/gw/api/dev/apps/todo-x'], ['GET', '/gw/api/dev/apps/todo-x/app.config.json'], ['POST', '/gw/api/dev/apps/todo-x/deployments'],
    ['PUT', `/upload/${id}.tar.gz`], ['POST', `/gw/api/dev/apps/todo-x/deployments/${id}/complete`],
  ])
  assert.equal(result.requests[2].body.commit, commit)
  assert.equal(result.requests[2].match, '"v2"')
  const blob = result.requests[3]
  assert.equal(blob.auth, null)
  assert.notEqual(blob.redirect, 'follow')
  const tar = Buffer.from(blob.tar, 'base64').toString()
  assert.match(tar, /<!doctype html>/)
  assert.doesNotMatch(tar, /excluded|nested project|\.env\.local|secret\.pem|\.npmrc/)
  assert.deepEqual(JSON.parse(result.stdout), { deploymentId: id, status: 'queued' })
  assert.doesNotMatch(result.stdout + result.stderr, /secret-SAS/)
})

test('dirty app, mismatched config, missing write permission or approval prevent writes', async t => {
  const f = await fixture(t)
  const blocked = (args, message) => {
    const result = f.run(args)
    assert.equal(result.status, 1)
    assert.match(result.stderr, message)
    assert.ok(result.requests.every(r => r.method === 'GET'))
  }
  blocked(['apps', 'deploy', app], /TTY/)
  await f.saveProfile({ ...profile, allowApply: false })
  blocked(deploy, /allowApply/)
  await f.saveProfile(profile)
  await writeFile(join(f.cwd, 'untracked.txt'), 'not committed')
  blocked(deploy, /커밋/)
  await rm(join(f.cwd, 'untracked.txt'))
  for (const config of [{ ...f.config, gatewayUrl: 'https://wrong.example' }, { ...f.config, app: 'other-app' }]) {
    await f.saveConfig(config)
    f.git('commit', '-qam', 'config fixture')
    blocked(deploy, /app.config.json/)
  }
})

test('account switch, unsafe upload URL and unsuccessful upload never complete', async t => {
  const { run } = await fixture(t)
  for (const opts of [{ swap: true }, { http: true }, { uploadStatus: 307 }]) {
    const result = run(deploy, opts)
    assert.equal(result.status, 1, result.stderr)
    assert.ok(!result.requests.some(r => r.path.endsWith('/complete')))
    if (opts.swap) assert.deepEqual(result.requests.map(r => r.method), ['GET'])
    if (opts.http) assert.ok(!result.requests.some(r => r.method === 'PUT'))
    assert.doesNotMatch(result.stdout + result.stderr, /secret-SAS/)
  }
})

test('wait succeeds only on success, failed outcomes remain JSON, reads reconnect independently', async t => {
  const { run } = await fixture(t)
  for (const [args, terminal, code] of [
    [deploy, 'failed', 1], [['deployments','wait',id,'--json'], 'succeeded', 0],
    [['deployments','wait',id,'--json'], 'needsOperator', 1], [['deployments','status',id,'--json'], 'building', 0],
  ]) {
    const result = run(args, { terminal })
    assert.equal(result.status, code, result.stderr)
    assert.equal(JSON.parse(result.stdout).status, terminal)
    if (terminal === 'succeeded') assert.equal(JSON.parse(result.stdout).previewUrl, `/app/${app}-stage/`)
    assert.doesNotMatch(result.stdout, /secret-SAS/)
    assert.equal(result.requests.at(-1).path, `/gw/api/dev/deployments/${id}`)
  }
  const logs = run(['deployments', 'logs', id, '--cursor', '3', '--json'])
  assert.equal(logs.status, 0, logs.stderr)
  assert.equal(logs.requests[0].search, '?cursor=3')
  assert.equal(JSON.parse(logs.stdout).events[0].status, 'queued')
  assert.doesNotMatch(logs.stdout, /secret-SAS/)
})

test('interrupting the local wait leaves a reconnectable deployment ID', async t => {
  const { run } = await fixture(t)
  const interrupted = run(deploy, { terminal: 'building', interrupt: true })
  assert.notEqual(interrupted.status, 0)
  assert.equal(interrupted.stdout, '')
  assert.ok(interrupted.stderr.includes(`gwctl deployments status ${id}`))
  assert.ok(interrupted.stderr.includes(`${id}: building`))
  const reconnected = run(['deployments', 'wait', id])
  assert.equal(reconnected.status, 0, reconnected.stderr)
  assert.equal(JSON.parse(reconnected.stdout).status, 'succeeded')
  assert.deepEqual(reconnected.requests.map(r => r.method), ['GET'])
})
