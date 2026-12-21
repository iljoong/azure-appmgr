import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { InteractionRequiredAuthError } from '@azure/msal-node'
import { fileURLToPath } from 'node:url'
import { validateConfig, createClient } from './client.mjs'
import { createAuth, launchBrowser } from './auth.mjs'
import { changeApp, parseChange } from './change.mjs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CliError } from './client.mjs'
import { createProject } from './create.mjs'
import { REQUIRED_TEMPLATE_FILES } from './extract.mjs'
import { fallbackConfig } from './project.mjs'
import { TEMPLATE_ASSET, TEMPLATE_REPOSITORY } from './template.mjs'
import { makeZip } from './zip-fixture.mjs'
import * as cli from './cli.mjs'

const tenantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const apiClientId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const cliClientId = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
const oid = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
const config = { gatewayOrigin: 'https://gw.example', tenantId, apiClientId, cliClientId }

test('sync help describes local changes and rejects deploy-only flags before login', async t => {
  const output = []
  t.mock.method(console, 'log', line => output.push(line))
  await cli.main(['apps', 'sync', '--help'])
  assert.match(output[0], /apps sync .*앱 ID/)
  assert.match(output[0], /app.config.json/)
  await assert.rejects(cli.main(['apps', 'sync', 'todo-x', '--no-wait']), /옵션/)
})

test('CLI entry point runs directly and displays help', { skip: process.platform === 'win32' }, () => {
  const result = spawnSync(fileURLToPath(new URL('./cli.mjs', import.meta.url)), ['--help'], { encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /gwctl/)
})

test('profiles persist explicit switches but not one-off overrides or invalid selections', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gwctl-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'config.json')
  const profiles = { test: config, demo: { ...config, gatewayOrigin: 'https://other.example', allowApply: true } }
  await writeFile(file, JSON.stringify({ defaultProfile: 'test', profiles }))
  const sessions = []
  const open = settings => ({
    login() { sessions.push(settings); return oid },
    logout() { sessions.push(settings) },
  })
  const run = (...args) => cli.main(args, dir, open)
  await run('auth', 'login', '--profile', 'demo')
  await run('auth', 'logout')
  await run('profile', 'set', 'demo')
  await run('auth', 'login')
  assert.deepEqual(sessions.map(s => s.gatewayOrigin), ['https://other.example', 'https://gw.example', 'https://other.example'])
  for (const options of [['--tenant', tenantId], ['--tanant', tenantId], ['--profile'], ['--profile', 'unknown'],
    ['--profile', 'test', '--profile', 'demo'], ['--all', '--profile', 'test']]) {
    await assert.rejects(run('auth', 'status', ...options), CliError)
  }
  await assert.rejects(run('profile', 'set', 'constructor'), CliError)
  assert.deepEqual(JSON.parse(await readFile(file)), { defaultProfile: 'demo', profiles })
  await writeFile(file, JSON.stringify(config))
  await run('auth', 'login')
  assert.equal(sessions.at(-1).gatewayOrigin, config.gatewayOrigin)
  assert.deepEqual(JSON.parse(await readFile(file)), config)
})

test('status checks all profiles silently even if one cache fails and never prints tokens', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gwctl-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profiles = { test: config, demo: { ...config, gatewayOrigin: 'https://other.example' } }
  await writeFile(join(dir, 'config.json'), JSON.stringify({ defaultProfile: 'test', profiles }))
  const lines = []
  t.mock.method(console, 'log', line => lines.push(line))
  await cli.main(['auth', 'status', '--all'], dir, settings => {
    if (settings.gatewayOrigin === config.gatewayOrigin) throw new Error('private details')
    return createAuth(settings, {
      getTokenCache: () => ({ getAllAccounts: async () => [account] }),
      acquireTokenSilent: async () => ({ account, accessToken: 'cached-secret' }),
    })
  })
  assert.match(lines.join('\n'), /test.*확인 실패/)
  assert.match(lines.join('\n'), /demo.*developer@example.org.*로그인됨/)
  assert.doesNotMatch(lines.join('\n'), /cached-secret|private details/)
})
test('deployment creation 404 distinguishes feature availability from app lookup', async () => {
  const client = createClient(config, async () => ({ oid, token: 'test-token' }),
    async () => Response.json({ code: 'NOT_FOUND' }, { status: 404 }))
  await assert.rejects(client.startDeployment('test-starter', 'f'.repeat(40)), /배포 API.*활성화/)
  await assert.rejects(client.read('test-starter'), /앱이 없거나 접근할 수 없습니다/)
})
const account = { tenantId, localAccountId: oid, homeAccountId: 'home', username: 'developer@example.org' }
const registration = { app: 'todo-x', displayName: 'Todo', description: '', apis: [], staticUpstream: null, members: ['someone'], access: 'all', enabled: true }
function fixture({ statuses = [200, 200], current = {}, etag = '"v1"', writeAccount = account } = {}) {
  const requests = [], logins = []
  const { getToken: login } = createAuth(config, { getTokenCache: () => ({ getAllAccounts: async () => [account] }), async acquireTokenSilent({ scopes }) {
    logins.push(scopes)
    return { account: logins.length === 1 ? account : writeAccount, accessToken: 'test-token' }
  } }, async () => {})
  const client = createClient(config, login, async (url, init) => {
    requests.push({ url: String(url), ...init })
    return Response.json({ ...registration, ...current }, { status: statuses.shift(), headers: etag ? { ETag: etag } : {} })
  })
  return { requests, logins, client }
}

test('requires a fixed HTTPS origin and distinct Entra application IDs', () => {
  for (const gatewayOrigin of ['http://gw.example', 'https://user@gw.example', 'https://gw.example/a', 'https://gw.example/?next=']) {
    assert.throws(() => validateConfig({ ...config, gatewayOrigin }))
  }
  assert.throws(() => validateConfig({ ...config, tenantId: 'common' }))
  assert.throws(() => validateConfig({ ...config, cliClientId: apiClientId }))
})

test('reads configuration only on the pinned origin, without following redirects', async () => {
  const { requests, logins, client } = fixture({ statuses: [302] })
  await assert.rejects(client.read('../apis'))
  await assert.rejects(client.read('todo-x', true), { status: 302 })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://gw.example/gw/api/dev/apps/todo-x/app.config.json')
  assert.equal(requests[0].redirect, 'manual')
  assert.deepEqual(logins, [[`api://${apiClientId}/Gateway.Management.ReadWrite`]])
})

const update = { description: '' }
test('dry-run, decline and unchanged set send only a read request', async () => {
  for (const [current, approve] of [[{}, () => assert.fail()], [{ description: 'old' }, undefined], [{ description: 'old' }, () => false]]) {
    const { client, requests, logins } = fixture({ current })
    const result = await changeApp(client, 'set', 'todo-x', update, approve)
    assert.equal(requests.length, 1)
    assert.equal(logins.length, 1)
    assert.ok(!JSON.stringify(result).includes('test-token'))
  }
})

test('approved PATCH sends only reviewed changes and exact read ETag, once on conflict', async () => {
  const { client, requests, logins } = fixture({ current: { description: 'Old' }, statuses: [200, 412] })
  await assert.rejects(changeApp(client, 'set', 'todo-x', update, preview => {
    assert.deepEqual(preview.before, { description: 'Old' })
    assert.deepEqual(preview.body, { description: '' })
    assert.equal(preview.account, oid)
    return true
  }), { status: 412 })
  assert.equal(requests.length, 2)
  assert.equal(requests[1].method, 'PATCH')
  assert.equal(requests[1].headers['If-Match'], '"v1"')
  assert.deepEqual(JSON.parse(requests[1].body), { description: '' })
  assert.deepEqual(logins, Array.from({ length: 2 }, () => [`api://${apiClientId}/Gateway.Management.ReadWrite`]))
})

test('set can require the version from an earlier dry-run before asking for approval', async () => {
  const { client, requests } = fixture({ etag: '"v2"' })
  const change = await parseChange(['todo-x', '--static-upstream', 'https://test.example', '--if-match', '"v1"'], 'set')
  assert.equal(change.ifMatch, '"v1"')
  await assert.rejects(changeApp(client, 'set', change.app, change.fields, () => assert.fail(), change.ifMatch), { status: 412 })
  assert.deepEqual(requests.map(r => r.method), ['GET'])
  await assert.rejects(parseChange(['todo-x', '--description', 'new', '--if-match', '*'], 'set'), /ETag/)
  await assert.rejects(parseChange(['todo-x', '--description', 'new', '--if-match', '"v1"'], 'add'))
})

test('approved API additions explain a Gateway managed-identity rejection', async () => {
  const client = createClient(config, async () => ({ oid, token: 'test-token' }), async (_, { method }) =>
    method === 'GET' ? Response.json(registration, { headers: { ETag: '"v1"' } })
      : Response.json({ code: 'API_REQUIRES_ADMIN', field: 'apis' }, { status: 403 }))

  await assert.rejects(changeApp(client, 'set', 'todo-x', { apis: ['openai'] }, () => true), {
    status: 403,
    message: /API_REQUIRES_ADMIN.*관리 ID.*\/gw\/admin/,
  })
})

test('other 403 responses keep status-based guidance without exposing response details', async () => {
  for (const response of [
    Response.json({ code: 'MANAGEMENT_FORBIDDEN', message: 'private upstream detail' }, { status: 403 }),
    new Response('private upstream detail', { status: 403 }),
  ]) {
    const client = createClient(config, async () => ({ oid, token: 'test-token' }), async () => response)
    await assert.rejects(client.patch('todo-x', { apis: ['openai'] }, '"v1"'), {
      status: 403, message: /^Gateway HTTP 403: 위임 scope와 사용자 역할을 확인하세요\.$/,
    })
  }
})

test('404 only permits add; duplicate never falls back to update', async () => {
  const { client, requests } = fixture({ statuses: [404, 409] })
  await assert.rejects(changeApp(client, 'add', 'todo-x', {}, () => true), { status: 409 })
  assert.equal(requests.length, 2)
  assert.equal(requests[1].url, 'https://gw.example/gw/api/dev/apps')
  assert.equal(requests[1].method, 'POST')
  assert.deepEqual(JSON.parse(requests[1].body), { app: 'todo-x' })
})

test('add on existing and set on missing never approve or write', async () => {
  for (const [action, read, status] of [['add', 200, 409], ['set', 404, 404]]) {
    const { client, requests } = fixture({ statuses: [read] })
    await assert.rejects(changeApp(client, action, 'todo-x', update, () => assert.fail()), { status })
    assert.deepEqual(requests.map(r => r.method), ['GET'])
  }
})

test('combines JSON and distinct flags and rejects ambiguous or non-editable input', async () => {
  const parse = (...args) => parseChange(['todo-x', ...args])
  assert.deepEqual(await parse('--json', '{"apis":[],"staticUpstream":null}', '--description', 'new', '--dry-run'), {
    app: 'todo-x', fields: { apis: [], staticUpstream: null, description: 'new' }, dryRun: true, noConfirm: false,
  })

  for (const args of [['--json', '{"description":"old"}', '--description', 'new'], ['--json', '{"access":"all"}'],
    ['--json', '{"members":[{"oid":"fake"}]}'],
    ['--json', 'null'], ['--json', '{'], ['--displayname', 'typo'], ['--description', '--dry-run'],
    ['other-app'], ['--app-id', 'todo-x']]) {
    await assert.rejects(parse(...args))
  }
  await assert.rejects(parseChange(['--dry-run']), /앱 ID/)
})

test('previews and sends app appearance and member changes from JSON', async () => {
  const { client, requests } = fixture({ current: { icon: 'auto', iconColor: 'auto' } })
  const fields = { icon: 'spark', iconColor: 'blue', members: ['member@example.org'] }
  const change = await parseChange(['todo-x', '--json', JSON.stringify(fields)])
  await changeApp(client, 'set', change.app, change.fields, preview => {
    assert.deepEqual(preview.body, fields)
    return true
  })
  assert.deepEqual(JSON.parse(requests[1].body), fields)
})

test('reads @file and rejects duplicate JSON keys before preview', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gwctl-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'changes.json')
  const parse = value => parseChange(['todo-x', '--json', value])
  await writeFile(file, '\uFEFF{"description":"note: \\"apis\\":","apis":["one","two"]}')
  assert.deepEqual((await parse(`@${file}`)).fields, { description: 'note: "apis":', apis: ['one', 'two'] })
  const duplicate = '{"apis":["existing"],"\\u0061pis":[]}'
  await writeFile(file, duplicate)
  for (const value of [duplicate, `@${file}`]) await assert.rejects(parse(value), /중복/)
})

test('missing version, wildcard version, different account or tenant cannot write', async () => {
  for (const options of [{ etag: null }, { etag: '*' }, { writeAccount: { ...account, localAccountId: tenantId } }, { writeAccount: { ...account, tenantId: apiClientId } }]) {
    const { client, requests } = fixture({ ...options, current: { description: 'old' } })
    await assert.rejects(changeApp(client, 'set', 'todo-x', update, () => true))
    assert.equal(requests.length, 1)
  }
})

test('executable shows topic-specific help without a Gateway profile', async t => {
  const file = fileURLToPath(new URL('./cli.mjs', import.meta.url))
  const home = await mkdtemp(join(tmpdir(), 'gwctl-help-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const run = (...args) => spawnSync(process.execPath, [file, ...args], {
    encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home },
  })

  for (const [command, ...details] of [
    ['', /gwctl apps list/, /config\.json/, /gwctl apps set --help/],
    ['auth', /gwctl auth login/, /gwctl auth logout/],
    ['profile', /defaultProfile/, /profiles/, /gwctl profile set/],
    ['profile list', /기본/],
    ['profile show', /allowApply/],
    ['profile set', /로그인/],
    ['auth status', /--all/, /--profile/],
    ['apps', /gwctl apps list/, /gwctl apps show/, /gwctl apps config/, /gwctl apps add/, /gwctl apps set/, /gwctl apps create/],
    ['auth login', /브라우저/, /Gateway\.Management\.ReadWrite/],
    ['auth logout', /캐시/, /브라우저/],
    ['apps list', /JSON 배열/, /앱 ID/],
    ['apps show', /<앱 ID>/, /ETag/, /404/],
    ['apps config', /<앱 ID>/, /app\.config\.json/, /stdout/],
    ['apps add', /<앱 ID>/, /기본값/, /409/],
    ['apps set', /<앱 ID>/, /지정한 필드만/, /412/],
    ['apps create', /<앱 ID>/, /스타터 ZIP/, /이미 있으면/, /gwctl apps config/],
    ['apps deploy', /^처리 순서:$/m, /^인수:$/m, /^옵션:$/m, /^  --upload-mode <sas\|gateway>/m,
      /^  gwctl apps deploy todo-x --dry-run$/m, /gwctl deployments status <배포 ID>/],
    ['deployments', /^명령:$/m, /^인수:$/m, /^옵션:$/m, /^  --cursor <커서>/m, /nextCursor/,
      /^  gwctl deployments status <배포 ID>$/m, /^  gwctl deployments logs <배포 ID> --cursor 3$/m,
      /^  gwctl deployments wait <배포 ID>$/m],
  ]) {
    const args = command ? command.split(' ') : []
    const result = run(...args, '--help')
    assert.equal(result.status, 0, `${command}: ${result.stderr}`)
    assert.equal(result.stderr, '', command)
    assert.match(result.stdout, /사용법:/, command)
    assert.match(result.stdout, /예제:/, command)
    assert.doesNotMatch(result.stdout, /--tenant|--tanant/)
    if (!command.startsWith('profile')) assert.match(result.stdout, /--profile/)
    for (const detail of details) assert.match(result.stdout, detail, command)

    if (['apps add', 'apps set', 'apps create'].includes(command)) {
      for (const option of ['--display-name', '--description', '--api', '--static-upstream', '--json', '--dry-run', '--no-confirm']) {
        assert.ok(result.stdout.includes(`  ${option} `), `${command}: ${option}`)
      }
      assert.match(result.stdout, /allowApply/)
    }

    assert.equal(run(...args, '-h').stdout, result.stdout, command)
    if (!command) assert.equal(run().stdout, result.stdout)
  }

  const afterOptions = run('apps', 'set', '--json', '@missing.json', '--help')
  assert.equal(afterOptions.status, 0, afterOptions.stderr)
  assert.match(afterOptions.stdout, /gwctl apps set <앱 ID>/)
  for (const args of [['auth', 'list', '--help'], ['apps', 'set', '--', '--help']]) {
    const invalid = run(...args)
    assert.equal(invalid.status, 1, args.join(' '))
    assert.equal(invalid.stdout, '')
  }
})

test('executable refuses piped writes before login', () => {
  const file = fileURLToPath(new URL('./cli.mjs', import.meta.url))
  const piped = spawnSync(process.execPath, [file, 'apps', 'add', 'todo-x'], { input: 'todo-x\n', encoding: 'utf8' })
  assert.equal(piped.status, 1)
  assert.equal(piped.stdout, '')
  assert.match(piped.stderr, /TTY/)
})

test('executable applies add and set without a TTY using --no-confirm, but preserves dry-run and allowApply', async t => {
  const file = fileURLToPath(new URL('./cli.mjs', import.meta.url))
  const home = await mkdtemp(join(tmpdir(), 'gwctl-no-confirm-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const profile = join(home, '.gwctl')
  await mkdir(profile)
  const preload = `
    import { registerHooks } from 'node:module'
    registerHooks({ load(url, context, next) {
      if (url === ${JSON.stringify(new URL('./auth.mjs', import.meta.url).href)}) {
        return { format: 'module', shortCircuit: true,
          source: 'export async function openAuth() { return { getToken: async () => ({ oid: ${JSON.stringify(oid)}, token: "test-token" }) } }' }
      }
      return next(url, context)
    } })
    const requests = []
    globalThis.fetch = async (url, init) => {
      requests.push({ url, method: init.method, headers: init.headers, body: init.body })
      const creating = process.argv[3] === 'add'
      return Response.json(${JSON.stringify(registration)}, {
        status: creating && init.method === 'GET' ? 404 : 200,
        headers: { ETag: '"v1"' },
      })
    }
    process.on('exit', () => console.error(JSON.stringify(requests)))
  `
  const run = (action, ...flags) => spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(preload)}`, file,
    'apps', action, 'todo-x', '--description', 'new', '--no-confirm', ...flags,
  ], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } })

  await writeFile(join(profile, 'config.json'), JSON.stringify({ ...config, allowApply: true }))
  const stale = run('set', '--if-match', '"v0"')
  assert.equal(stale.status, 1, stale.stderr)
  assert.match(stale.stderr, /412/)
  assert.deepEqual(JSON.parse(stale.stderr.split(/\r?\n/)[1]).map(r => r.method), ['GET'])
  for (const [action, method, body] of [
    ['add', 'POST', { app: 'todo-x', description: 'new' }],
    ['set', 'PATCH', { description: 'new' }],
  ]) {
    const result = run(action)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).applied, true)
    assert.equal(JSON.parse(result.stdout).profile, 'default')
    const requests = JSON.parse(result.stderr)
    assert.deepEqual(requests.map(r => r.method), ['GET', method])
    assert.deepEqual(JSON.parse(requests[1].body), body)
    if (method === 'PATCH') assert.equal(requests[1].headers['If-Match'], '"v1"')

    const dryRun = run(action, '--dry-run')
    assert.equal(dryRun.status, 0, dryRun.stderr)
    assert.equal(JSON.parse(dryRun.stdout).applied, undefined)
    assert.deepEqual(JSON.parse(dryRun.stderr).map(r => r.method), ['GET'])
  }
  await writeFile(join(profile, 'config.json'), JSON.stringify({ ...config, allowApply: false }))
  const blocked = run('set')
  assert.equal(blocked.status, 1)
  assert.equal(blocked.stdout, '')
  assert.match(blocked.stderr, /allowApply/)
})

const starterDir = fileURLToPath(new URL('../apps/starter-template/', import.meta.url))
const releaseMetadata = { tag_name: 'v0.1.0', draft: false, prerelease: false, assets: [{ name: TEMPLATE_ASSET, digest: null }, { name: `${TEMPLATE_ASSET}.sha256` }] }
const starterEntries = () => Promise.all(REQUIRED_TEMPLATE_FILES.map(async name => ({ name, data: await readFile(join(starterDir, name)) })))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function gatewayConfig() {
  const template = JSON.parse(await readFile(join(starterDir, 'app.config.json'), 'utf8'))
  return { ...template, app: 'todo-x', displayName: 'Todo', gatewayUrl: 'https://gw.example' }
}

async function createFixture(t, { entries, checksum, gatewayResponses = [] } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'gwctl-cwd-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const zip = makeZip(entries ?? await starterEntries())
  const githubRequests = [], gatewayRequests = [], logs = []
  const fetcher = async (url, init) => {
    githubRequests.push({ url: String(url), headers: init.headers })
    if (String(url).endsWith('/releases/latest')) return Response.json(releaseMetadata)
    if (String(url).endsWith('.sha256')) return new Response(checksum ?? `${sha256(zip)}  ${TEMPLATE_ASSET}\n`)
    return new Response(zip)
  }
  const client = createClient(config, async () => ({ oid, token: 'test-token' }), async (url, init) => {
    gatewayRequests.push({ url: String(url), method: init.method })
    const next = gatewayResponses.shift()
    const [status, body] = typeof next === 'function' ? next() : next
    return Response.json(body, { status, headers: { ETag: '"v1"' } })
  })
  const run = (options = {}) => createProject({
    client, app: 'todo-x', fields: {}, dryRun: false, confirm: () => true, cwd, fetcher, log: message => logs.push(message), ...options,
  })
  const tempDirs = async () => (await readdir(tmpdir())).filter(name => name.startsWith('gwctl-create-'))
  return { cwd, target: join(cwd, 'todo-x'), githubRequests, gatewayRequests, logs, run, tempDirs }
}

const missing = [404, {}]
const methods = requests => requests.map(r => r.method)

test('create downloads, registers once and writes the gateway config', async t => {
  const gateway = await gatewayConfig()
  const f = await createFixture(t, { gatewayResponses: [missing, missing, [200, registration], [200, gateway]] })
  const before = await f.tempDirs()
  const result = await f.run()
  assert.deepEqual(result, { app: 'todo-x', path: f.target, template: 'v0.1.0', registered: true, appConfig: 'gateway' })
  assert.deepEqual(methods(f.gatewayRequests), ['GET', 'GET', 'POST', 'GET'])
  assert.equal(f.gatewayRequests[3].url, 'https://gw.example/gw/api/dev/apps/todo-x/app.config.json')
  assert.equal(await readFile(join(f.target, 'app.config.json'), 'utf8'), JSON.stringify(gateway, null, 2) + '\n')
  assert.equal(JSON.parse(await readFile(join(f.target, 'package.json'), 'utf8')).name, 'todo-x')
  assert.equal(f.githubRequests.length, 3)
  for (const request of f.githubRequests) assert.equal(request.headers.Authorization, undefined)
  assert.ok(f.logs.some(line => line.includes('v0.1.0') && line.includes(f.target)))
  assert.deepEqual(await f.tempDirs(), before)
})

test('create stops for an existing app without touching disk or GitHub', async t => {
  const message = /이미 있는 앱.*gwctl apps config todo-x/
  const preExisting = await createFixture(t, { gatewayResponses: [[200, registration]] })
  await assert.rejects(preExisting.run(), message)
  assert.equal(preExisting.githubRequests.length, 0)
  assert.deepEqual(await readdir(preExisting.cwd), [])

  for (const gatewayResponses of [[missing, missing, [409, {}]], [missing, [200, registration]]]) {
    const raced = await createFixture(t, { gatewayResponses })
    const before = await raced.tempDirs()
    await assert.rejects(raced.run(), message)
    assert.deepEqual(await readdir(raced.cwd), [])
    assert.deepEqual(await raced.tempDirs(), before)
  }
})

test('create refuses an existing target before any request', async t => {
  const f = await createFixture(t)
  mkdirSync(f.target)
  await assert.rejects(f.run(), /대상 경로가 이미 있습니다/)
  await rm(f.target, { recursive: true })
  await writeFile(f.target, 'file')
  await assert.rejects(f.run(), /대상 경로가 이미 있습니다/)
  assert.equal(f.gatewayRequests.length, 0)
  assert.equal(f.githubRequests.length, 0)
})

test('dry-run and declined approval leave nothing', async t => {
  const dry = await createFixture(t, { gatewayResponses: [missing, missing] })
  const dryResult = await dry.run({ dryRun: true, confirm: () => assert.fail() })
  assert.equal(dryResult.dryRun, true)
  assert.equal(dryResult.path, dry.target)
  assert.equal(dryResult.templateRepository, TEMPLATE_REPOSITORY)
  assert.equal(dryResult.preview.method, 'POST')
  assert.equal(dry.githubRequests.length, 0)
  assert.deepEqual(methods(dry.gatewayRequests), ['GET', 'GET'])
  assert.deepEqual(await readdir(dry.cwd), [])

  const declined = await createFixture(t, { gatewayResponses: [missing, missing] })
  const before = await declined.tempDirs()
  assert.deepEqual(await declined.run({ confirm: () => false }), { applied: false })
  assert.deepEqual(methods(declined.gatewayRequests), ['GET', 'GET'])
  assert.deepEqual(await readdir(declined.cwd), [])
  assert.deepEqual(await declined.tempDirs(), before)
})

test('download or ZIP failures never register', async t => {
  const entries = await starterEntries()
  for (const options of [{ checksum: `${'0'.repeat(64)}  ${TEMPLATE_ASSET}\n` }, { entries: [...entries, { name: '../x', data: 'x' }] }]) {
    const f = await createFixture(t, { ...options, gatewayResponses: [missing] })
    const before = await f.tempDirs()
    await assert.rejects(f.run(), CliError)
    assert.deepEqual(methods(f.gatewayRequests), ['GET'])
    assert.deepEqual(await readdir(f.cwd), [])
    assert.deepEqual(await f.tempDirs(), before)
  }
})

test('post-registration failures explain recovery', async t => {
  const registered = { app: 'todo-x', displayName: 'Todo', description: '', apis: [] }
  const expected = await fallbackConfig(starterDir, registered)
  for (const configResponse of [[500, {}], [200, { app: 'todo-x' }]]) {
    const f = await createFixture(t, { gatewayResponses: [missing, missing, [200, registration], configResponse] })
    const result = await f.run({ fields: { displayName: 'Todo' } })
    assert.equal(result.appConfig, 'template')
    assert.match(result.warning, /gwctl apps config todo-x/)
    assert.deepEqual(JSON.parse(await readFile(join(f.target, 'app.config.json'), 'utf8')), expected)
  }

  const responses = []
  const raced = await createFixture(t, { gatewayResponses: responses })
  responses.push(missing, missing, () => { mkdirSync(raced.target); return [200, registration] })
  await assert.rejects(raced.run(), error => {
    assert.equal(error.registered, true)
    assert.match(error.message, /Gateway에 등록되었습니다/)
    return true
  })
  assert.deepEqual(await readdir(raced.target), [])

  const noParent = await createFixture(t, { gatewayResponses: [missing, missing, [200, registration], [200, await gatewayConfig()]] })
  await assert.rejects(noParent.run({ cwd: join(noParent.cwd, 'absent') }), error => {
    assert.equal(error.registered, true)
    assert.match(error.message, /Gateway에 등록되었습니다/)
    return true
  })
})

test('cleanup failure never replaces the create outcome', async t => {
  const remove = async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) }
  const leaked = []
  t.after(() => Promise.all(leaked.map(path => rm(path, { recursive: true, force: true }))))
  const trackLeaks = line => { const path = line.slice(line.indexOf(': ') + 2); leaked.push(path); return path }

  const ok = await createFixture(t, { gatewayResponses: [missing, missing, [200, registration], [200, await gatewayConfig()]] })
  const result = await ok.run({ remove })
  assert.equal(result.registered, true)
  assert.equal(result.appConfig, 'gateway')
  assert.equal(ok.logs.filter(line => line.includes('gwctl-create-')).map(trackLeaks).length, 1)

  const responses = []
  const raced = await createFixture(t, { gatewayResponses: responses })
  responses.push(missing, missing, () => { mkdirSync(raced.target); return [200, registration] })
  await assert.rejects(raced.run({ remove }), error => error.registered === true && /Gateway에 등록되었습니다/.test(error.message))
  assert.equal(raced.logs.filter(line => line.includes('gwctl-create-')).map(trackLeaks).length, 1)
})

test('executable create scaffolds and registers without a TTY using --no-confirm', async t => {
  const file = fileURLToPath(new URL('./cli.mjs', import.meta.url))
  const home = await mkdtemp(join(tmpdir(), 'gwctl-create-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'gwctl-create-cwd-'))
  t.after(() => Promise.all([rm(home, { recursive: true, force: true }), rm(cwd, { recursive: true, force: true })]))
  await mkdir(join(home, '.gwctl'))
  await writeFile(join(home, '.gwctl', 'config.json'), JSON.stringify({ ...config, allowApply: true }))
  const zip = makeZip(await starterEntries())
  await writeFile(join(home, 'starter.zip'), zip)
  const preload = `
    import { readFileSync } from 'node:fs'
    import { registerHooks } from 'node:module'
    registerHooks({ load(url, context, next) {
      if (url === ${JSON.stringify(new URL('./auth.mjs', import.meta.url).href)}) {
        return { format: 'module', shortCircuit: true,
          source: 'export async function openAuth() { return { getToken: async () => ({ oid: ${JSON.stringify(oid)}, token: "test-token" }) } }' }
      }
      return next(url, context)
    } })
    const zip = readFileSync(${JSON.stringify(join(home, 'starter.zip'))})
    const requests = []
    globalThis.fetch = async (url, init) => {
      url = String(url)
      requests.push({ url, method: init.method, headers: init.headers })
      if (url.startsWith('https://gw.example/')) {
        if (url.endsWith('app.config.json')) return Response.json(${JSON.stringify(await gatewayConfig())}, { headers: { ETag: '"v1"' } })
        if (init.method === 'POST') return Response.json(${JSON.stringify(registration)}, { headers: { ETag: '"v1"' } })
        return Response.json({}, { status: 404 })
      }
      if (url.endsWith('/releases/latest')) return Response.json(${JSON.stringify(releaseMetadata)})
      if (url.endsWith('.sha256')) return new Response(${JSON.stringify(`${sha256(zip)}  ${TEMPLATE_ASSET}\n`)})
      return new Response(zip)
    }
    process.on('exit', () => console.error('REQUESTS ' + JSON.stringify(requests)))
  `
  const result = spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(preload)}`, file,
    'apps', 'create', 'todo-x', '--display-name', 'Todo', '--no-confirm',
  ], { encoding: 'utf8', cwd, env: { ...process.env, HOME: home, USERPROFILE: home } })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).registered, true)
  assert.equal(JSON.parse(await readFile(join(cwd, 'todo-x', 'package.json'), 'utf8')).name, 'todo-x')
  assert.match(result.stderr, /다음 단계: cd todo-x/)
  const requests = JSON.parse(result.stderr.split('\n').find(line => line.startsWith('REQUESTS ')).slice('REQUESTS '.length))
  assert.deepEqual(requests.filter(r => r.url.startsWith('https://gw.example/')).map(r => r.method), ['GET', 'GET', 'POST', 'GET'])
  for (const request of requests.filter(r => !r.url.startsWith('https://gw.example/'))) assert.equal(request.headers.Authorization, undefined)
})

test('does not disclose upstream credentials in a preview or treat malformed URLs as changes', async () => {
  for (const staticUpstream of ['https://user:password@foo.example', 'https://foo.example/?secret=foo', 'ftp://foo.example', 'https://foo.example/sub/path']) {
    const { client, requests } = fixture()
    await assert.rejects(changeApp(client, 'set', 'todo-x', { staticUpstream }), /staticUpstream/)
    assert.equal(requests.length, 0)
  }
})

test('expired auth between preview and apply requires explicit login without opening the browser or writing', async () => {
  let tokenRequests = 0
  let browserRequests = 0
  const { getToken: login } = createAuth(config, { getTokenCache: () => ({ getAllAccounts: async () => [account] }),
    async acquireTokenInteractive() { browserRequests++; throw Error('private callback details') }, async acquireTokenSilent() {
    if (++tokenRequests === 2) throw new InteractionRequiredAuthError('login_required')
    return { account, accessToken: 'test-token' }
  } }, async () => {})
  const methods = []
  const client = createClient(config, login, async (_, { method }) => {
    methods.push(method)
    return Response.json({ ...registration, description: 'old' }, { headers: { ETag: '"v1"' } })
  })

  await assert.rejects(changeApp(client, 'set', 'todo-x', update, () => true), /gwctl auth login/)
  assert.equal(browserRequests, 0)
  assert.deepEqual(methods, ['GET'])
})

test('Windows browser launch uses trusted system paths rather than searching the project directory', async () => {
  const url = 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize?state=a&scope=b'
  let command
  await launchBrowser(url, { platform: 'win32', systemRoot: 'C:\\Windows', run: async (...args) => { command = args } })
  assert.equal(command[0], 'C:\\Windows\\System32\\rundll32.exe')
  assert.deepEqual(command[1], ['url.dll,FileProtocolHandler', url])
  assert.equal(command[2].cwd, 'C:\\Windows\\System32')
})

test('explicit login selects an account, subsequent process reads silently, logout clears the profile', async () => {
  const accounts = []
  const pca = {
    getTokenCache: () => ({
      getAllAccounts: async () => [...accounts],
      removeAccount: async a => accounts.splice(accounts.indexOf(a), 1),
    }),
    async acquireTokenInteractive({ prompt, scopes }) {
      assert.equal(prompt, 'select_account')
      assert.deepEqual(scopes, [`api://${apiClientId}/Gateway.Management.ReadWrite`])
      accounts.push(account)
      return { account, accessToken: 'interactive-secret' }
    },
    async acquireTokenSilent({ account: selected }) {
      assert.deepEqual(selected, account)
      return { account, accessToken: 'cached-secret' }
    },
  }
  const session = () => createAuth(config, pca)
  assert.equal((await session().status()).state, '로그인 필요')
  await assert.rejects(session().getToken('Read'), /gwctl auth login/)
  assert.equal(await session().login(), oid)
  assert.deepEqual(await session().status(), { state: '로그인됨', account: account.username })
  assert.deepEqual(await session().getToken('Read'), { oid, token: 'cached-secret' })
  await session().logout()
  await session().logout()
  await assert.rejects(session().getToken('Read'), /gwctl auth login/)
})
