import test from 'node:test'
import assert from 'node:assert/strict'
import { preflight } from '../preflight.mjs'
import { bootstrap } from '../../infra/bootstrap/server.mjs'
import { once } from 'node:events'
import { verifySite } from '../azure.mjs'

const app = 'probe-0123456789ab'
const id = `/subscriptions/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/resourceGroups/test/providers/Microsoft.App/containerApps/${app}`
test('bootstrap serves both paths and the actual revision marker', async t => {
  const server = bootstrap(`${app}--a`).listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  for (const path of [app, `${app}-stage`]) await verifySite(base, path)
  assert.equal(await (await fetch(`${base}/__revision`)).text(), `${app}--a`)
})

test('probe never mutates without explicit matching disposable identity and stops at ignored conditions', async () => {
  const calls = []
  let accepted, tag, version = 1, wrong = false
  const request = async (method, headers, body) => {
    if (method !== 'GET') {
      calls.push(method)
      if (method === 'PATCH' && headers['If-Match'] === `"${version}"`) { version++; return 200 }
      return accepted === method ? 200 : 412
    }
    return { id, etag: `"${version}"`, tags: { 'appmgr-disposable': tag, 'appmgr-probe': version > 1 ? 'checked' : '' },
      properties: { provisioningState: 'Succeeded', configuration: { activeRevisionsMode: 'Multiple',
        ingress: { external: false, targetPort: 8080, fqdn: `${app}.internal.test.azurecontainerapps.io`,
          traffic: ['prod', 'stage'].map((label, i) => ({ revisionName: `${app}--${label}`, label, weight: i ? 0 : 100 })) } } } }
  }
  const options = { id, request, read: async host => wrong ? 'wrong' : `${app}--${host.includes('---stage.') ? 'stage' : 'prod'}` }
  await assert.rejects(preflight({ ...options, confirm: id }))
  tag = app
  wrong = true
  await assert.rejects(preflight({ ...options, confirm: id }))
  wrong = false
  await preflight(options)
  assert.deepEqual(calls, [])
  accepted = 'PUT'
  await assert.rejects(preflight({ ...options, confirm: id }), /PUT/)
  assert.deepEqual(calls, ['PUT'])
  accepted = undefined
  calls.length = 0
  await preflight({ ...options, confirm: id })
  assert.deepEqual(calls, ['PUT', 'PATCH', 'PATCH', 'DELETE'])
  for (const method of ['PATCH', 'DELETE']) {
    accepted = method
    version = 1
    calls.length = 0
    await assert.rejects(preflight({ ...options, confirm: id }), new RegExp(`${method}_NOT_REJECTED`))
    assert.equal(calls.at(-1), method)
  }
})
