import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { InteractionRequiredAuthError } from '@azure/msal-node'
import { fileURLToPath } from 'node:url'
import { validateConfig, createClient } from './client.mjs'
import { createAuth, launchBrowser } from './auth.mjs'
import { changeApp, parseChange } from './change.mjs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tenantId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const apiClientId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const cliClientId = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
const oid = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
const config = { gatewayOrigin: 'https://gw.example', tenantId, apiClientId, cliClientId }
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
    ['apps', /gwctl apps list/, /gwctl apps show/, /gwctl apps config/, /gwctl apps add/, /gwctl apps set/],
    ['auth login', /브라우저/, /Gateway\.Management\.ReadWrite/],
    ['auth logout', /캐시/, /브라우저/],
    ['apps list', /JSON 배열/, /앱 ID/],
    ['apps show', /<앱 ID>/, /ETag/, /404/],
    ['apps config', /<앱 ID>/, /app\.config\.json/, /stdout/],
    ['apps add', /<앱 ID>/, /기본값/, /409/],
    ['apps set', /<앱 ID>/, /지정한 필드만/, /412/],
  ]) {
    const args = command ? command.split(' ') : []
    const result = run(...args, '--help')
    assert.equal(result.status, 0, `${command}: ${result.stderr}`)
    assert.equal(result.stderr, '', command)
    assert.match(result.stdout, /사용법:/, command)
    assert.match(result.stdout, /예제:/, command)
    for (const detail of details) assert.match(result.stdout, detail, command)

    if (['apps add', 'apps set'].includes(command)) {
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
  for (const [action, method, body] of [
    ['add', 'POST', { app: 'todo-x', description: 'new' }],
    ['set', 'PATCH', { description: 'new' }],
  ]) {
    const result = run(action)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).applied, true)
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
  await assert.rejects(session().getToken('Read'), /gwctl auth login/)
  assert.equal(await session().login(), oid)
  assert.deepEqual(await session().getToken('Read'), { oid, token: 'cached-secret' })
  await session().logout()
  await session().logout()
  await assert.rejects(session().getToken('Read'), /gwctl auth login/)
})
