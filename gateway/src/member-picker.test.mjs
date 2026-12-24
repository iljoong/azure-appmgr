import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { adminPage } from './admin-page.mjs'
import { developerPage } from './developer-page.mjs'

const ann = { username: 'ann@example.org', oid: '11111111-1111-1111-1111-111111111111', roles: ['Gateway.Developer'] }
const bob = { upn: 'bob@example.org', oid: '22222222-2222-2222-2222-222222222222' }
const settle = async () => { await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)) }

async function setup(t, { developer = false, failOptions = false, optionsResponse, managed = false, deleteAllowed, snapshot, extraApps = [] } = {}) {
  const user = { ...ann, roles: developer ? ann.roles : ['Gateway.Admin'] }
  const html = developer ? developerPage(user) : adminPage(user)
  const dom = new JSDOM(html, { url: 'http://localhost:8080/gw/admin', runScripts: 'outside-only' })
  t.after(() => dom.window.close())
  const { window } = dom
  window.confirm = () => true
  window.CSS = { escape: value => value }
  const app = { app: 'sample', displayName: 'Sample', description: '', members: [ann.username], apis: [], access: 'members', stage: developer ? 'dev' : 'live', enabled: true, etag: '"app-1"' }
  if (managed) Object.assign(app, { managed, stage: 'dev', previewPath: '/app/sample-stage/', revisions: { stageRevision: 'sample--a', allowed: true, deleteAllowed } })
  let directory = { members: [bob], etag: '"dir-1"', graphEnabled: false }
  const requests = []
  window.fetch = async (path, options = {}) => {
    const method = options.method ?? 'GET'
    const body = options.body && JSON.parse(options.body)
    requests.push({ path, method, body, headers: options.headers })
    if (path === '/gw/api/member-directory/options' && optionsResponse) return optionsResponse()
    if (path === '/gw/api/member-directory/options') return failOptions
      ? Response.json({ code: 'REGISTRY_UNAVAILABLE' }, { status: 503 })
      : Response.json({ members: directory.members.map(({ upn }) => ({ upn })) })
    if (path.startsWith('/gw/api/member-directory')) {
      if (method === 'POST') directory = { ...directory, members: [...directory.members, body], etag: '"dir-2"' }
      if (method === 'DELETE') directory = { ...directory, members: directory.members.filter(m => !path.endsWith(m.oid)), etag: '"dir-3"' }
      return Response.json(directory, { status: method === 'POST' ? 201 : 200 })
    }
    if (path.endsWith('/apis')) return Response.json([])
    if (path.endsWith('/apps')) return Response.json([app, ...extraApps.map(item => ({ ...app, ...item }))])
    if (path.endsWith('/deactivate')) return Response.json({ deploymentId: 'sample.job' }, { status: 202 })
    if (path.endsWith('/operations/sample.job')) return Response.json({ operation: 'deactivate', status: 'succeeded' })
    if (path.endsWith('/revisions')) return Response.json(snapshot ?? { status: 'stale', observedAt: '2026-12-19', items: [
      { name: 'sample--a', roles: ['STAGE'], weight: 0, replicas: 0, provisioningState: 'Failed' },
    ] })
    if (method === 'PUT') Object.assign(app, body, { etag: '"app-2"' })
    return Response.json(app)
  }
  for (const name of ['member-picker.js', 'member-directory.js', 'admin.js']) {
    if (name === 'admin.js' || html.includes(`/${name}`)) window.eval(await readFile(new URL(`../public/${name}`, import.meta.url), 'utf8'))
  }
  await settle()
  return { window, document: window.document, requests, app }
}

test('admin combines stages, filters locally and keeps unsaved edits on cancellation', async t => {
  const { document, window, requests } = await setup(t, { extraApps: [
    { app: 'beta', displayName: 'Beta', description: 'Demo', stage: 'dev', enabled: false },
    { app: 'auto', displayName: 'Auto', managed: true, revisions: { allowed: true, prodRevision: 'b', previousRevision: 'a', stageRevision: 'a' } },
  ] })
  const keys = () => [...document.querySelectorAll('#apps button[data-key]')].map(b => b.dataset.key)
  assert.deepEqual(keys(), ['sample', 'beta', 'auto'])
  assert.ok(document.querySelector('[aria-label="Beta 등록"]'))
  assert.ok(!document.querySelector('[aria-label="Sample 등록"]'))
  assert.match(document.getElementById('apps').textContent, /이전 버전/)
  assert.ok(document.querySelector('[aria-label="Auto 롤백"] svg'))
  const dev = document.querySelector('[data-stage="dev"]')
  assert.match(dev.textContent, /개발 1/)
  dev.click()
  assert.deepEqual(keys(), ['beta'])
  document.querySelector('[data-stage="all"]').click()
  const filter = (id, value) => {
    const control = document.getElementById(id)
    control.value = value
    control.dispatchEvent(new window.Event('input', { bubbles: true }))
  }
  filter('app-type', 'direct')
  assert.deepEqual(keys(), ['sample', 'beta'])
  filter('app-enabled', 'false')
  assert.deepEqual(keys(), ['beta'])
  filter('app-search', 'sample')
  assert.deepEqual(keys(), [])
  filter('app-search', 'demo')
  assert.deepEqual(keys(), ['beta'])
  assert.equal(requests.filter(r => r.path === '/gw/api/apps').length, 1)
  document.querySelector('#apps button[data-key]').click()
  document.querySelector('[name="displayName"]').dispatchEvent(new window.Event('input', { bubbles: true }))
  window.confirm = () => false
  filter('app-search', 'sample')
  assert.equal(document.getElementById('app-search').value, 'demo')
  assert.equal(document.getElementById('editor-panel').hidden, false)
})

test('only the developer app list creates apps; the admin catalog still creates APIs', async t => {
  const { document } = await setup(t)
  const add = document.getElementById('add-record')
  assert.equal(add.hidden, true)
  add.click()
  assert.equal(document.getElementById('editor-panel').hidden, true)
  document.getElementById('apis-tab').click()
  assert.equal(add.hidden, false)
  add.click()
  assert.equal(document.getElementById('editor-title').textContent, 'API 추가')
  document.getElementById('apps-tab').click()
  assert.equal(add.hidden, true)
  const dev = (await setup(t, { developer: true })).document
  dev.getElementById('add-record').click()
  assert.equal(dev.getElementById('editor-title').textContent, '앱 추가')
  assert.match(dev.querySelector('#apps tbody').textContent, /직접 배포/)
})

test('admin distinguishes registration from approval in the list and dialog', async t => {
  const { document } = await setup(t, { managed: true, extraApps: [
    { app: 'direct', displayName: 'Direct', managed: false, revisions: undefined },
  ] })
  const dialog = document.getElementById('promote-dialog')
  dialog.showModal = () => {}
  const register = document.querySelector('[aria-label="Direct 등록"]')
  const approve = document.querySelector('[aria-label="Sample 승인"]')
  assert.notEqual(register.innerHTML, approve.innerHTML)
  for (const [button, action] of [[approve, '승인'], [register, '등록']]) {
    button.click()
    const submit = document.getElementById('promote-submit')
    assert.equal(submit.title, action)
    assert.equal(submit.innerHTML, button.innerHTML)
  }
})

test('developer inventory expands with stale rows and keeps the preview after saving', async t => {
  const { document, window, requests } = await setup(t, { managed: true, developer: true })
  assert.deepEqual([...document.querySelectorAll('#apps th')].slice(-2).map(th => th.textContent), ['배포 방식', '작업'])
  assert.match(document.querySelector('#apps tbody').textContent, /자동 배포/)
  const button = document.querySelector('#apps [aria-label="Sample 리비전"]')
  assert.ok(button?.querySelector('svg'))
  button.click()
  await settle()
  assert.match(document.querySelector('#apps').textContent, /이전 목록.*sample--a.*STAGE.*0%.*Failed/s)
  assert.equal(requests.filter(r => r.path.endsWith('/revisions/refresh')).length, 0)
  document.querySelector('#apps button[aria-expanded="true"]').closest('tr').nextElementSibling.querySelector('button').click()
  await settle()
  assert.equal(requests.filter(r => r.path.endsWith('/revisions/refresh')).length, 1)
  button.click()
  document.querySelector('#apps button[data-key]').click()
  document.getElementById('editor').dispatchEvent(new window.Event('submit', { cancelable: true }))
  await settle()
  assert.equal(document.querySelector('#apps a[title="미리보기"]').getAttribute('href'), '/app/sample-stage/')
})

test('opt-in transition sampling counts 503 and network failures independently of successful rollback', async t => {
  const { window, document } = await setup(t, { extraApps: [
    { app: 'orders', managed: true, revisions: { allowed: true, prodRevision: 'orders--a', previousRevision: 'orders--b', stageRevision: 'orders--b' } },
  ] })
  const original = window.fetch
  window.fetch = async (path, options) => {
    if (path === '/app/orders/') return new Response('', { status: 503 })
    if (path === '/app/orders-stage/') throw new Error('offline')
    if (path.endsWith('/rollback')) return Response.json({ deploymentId: 'sample.job' }, { status: 202 })
    return original(path, options)
  }
  window.setTimeout = fn => { queueMicrotask(fn); return 1 }
  document.getElementById('measure-transition').checked = true
  document.querySelector('button[data-key="orders"]').closest('tr').querySelector('[data-operation="rollback"]').click()
  await settle()
  assert.match(document.getElementById('transition-result').textContent, /PROD.*503 1.*STAGE.*연결 오류 1/)
  assert.match(document.getElementById('message').textContent, /전환 완료/)
})

test('admin list shows routing and lock alerts next to the affected app', async t => {
  const { document } = await setup(t, { extraApps: [
    { app: 'orders', managed: true, routingMode: 'revision', revisions: {}, activity: { kind: 'routing', longRunning: true } },
  ] })
  const row = document.querySelector('#apps button[data-key="orders"]').closest('tr')
  assert.match(row.textContent, /리비전 직접 연결/)
  assert.match(row.textContent, /라우팅.*30분/)
})

test('only the admin managed-app editor submits a cleanup choice, never provisioning', async t => {
  const policy = { provisioning: 'automatic', autoCleanup: false }
  const { document, requests } = await setup(t, { extraApps: [
    { app: 'orders', managed: true, revisions: {}, deploymentPolicy: policy, canEnableCleanup: true },
    { app: 'blocked', managed: true, revisions: {}, deploymentPolicy: policy, canEnableCleanup: false },
  ] })
  const open = name => document.querySelector(`#apps button[data-key="${name}"]`).click()
  open('sample')
  const input = document.querySelector('input[name="autoCleanup"]')
  assert.ok(input?.closest('label').hidden)
  open('blocked')
  assert.equal(input.disabled, true)
  open('orders')
  assert.equal(input.closest('label').hidden, false)
  input.click()
  document.getElementById('save-record').click()
  await settle()
  const saved = requests.find(r => r.method === 'PUT')
  assert.equal(saved.headers['If-Match'], '"app-1"')
  assert.deepEqual(saved.body.deploymentPolicy, { autoCleanup: true })
  const dev = await setup(t, { developer: true, managed: true, extraApps: [
    { app: 'orders', managed: true, stage: 'dev', deploymentInfo: { ...policy, routing: 'revision' } },
  ] })
  assert.equal(dev.document.querySelector('input[name="autoCleanup"]'), null)
  dev.document.querySelector('#apps button[data-key="orders"]').click()
  assert.match(dev.document.getElementById('deployment-info').textContent, /자동 준비.*자동 정리 꺼짐.*리비전 직접/)
})

test('managed delete button requires explicit admin delete permission, not revision permission', async t => {
  for (const [developer, deleteAllowed, hidden] of [[false, false, true], [false, true, false], [true, true, true]]) {
    const { document, requests } = await setup(t, { managed: true, developer, deleteAllowed })
    document.querySelector('#apps button[data-key]').click()
    const button = document.getElementById('delete-record')
    assert.equal(button.hidden, hidden)
    button.click()
    await settle()
    assert.deepEqual(requests.filter(r => r.method === 'DELETE').map(r => r.body), hidden ? [] : [{ confirm: 'sample' }])
  }
})

test('admin opens the shared revision snapshot without scheduling a refresh', async t => {
  const { document, requests } = await setup(t, { managed: true })
  const button = document.querySelector('#apps button[aria-label="Sample 리비전"]')
  assert.ok(button?.querySelector('svg'))
  button.click()
  await settle()
  assert.match(document.querySelector('#apps').textContent, /sample--a/)
  assert.deepEqual(requests.filter(r => r.path.includes('/revisions')).map(r => [r.method, r.path]),
    [['GET', '/gw/api/dev/apps/sample/revisions']])
})

async function openInventory(t, developer = false) {
  const snapshot = { status: 'ready', cleanupEnabled: true, observedAt: '2026-12-20T00:00:00Z', items: [
    { name: 'sample--a', roles: ['STAGE'], active: true, protectedReason: '현재 STAGE', canDeactivate: false },
    { name: 'sample--b', roles: [], active: true, canDeactivate: true, eligibleAt: '2026-12-21T00:00:00Z' },
    { name: 'sample--c', roles: [], active: true, canDeactivate: true },
    { name: 'sample--d', roles: [], active: false, canDeactivate: false },
  ] }
  const result = await setup(t, { managed: true, developer, snapshot })
  const { document } = result
  const list = document.getElementById('apps')
  const toggle = list.querySelector('[title="리비전"]')
  toggle.click()
  await settle()
  return { ...result, snapshot, panel: toggle.closest('tr').nextElementSibling }
}

test('developers see protection and earliest cleanup time with inactive revisions collapsed and no cleanup controls', async t => {
  const { panel } = await openInventory(t, true)
  assert.match(panel.textContent, /현재 STAGE.*sample--b.*2026-12-21T00:00:00Z/s)
  const inactive = panel.querySelector('details')
  assert.equal(inactive.open, false)
  assert.match(inactive.textContent, /sample--d/)
  assert.doesNotMatch(inactive.textContent, /sample--b/)
  assert.deepEqual([...panel.querySelectorAll('button')].map(b => b.textContent), ['새로고침'])
})

for (const bulk of [false, true]) test(`admin confirms only ${bulk ? 'all eligible revisions' : 'one revision'} before deactivation`, async t => {
  const { panel, window, requests, document } = await openInventory(t)
  const buttons = [...panel.querySelectorAll('button')]
  const singles = buttons.filter(b => b.textContent === '비활성화')
  assert.equal(singles.length, 2)
  const action = bulk ? buttons.find(b => b.textContent.includes('일괄 비활성화')) : singles[1]
  const revisions = bulk ? ['sample--b', 'sample--c'] : ['sample--c']
  const prompts = []
  window.confirm = text => prompts.push(text) === 2
  action.click()
  assert.equal(requests.some(r => r.method === 'POST'), false)
  window.setTimeout = callback => queueMicrotask(callback)
  action.click()
  await settle()
  assert.equal(prompts.length, 2)
  for (const text of prompts) assert.deepEqual(text.match(/sample--\w+/g), revisions)
  const posts = requests.filter(r => r.method === 'POST')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].path, '/gw/api/apps/sample/deactivate')
  assert.equal(posts[0].headers['If-Match'], '"app-1"')
  assert.deepEqual(posts[0].body, { revisions })
  assert.ok(requests.some(r => r.path === '/gw/api/apps/sample/operations/sample.job'))
  assert.match(document.getElementById('message').textContent, /비활성화 완료/)
  assert.equal(requests.filter(r => r.path.endsWith('/revisions')).length, 2)
})

test('a stale cleanup confirmation reloads the app without retrying the POST', async t => {
  const { panel, window, requests, app } = await openInventory(t)
  const fetch = window.fetch
  let posts = 0
  app.etag = '"app-2"'
  window.fetch = (path, options) => {
    if (path.endsWith('/deactivate')) {
      posts++
      return Response.json({ code: 'RECORD_MODIFIED' }, { status: 412 })
    }
    return fetch(path, options)
  }
  const before = requests.length
  ;[...panel.querySelectorAll('button')].find(b => b.textContent === '비활성화').click()
  await settle()
  assert.equal(posts, 1)
  assert.ok(requests.slice(before).some(r => r.path === '/gw/api/apps/sample'))
  assert.equal(panel.isConnected, false)
})

test('admin cannot reuse cleanup controls during or after an unsafe inventory refresh', async t => {
  const { panel, snapshot } = await openInventory(t)
  const refresh = panel.querySelector('button')
  for (const [status, cleanupEnabled] of [['ready', false], ['stale', true], ['mismatch', true], ['blocked', true]]) {
    Object.assign(snapshot, { status, cleanupEnabled })
    refresh.click()
    assert.equal(panel.querySelectorAll('button').length, 1)
    await settle()
    assert.equal(panel.querySelectorAll('button').length, 1)
  }
})

test('failed deactivation invalidates the old list and reports the operation without resubmitting', async t => {
  const { panel, snapshot, window, document, requests } = await openInventory(t)
  const fetch = window.fetch
  window.fetch = (path, options) => path.endsWith('/operations/sample.job')
    ? Response.json({ operation: 'deactivate', status: 'failed', error: 'REVISION_MISMATCH' })
    : fetch(path, options)
  window.setTimeout = callback => queueMicrotask(callback)
  snapshot.status = 'stale'
  const action = [...panel.querySelectorAll('button')].find(b => b.textContent === '비활성화')
  action.click()
  await settle()
  assert.match(document.getElementById('message').textContent, /비활성화 실패.*REVISION_MISMATCH/)
  assert.match(panel.textContent, /이전 목록/)
  assert.equal(panel.querySelectorAll('button').length, 1)
  assert.equal(requests.filter(r => r.method === 'POST').length, 1)
})

test('first approval selects production members independently and supports disabled publication', async t => {
  const { document, window, requests } = await setup(t, { managed: true })
  const dialog = document.getElementById('promote-dialog')
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false }
  const approve = document.querySelector('#apps [aria-label="Sample 승인"]')
  assert.ok(approve?.querySelector('svg'))
  approve.click()
  await settle()
  document.getElementById('promote-access').value = 'members'
  document.getElementById('promote-access').dispatchEvent(new window.Event('change'))
  await settle()
  document.getElementById('promote-cancel').click()
  assert.equal(requests.filter(r => r.path.endsWith('/promote')).length, 0)
  approve.click()
  await settle()
  assert.equal(document.getElementById('promote-form').checkValidity(), true)
  document.getElementById('promote-access').value = 'members'
  document.getElementById('promote-access').dispatchEvent(new window.Event('change'))
  await settle()
  const members = document.getElementById('promote-members')
  assert.equal(members.selectedOptions.length, 0)
  members.value = bob.upn
  document.getElementById('promote-enabled').checked = false
  document.getElementById('promote-form').dispatchEvent(new window.Event('submit', { cancelable: true }))
  await settle()
  assert.deepEqual(requests.filter(r => r.path.endsWith('/promote')).map(r => r.body),
    [{ revision: 'sample--a', access: 'members', members: [bob.upn], enabled: false }])
})

test('developer edit column opens the app preview in a separate tab without publishing', async t => {
  const { document } = await setup(t, { developer: true })
  const link = document.querySelector('#apps .row-actions a[title="미리보기"]')
  assert.ok(link)
  assert.equal(link.getAttribute('href'), '/app/sample/')
  assert.equal(link.target, '_blank')
  assert.ok(link.relList.contains('noopener'))
  assert.equal(link.getAttribute('aria-label'), 'Sample 미리보기')
})

test('administrator directory tab follows API catalog and supports registering and deleting verified pairs', async t => {
  const { document, window, requests } = await setup(t)
  const tabs = [...document.querySelectorAll('.section-tabs button')].map(button => button.textContent)
  assert.deepEqual(tabs.slice(-2), ['API 카탈로그', '멤버 디렉터리'])
  document.getElementById('members-tab').click()
  await settle()
  assert.equal(document.getElementById('members-list').hidden, false)
  document.getElementById('directory-add').click()
  const form = document.getElementById('directory-editor')
  form.elements.namedItem('upn').value = 'new@example.org'
  form.elements.namedItem('oid').value = ann.oid
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  assert.ok(requests.some(request => request.method === 'POST' && request.path === '/gw/api/member-directory' && request.body.upn === 'new@example.org'))
  const edit = document.querySelector(`#members button[data-oid="${ann.oid}"]`)
  edit.click()
  assert.equal(form.elements.namedItem('oid').readOnly, true)
  document.getElementById('directory-delete').click()
  await settle()
  assert.ok(requests.some(request => request.method === 'DELETE' && request.path.endsWith(ann.oid)))
  assert.equal(document.activeElement.id, 'directory-add')
})

for (const developer of [false, true]) test(`${developer ? 'developer' : 'administrator'} adds directory members with + and removes UPN lines with x before saving`, async t => {
  const { document, window, requests, app } = await setup(t, { developer })
  document.querySelector('#apps button[data-key="sample"]').click()
  assert.equal(document.querySelector('textarea[name="members"]'), null)
  document.getElementById('member-add').click()
  await settle()
  const option = document.querySelector('#member-options button[data-upn="bob@example.org"]')
  assert.ok(option)
  option.click()
  assert.ok(document.querySelector('[data-member-upn="bob@example.org"]'))
  document.getElementById('member-add').click()
  await settle()
  assert.equal(document.querySelector('#member-options button[data-upn="bob@example.org"]'), null)
  if (developer) assert.equal(document.querySelector(`button[data-remove-upn="${ann.username}"]`).disabled, true)
  const form = document.getElementById('editor')
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  assert.deepEqual(app.members, [ann.username, bob.upn])
  assert.ok(requests.some(request => request.method === 'PUT' && request.body?.members.includes(bob.upn)))
  document.querySelector('#apps button[data-key="sample"]').click()
  document.querySelector('button[data-remove-upn="bob@example.org"]').click()
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  assert.deepEqual(app.members, [ann.username])
})

test('directory lookup failure preserves existing members and provides retry without free-text additions', async t => {
  const { document } = await setup(t, { developer: true, failOptions: true })
  document.querySelector('#apps button[data-key="sample"]').click()
  document.getElementById('member-add').click()
  await settle()
  assert.ok(document.querySelector(`[data-member-upn="${ann.username}"]`))
  assert.equal(document.getElementById('member-retry').hidden, false)
  assert.equal(document.querySelector('#member-options button[data-upn]'), null)
})

test('reloading directory never restores stale options while pending or after failure', async t => {
  let calls = 0
  let finishReload
  const { document, window } = await setup(t, { optionsResponse: () => {
    if (++calls === 1) return Response.json({ members: [{ upn: bob.upn }] })
    return new Promise(resolve => { finishReload = resolve })
  } })
  document.querySelector('#apps button[data-key="sample"]').click()
  const add = document.getElementById('member-add')
  add.click()
  await settle()
  assert.ok(document.querySelector('#member-options button[data-upn]'))
  add.click()
  add.click()
  await settle()
  const search = document.getElementById('member-search')
  search.value = 'bob'
  search.dispatchEvent(new window.Event('input', { bubbles: true }))
  assert.equal(document.querySelector('#member-options button[data-upn]'), null)
  finishReload(Response.json({ code: 'REGISTRY_UNAVAILABLE' }, { status: 503 }))
  await settle()
  assert.equal(document.querySelector('#member-options button[data-upn]'), null)
  assert.equal(document.getElementById('member-retry').hidden, false)
})
