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

function probe() {
  const resource = { id, tags: { 'appmgr-disposable': app, owner: 'test' },
      properties: { provisioningState: 'Succeeded', configuration: { activeRevisionsMode: 'Multiple',
        ingress: { external: false, targetPort: 8080, fqdn: `${app}.internal.test.azurecontainerapps.io`,
          traffic: ['prod', 'stage'].map((label, i) => ({ revisionName: `${app}--${label}`, label, weight: i ? 0 : 100 })) } } } }
  const calls = []
  const request = async (method, headers, body) => {
    calls.push({ method, headers, body })
    if (method === 'GET') return structuredClone(resource)
    if (method === 'PATCH') resource.tags = body.tags
    return 200
  }
  const read = async host => `${app}--${host.includes('---stage.') ? 'stage' : 'prod'}`
  return { resource, calls, options: { id, request, read, pause: async () => {} } }
}

test('an accepted asynchronous tag update settles before the next write', async () => {
  const { options, calls } = probe()
  let pending = false
  const request = async (...args) => {
    const result = await options.request(...args)
    if (args[0] === 'PATCH') {
      assert.equal(pending, false)
      pending = true
      return 202
    }
    if (pending) {
      result.properties.provisioningState = 'InProgress'
      pending = false
    }
    return result
  }
  assert.equal(await preflight({ ...options, request, confirm: id }), 'TAGS_OK')
  assert.equal(calls.filter(c => c.method === 'PATCH').length, 2)
})

test('reads internal labels without an ETag and requires matching disposable identity before writing', async () => {
  const { options, resource, calls } = probe()
  assert.equal(await preflight(options), 'READ_ONLY_OK')
  await assert.rejects(preflight({ ...options, confirm: 'other' }), /INVALID_PROBE/)
  await assert.rejects(preflight({ ...options, confirm: id, read: async () => 'wrong' }), /LABEL_MISMATCH/)
  resource.tags['appmgr-operation'] = 'deployment/revision'
  await assert.rejects(preflight({ ...options, confirm: id }), /UNSAFE_PROBE/)
  delete resource.tags['appmgr-operation']
  delete resource.tags['appmgr-disposable']
  await assert.rejects(preflight({ ...options, confirm: id }), /UNSAFE_PROBE/)
  assert.ok(calls.every(c => c.method === 'GET'))
})

test('confirmed probe only patches tags and verifies both marker and restoration', async () => {
  const { options, calls, resource } = probe()
  const original = structuredClone(resource.tags)
  assert.equal(await preflight({ ...options, confirm: id }), 'TAGS_OK')
  const writes = calls.filter(c => c.method !== 'GET')
  assert.deepEqual(writes.map(c => c.method), ['PATCH', 'PATCH'])
  assert.ok(writes.every(c => !c.headers?.['If-Match']))
  assert.ok(writes[0].body.tags['appmgr-probe'])
  assert.deepEqual(writes[0].body, { tags: { ...original, 'appmgr-probe': writes[0].body.tags['appmgr-probe'] } })
  assert.deepEqual(writes[1].body, { tags: original })
  assert.equal(calls.at(-1).method, 'GET')
})

test('stops before writing or restoring if ownership, tags or configuration change', async () => {
  for (const [after, change] of [
    [0, r => { r.tags['appmgr-managed'] = 'true' }],
    [0, r => { r.tags.owner = 'other' }],
    [1, r => { r.properties.configuration.ingress.transport = 'http2' }],
    [1, r => { r.tags.owner = 'other' }],
    [2, r => { r.tags['appmgr-probe'] = 'unrestored' }],
  ]) {
    const { options, resource, calls } = probe()
    const read = async host => {
      if (calls.filter(c => c.method === 'PATCH').length === after) change(resource)
      return options.read(host)
    }
    await assert.rejects(preflight({ ...options, read, confirm: id }), /TARGET_CHANGED|UNSAFE_PROBE/)
    assert.equal(calls.filter(c => c.method !== 'GET').length, after)
  }
})

test('lost or unconfirmed patch never triggers another write', async () => {
  for (const status of [undefined, 202, 500]) {
    const { options } = probe()
    let writes = 0
    const request = async method => {
      if (method === 'GET') return options.request(method)
      writes++
      if (!status) throw new Error('lost response')
      return status
    }
    await assert.rejects(preflight({ ...options, request, confirm: id }))
    assert.equal(writes, 1)
  }
})
