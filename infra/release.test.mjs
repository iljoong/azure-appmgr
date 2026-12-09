import assert from 'node:assert/strict'
import test from 'node:test'

const releaseFile = new URL('./release.mjs', import.meta.url)

const config = {
  group: 'app-rg', environment: 'existing-env', app: 'dashboard',
  registry: 'registry', sha: 'a'.repeat(40), runId: '42', attempt: '1',
}
const oldRevision = 'dashboard--previous'
const newRevision = 'dashboard--raaaaaaaaaaaa-42-1'
const environmentId = '/subscriptions/sub/resourceGroups/app-rg/providers/Microsoft.App/managedEnvironments/existing-env'
const appId = '/subscriptions/sub/resourceGroups/app-rg/providers/Microsoft.App/containerApps/dashboard'
const digest = `sha256:${'b'.repeat(64)}`
const releaseId = `${'a'.repeat(40)}-42-1`

function fixture({ traffic, revision, smokeError, appEnvironmentId = environmentId, switchError, ignoreSwitch } = {}) {
  const writes = []
  let routing = traffic ?? [{ revisionName: oldRevision, weight: 100 }]
  let smokeCalls = 0
  const az = async (...args) => {
    const command = args.slice(0, 3).join(' ')
    if (command === 'containerapp env show') return { id: environmentId }
    if (command === 'containerapp show --resource-group') return {
      id: appId,
      properties: {
        environmentId: appEnvironmentId,
        configuration: {
          activeRevisionsMode: 'Multiple',
          ingress: { fqdn: 'dashboard.example', traffic: routing },
        },
        template: { containers: [{ name: 'dashboard' }] },
      },
    }
    if (command === 'acr show --name') return { loginServer: 'registry.example' }
    if (command === 'acr repository show') return { digest }
    if (command === 'containerapp revision list') return [{
      name: newRevision,
      properties: revision ?? { active: true, healthState: 'Healthy', runningState: 'Running', provisioningState: 'Provisioned' },
    }]
    if (command === 'containerapp update --resource-group') {
      writes.push(['update', args[args.indexOf('--image') + 1], args.includes('--no-wait')])
      return
    }
    if (command === 'rest --method patch') {
      assert.equal(args[args.indexOf('--url') + 1], `${appId}?api-version=2025-01-01`)
      const { properties: patch } = JSON.parse(args[args.indexOf('--body') + 1])
      const replacement = patch.configuration.ingress.traffic
      writes.push(replacement.map(({ revisionName, weight }) => `${revisionName}=${weight}`))
      if (!ignoreSwitch || replacement[0].revisionName !== newRevision) routing = replacement
      if (switchError && writes.at(-1)[0] === `${newRevision}=100`) throw switchError
      return
    }
    assert.fail(`Unexpected Azure command: ${args.join(' ')}`)
  }
  const publish = async (server, taggedImage) => writes.push(['push', server, taggedImage])
  const smoke = async (url, configured, expectedRelease) => {
    smokeCalls++
    assert.equal(url, 'https://dashboard.example')
    assert.equal(configured, true)
    assert.equal(expectedRelease, releaseId)
    if (smokeError) throw smokeError
  }
  return { writes, ports: { az, publish, smoke, wait: async () => {} }, smokeCalls: () => smokeCalls }
}

test('a healthy revision is deployed by digest before it receives traffic', async () => {
  const { release } = await import(releaseFile)
  const { writes, ports } = fixture()
  const result = await release(config, ports)
  assert.deepEqual(writes, [
    ['push', 'registry.example', `registry.example/dashboard:${'a'.repeat(40)}-42-1`],
    ['update', `registry.example/dashboard@${digest}`, true],
    [`${newRevision}=100`],
  ])
  assert.deepEqual(result, { revision: newRevision, previous: [`${oldRevision}=100`], image: `registry.example/dashboard@${digest}` })
})

test('an unhealthy revision never receives production traffic', async () => {
  const { release } = await import(releaseFile)
  const { writes, ports } = fixture({ revision: { healthState: 'Unhealthy', runningState: 'Failed' } })
  await assert.rejects(release(config, ports), /did not become ready/)
  assert.equal(writes.length, 2)
})

test('a failed smoke check restores every previous traffic weight', async () => {
  const { release } = await import(releaseFile)
  const { writes, ports } = fixture({
    traffic: [{ revisionName: oldRevision, weight: 70 }, { revisionName: 'dashboard--other', weight: 30 }],
    smokeError: new Error('smoke failed'),
  })
  await assert.rejects(release(config, ports), /previous traffic restored/)
  assert.deepEqual(writes.slice(-2), [[`${newRevision}=100`], [`${oldRevision}=70`, 'dashboard--other=30']])
})

test('a failed traffic switch is treated as possibly applied and restored', async () => {
  const { release } = await import(releaseFile)
  const { writes, ports } = fixture({ switchError: new Error('Azure response lost') })
  await assert.rejects(release(config, ports), /previous traffic restored/)
  assert.deepEqual(writes.slice(-2), [[`${newRevision}=100`], [`${oldRevision}=100`]])
})

test('a switch must take effect in Azure before accepting public smoke results', async () => {
  const { release } = await import(releaseFile)
  const { writes, ports, smokeCalls } = fixture({ ignoreSwitch: true })
  await assert.rejects(release(config, ports), /previous traffic restored:.*not confirmed/)
  assert.equal(smokeCalls(), 0)
  assert.deepEqual(writes.slice(-2), [[`${newRevision}=100`], [`${oldRevision}=100`]])
})

test('latest-revision routing is rejected before pushing an image', async () => {
  const { release } = await import(releaseFile)
  const { writes, ports } = fixture({ traffic: [{ latestRevision: true, weight: 100 }] })
  await assert.rejects(release(config, ports), /pinned revision traffic/)
  assert.deepEqual(writes, [])
})

test('an app in a different environment is rejected before pushing an image', async () => {
  const { release } = await import(releaseFile)
  const { writes, ports } = fixture({ appEnvironmentId: `${environmentId}-other` })
  await assert.rejects(release(config, ports), /expected ACA environment/)
  assert.deepEqual(writes, [])
})

test('selectTarget picks the gateway app and gateway smoke', async () => {
  const { selectTarget } = await import('./release.mjs')
  const { smoke: gatewaySmoke } = await import('../gateway/smoke.mjs')
  const target = selectTarget({ RELEASE_TARGET: 'gateway', GATEWAY_APP_NAME: 'gw', DASHBOARD_APP_NAME: 'dash', TODOS_APP_NAME: 'td' })
  assert.equal(target.app, 'gw')
  assert.equal(target.smoke, gatewaySmoke)
})

for (const [name, variable] of [['dashboard', 'DASHBOARD_APP_NAME'], ['todos', 'TODOS_APP_NAME']]) {
  test(`selectTarget maps ${name} to its app and skips the internal HTTP smoke`, async () => {
    const { selectTarget } = await import('./release.mjs')
    const { smoke: gatewaySmoke } = await import('../gateway/smoke.mjs')
    const target = selectTarget({ RELEASE_TARGET: name, [variable]: `app-${name}`, GATEWAY_APP_NAME: 'gw' })
    assert.equal(target.app, `app-${name}`)
    assert.notEqual(target.smoke, gatewaySmoke)
    await target.smoke('https://unreachable.invalid', true, 'id')
  })
}

test('selectTarget rejects unknown or missing targets', async () => {
  const { selectTarget } = await import('./release.mjs')
  const message = /^Error: RELEASE_TARGET must be gateway, dashboard or todos\.$/
  for (const env of [{ RELEASE_TARGET: 'dashboard1' }, { RELEASE_TARGET: 'other' }, {}]) {
    assert.throws(() => selectTarget(env), (error) => message.test(String(error)))
  }
})
