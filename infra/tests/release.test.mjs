import assert from 'node:assert/strict'
import test from 'node:test'

const releaseFile = new URL('../release.mjs', import.meta.url)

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

const mode = value => ({ name: 'ENTRA_CLIENT_AUTH_MODE', value })
const identity = { name: 'AZURE_CLIENT_ID', value: '11111111-1111-4111-8111-111111111111' }
const secret = { name: 'ENTRA_CLIENT_SECRET', secretRef: 'entra-client-secret' }

function fixture({ env = [mode('fic'), identity], traffic, revision, smokeError, appEnvironmentId = environmentId, switchError, ignoreSwitch } = {}) {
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
        template: { containers: [{ name: 'dashboard', env }] },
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

test('image CD refuses ambiguous or incomplete authentication before publishing', async () => {
  const { release } = await import(releaseFile)
  for (const env of [[identity, secret], [mode('auto')], [mode('fic')], [mode('fic'), identity, secret],
    [mode('fic'), { ...identity, value: 'invalid' }], [mode('secret')], [mode('secret'), { name: secret.name, value: 'private' }],
    [mode('secret'), mode('fic'), identity]]) {
    const { writes, ports } = fixture({ env })
    await assert.rejects(release(config, ports), /gateway\.bicep/)
    assert.deepEqual(writes, [])
  }
})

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

test('a healthy single-replica revision at maximum scale can receive traffic', async () => {
  const { release } = await import(releaseFile)
  const { writes, ports } = fixture({
    revision: { active: true, healthState: 'Healthy', runningState: 'RunningAtMaxScale', provisioningState: 'Provisioned' },
  })
  await release(config, ports)
  assert.deepEqual(writes.at(-1), [`${newRevision}=100`])
})

test('a failed smoke check restores every previous traffic weight', async () => {
  const { release } = await import(releaseFile)
  const { writes, ports } = fixture({
    env: [mode('secret'), identity, secret],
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
