import { execFile } from 'node:child_process'
import { appendFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { smoke as gatewaySmoke } from '../gateway/smoke.mjs'
import { guid } from '../gateway/src/registry/members.mjs'

function requireExplicitAuthentication(env = []) {
  const entries = name => env.filter(entry => entry.name === name)
  const modes = entries('ENTRA_CLIENT_AUTH_MODE')
  const identities = entries('AZURE_CLIENT_ID')
  const secrets = entries('ENTRA_CLIENT_SECRET')
  if (modes.length === 1) {
    if (modes[0].value === 'fic' && identities.length === 1 && guid.test(identities[0].value) && !secrets.length) return
    if (modes[0].value === 'secret' && secrets.length === 1 && secrets[0].secretRef?.trim() && !secrets[0].value) return
  }
  throw new Error('Configure explicit Gateway authentication with infra/gateway.bicep before image CD.')
}

function pinnedWeights(traffic) {
  if (!Array.isArray(traffic) || !traffic.length || traffic.some((entry) =>
    entry.latestRevision || entry.label || !/^[a-z0-9][a-z0-9-]*$/.test(entry.revisionName ?? '')
    || !Number.isInteger(entry.weight) || entry.weight < 0 || entry.weight > 100)
    || new Set(traffic.map((entry) => entry.revisionName)).size !== traffic.length
    || traffic.reduce((total, entry) => total + entry.weight, 0) !== 100) {
    throw new Error('CD requires pinned revision traffic totaling 100% without labels.')
  }
  return traffic.map(({ revisionName, weight }) => `${revisionName}=${weight}`)
}

export async function release({ group, environment, app, registry, sha, runId, attempt }, { az, publish, smoke, wait }) {
  for (const [value, pattern] of [
    [group, /^[a-z0-9_][a-z0-9_.()-]*$/i], [environment, /^[a-z0-9][a-z0-9-]*$/i],
    [app, /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/], [registry, /^[a-z0-9]+$/],
    [sha, /^[a-f0-9]{40}$/], [runId, /^\d+$/], [attempt, /^\d+$/],
  ]) {
    if (typeof value !== 'string' || !pattern.test(value)) throw new Error('Missing or invalid deployment inputs.')
  }
  const target = ['--resource-group', group, '--name', app]
  const readApp = () => az('containerapp', 'show', ...target)
  const expectedEnvironment = await az('containerapp', 'env', 'show', '--resource-group', group, '--name', environment)
  const { id, properties } = await readApp()
  if (!expectedEnvironment.id || (properties.environmentId ?? properties.managedEnvironmentId)?.toLowerCase() !== expectedEnvironment.id.toLowerCase()) {
    throw new Error('App does not belong to the expected ACA environment.')
  }
  const { ingress, activeRevisionsMode } = properties.configuration
  if (!id?.startsWith('/subscriptions/') || activeRevisionsMode !== 'Multiple' || !/^[a-z0-9][a-z0-9.-]+$/i.test(ingress?.fqdn ?? '')
    || properties.template.containers.length !== 1 || properties.template.containers[0].name !== app) {
    throw new Error('CD requires the managed single-container app with HTTPS ingress and multiple revisions.')
  }
  requireExplicitAuthentication(properties.template.containers[0].env)
  const previous = pinnedWeights(ingress.traffic)
  const { loginServer } = await az('acr', 'show', '--name', registry)
  if (!/^[a-z0-9][a-z0-9.-]+$/i.test(loginServer ?? '')) throw new Error('ACR returned an invalid login server.')
  const tag = `${sha}-${runId}-${attempt}`
  const suffix = `r${sha.slice(0, 12)}-${runId}-${attempt}`
  const revision = `${app}--${suffix}`
  if (revision.length > 64) throw new Error('Generated ACA revision name is too long.')
  const repository = `${loginServer}/${app}`
  await publish(loginServer, `${repository}:${tag}`)
  const { digest } = await az('acr', 'repository', 'show', '--name', registry, '--image', `${app}:${tag}`)
  if (!/^sha256:[a-f0-9]{64}$/.test(digest ?? '')) throw new Error('ACR did not return a valid image digest.')
  const image = `${repository}@${digest}`
  await az('containerapp', 'update', ...target, '--container-name', app, '--image', image, '--revision-suffix', suffix, '--no-wait')

  let ready = false
  for (let poll = 0; poll < 48; poll++) {
    const revisions = await az('containerapp', 'revision', 'list', ...target)
    const state = revisions.find(({ name }) => name === revision)?.properties
    if (state?.active && state.healthState === 'Healthy' && state.provisioningState === 'Provisioned'
      && ['Running', 'RunningAtMaxScale'].includes(state.runningState)) {
      ready = true
      break
    }
    if (state?.provisioningState === 'Failed' || state?.runningState === 'Failed') break
    await wait(5000)
  }
  if (!ready) throw new Error(`Revision ${revision} did not become ready; traffic was not switched.`)

  const setTraffic = async (weights) => {
    const traffic = weights.map((entry) => {
      const [revisionName, weight] = entry.split('=')
      return { revisionName, weight: Number(weight) }
    })
    // Merge Patch replaces the array; the traffic CLI merges entries, retaining old routes.
    await az('rest', '--method', 'patch', '--url', `${id}?api-version=2025-01-01`,
      '--body', JSON.stringify({ properties: { configuration: { ingress: { traffic } } } }))
    const expected = [...weights].sort().join(' ')
    for (let poll = 0; poll < 12; poll++) {
      const observed = (await readApp()).properties.configuration.ingress.traffic
      if (observed?.every(({ latestRevision, label }) => !latestRevision && !label)
        && observed.map(({ revisionName, weight }) => `${revisionName}=${weight}`).sort().join(' ') === expected) return
      await wait(5000)
    }
    throw new Error('New traffic configuration was not confirmed by Azure.')
  }
  console.log(`Switching ${revision} to 100%; previous routing: ${previous.join(' ')}.`)
  try {
    await setTraffic([`${revision}=100`])
    for (let retry = 0; ; retry++) {
      try {
        await smoke(`https://${ingress.fqdn}`, true, tag)
        break
      } catch (error) {
        if (retry === 4) throw error
        await wait(5000)
      }
    }
  } catch (error) {
    try {
      await setTraffic(previous)
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], `Release failed and automatic rollback failed. Restore manually: ${previous.join(' ')}`)
    }
    throw new Error(`Release failed; previous traffic restored: ${error.message}`, { cause: error })
  }
  return { revision, previous, image }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const exec = promisify(execFile)
  const run = async (program, ...args) =>
    (await exec(program, args, { timeout: 300_000, maxBuffer: 8 * 1024 * 1024 })).stdout
  const az = async (...args) => {
    const output = (await run('az', ...args, '--only-show-errors', '--output', 'json')).trim()
    return output ? JSON.parse(output) : undefined
  }
  const env = process.env
  const deployed = await release({
    group: env.RESOURCE_GROUP_NAME,
    environment: env.ACA_ENVIRONMENT_NAME,
    app: env.GATEWAY_APP_NAME,
    registry: env.CONTAINER_REGISTRY_NAME,
    sha: env.GITHUB_SHA,
    runId: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
  }, {
    az,
    async publish(_loginServer, taggedImage) {
      await run('az', 'acr', 'login', '--name', env.CONTAINER_REGISTRY_NAME, '--only-show-errors')
      await run('docker', 'tag', 'aca-release:local', taggedImage)
      await run('docker', 'push', taggedImage)
    },
    smoke: gatewaySmoke,
    wait: delay,
  })
  const result = `Commit: ${env.GITHUB_SHA}\n\nImage: ${deployed.image}\n\nRevision: ${deployed.revision}\n\nPrevious routing: ${deployed.previous.join(' ')}\n`
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `App manager released from commit ${env.GITHUB_SHA}.\n`)
  console.log(result)
}
