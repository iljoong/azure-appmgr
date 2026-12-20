import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { adminPage } from './admin-page.mjs'
import { developerPage } from './developer-page.mjs'

const ann = { username: 'ann@example.org', oid: '11111111-1111-1111-1111-111111111111', roles: ['Gateway.Developer'] }
const bob = { upn: 'bob@example.org', oid: '22222222-2222-2222-2222-222222222222' }
const settle = async () => { await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)) }

async function setup(t, { developer = false, failOptions = false, optionsResponse, managed = false } = {}) {
  const user = { ...ann, roles: developer ? ann.roles : ['Gateway.Admin'] }
  const html = developer ? developerPage(user) : adminPage(user)
  const dom = new JSDOM(html, { url: 'http://localhost:8080/gw/admin', runScripts: 'outside-only' })
  t.after(() => dom.window.close())
  const { window } = dom
  window.confirm = () => true
  window.CSS = { escape: value => value }
  const app = { app: 'sample', displayName: 'Sample', description: '', members: [ann.username], apis: [], access: 'members', stage: developer ? 'dev' : 'live', enabled: true, etag: '"app-1"' }
  if (managed) Object.assign(app, { managed, stage: 'dev', previewPath: '/app/sample-stage/', revisions: { stageRevision: 'sample--a', allowed: true } })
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
    if (path.endsWith('/apps')) return Response.json([app])
    if (path.endsWith('/revisions')) return Response.json({ status: 'stale', observedAt: '2026-12-19', items: [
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

test('developer inventory expands with stale rows and keeps the preview after saving', async t => {
  const { document, window, requests } = await setup(t, { managed: true, developer: true })
  const button = [...document.querySelectorAll('#apps button')].find(b => b.textContent === '리비전')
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

test('admin opens the shared revision snapshot without scheduling a refresh', async t => {
  const { document, requests } = await setup(t, { managed: true })
  document.getElementById('dev-apps-tab').click()
  const button = [...document.querySelectorAll('#dev-apps button')].find(b => b.textContent === '리비전')
  assert.ok(button)
  button.click()
  await settle()
  assert.match(document.querySelector('#dev-apps').textContent, /sample--a/)
  assert.deepEqual(requests.filter(r => r.path.includes('/revisions')).map(r => [r.method, r.path]),
    [['GET', '/gw/api/dev/apps/sample/revisions']])
})

test('first approval selects production members independently and supports disabled publication', async t => {
  const { document, window, requests } = await setup(t, { managed: true })
  const dialog = document.getElementById('promote-dialog')
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false }
  document.getElementById('dev-apps-tab').click()
  const approve = [...document.querySelectorAll('#dev-apps button')].find(b => b.textContent === '승인')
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
