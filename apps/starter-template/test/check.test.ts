// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { expect, test } from 'vitest'
import { checkSources } from '../scripts/check.mjs'

const rulesFor = (path: string, text: string) => checkSources([{ path, text }]).map(v => v.rule)

test.each([
  ['no-msal', `import x from '@azure/msal-browser'`],
  ['no-authorization-header', `const h = { 'Authorization': 'x' }`],
  ['no-authorization-header', `init.headers.set('authorization', v)`],
  ['no-authorization-header', `const h = { Authorization: token }`],
  ['no-authorization-header', `new Headers([['Authorization', t]])`],
  ['no-azure-identity', `import { x } from '@azure/identity'`],
  ['no-xhr', `const r = new XMLHttpRequest()`],
  ['no-app-base-path', `apiFetch('/app/sample/api/example-api/v1/items')`],
  ['no-bearer', 'const v = `Bearer ${t}`'],
  ['no-token-storage', `localStorage.setItem('my-token', v)`],
  ['no-token-storage', `const k = 'access_token'`],
  ['no-cookie', `document.cookie = 'a=b'`],
  ['relative-api-path', `fetch('/users')`],
  ['relative-api-path', `const u = '/api/rows'`],
  ['no-direct-fetch', `await fetch(url)`],
])('flags %s', (rule, text) => expect(rulesFor('src/app.ts', text)).toContain(rule))

test('allows apiFetch with a relative api path', () =>
  expect(rulesFor('src/app.ts', `apiFetch('api/example-api/v1/items')`)).toEqual([]))

test('allows OpenAPI type indexes like paths[\'/api/rows\']', () =>
  expect(rulesFor('src/api/x.ts', `type R = paths['/api/rows']['post']`)).toEqual([]))

test('allows fetch inside src/gateway', () =>
  expect(rulesFor('src/gateway/session.ts', `fetch('/auth/me')`)).toEqual([]))

test('SDK adapters may use the shared transport but not supply credentials', () => {
  const path = 'src/gateway/openai.ts'
  expect(rulesFor(path, `new OpenAI({ ...createGatewayTransport('openai'), apiKey: 'gateway-managed' })`)).toEqual([])
  expect(rulesFor(path, `headers.set('Authorization', value)`)).toContain('no-authorization-header')
})

test('normalizes Windows separators for src/gateway', () =>
  expect(rulesFor('src\\gateway\\session.ts', `fetch('/auth/me')`)).toEqual([]))

test('reports 1-based line numbers', () =>
  expect(checkSources([{ path: 'src/a.ts', text: 'ok\n\ndocument.cookie' }])).toEqual([
    { path: 'src/a.ts', line: 3, rule: 'no-cookie' },
  ]))

test('CLI passes on the current repository', () => {
  const r = spawnSync(process.execPath, ['scripts/check.mjs'], { encoding: 'utf8' })
  expect(r.stdout + r.stderr).toBe('')
  expect(r.status).toBe(0)
})
