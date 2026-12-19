import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createClient } from './client.mjs'

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const authUrl = new URL('./auth.mjs', import.meta.url).href
const app = 'todo-x'
const id = `${app}.aaaaaaaa-aaaa-4444-aaaa-aaaaaaaaaaaa`
const origin = 'https://gw.example'
const oid = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
const profile = {
  gatewayOrigin: origin, allowApply: true, tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  apiClientId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', cliClientId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
}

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
    remoteConfig = { app, gatewayUrl: origin }, configStatus = 200 } = {}) => {
    const hook = `
      import { registerHooks } from 'node:module'
      import { gunzipSync } from 'node:zlib'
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
        if (path.endsWith('/app.config.json')) return Response.json(${JSON.stringify(remoteConfig)}, {status:${configStatus}})
        if (path.endsWith('/apps/todo-x/deployments')) {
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
      process.on('exit',()=>console.error('TRACE '+JSON.stringify(requests)))
    `
    const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, cli, ...args],
      { cwd, env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8' })
    const trace = result.stderr.split('\n').find(line => line.startsWith('TRACE '))
    return { ...result, requests: trace ? JSON.parse(trace.slice(6)) : [] }
  }
  return { cwd, saveConfig, saveProfile, git, config, run, commit }
}

const deploy = ['apps', 'deploy', app, '--json', '--no-confirm']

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
    ['GET', '/gw/api/dev/apps/todo-x'], ['POST', '/gw/api/dev/apps/todo-x/deployments'],
    ['PUT', `/upload/${id}.tar.gz`], ['POST', `/gw/api/dev/apps/todo-x/deployments/${id}/complete`],
  ])
  assert.equal(result.requests[1].body.commit, commit)
  const blob = result.requests[2]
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
