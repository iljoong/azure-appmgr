import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
export const terminal = new Set(['succeeded', 'failed', 'needsOperator', 'expired'])
export const fail = code => Object.assign(new Error(code), { safeCode: code })
const requireThat = (ok, code) => { if (!ok) throw fail(code) }
export const validDigest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
export const validId = id => typeof id === 'string' &&
  /^[a-z0-9][a-z0-9-]{1,30}\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)

export function resultDigest(result, { run, tag = run, app, registry, published }) {
  const outputs = result?.outputImages?.filter(i => i.registry === registry && i.repository === app && i.tag === tag)
  requireThat(result?.status === 'Succeeded' && result.runId === run && outputs?.length === 1 &&
    validDigest(published) && outputs[0].digest === published, 'IMAGE_MISMATCH')
  return published
}

const revisionFor = (app, name) => typeof name === 'string' && name.startsWith(`${app}--`) && /^[a-z0-9][a-z0-9-]*$/.test(name.slice(app.length + 2))
const concrete = value => typeof value === 'string' && value.length && !/[\s*]/.test(value)
const trafficFor = (base, prod, stage) => [
  { revisionName: prod ?? base, weight: 100, ...(prod && { label: 'prod' }) },
  ...(stage && stage !== prod ? [{ revisionName: stage, weight: 0, label: 'stage' }] : []),
]
const sameTraffic = (actual, desired) => Array.isArray(actual) && actual.length === desired.length && desired.every(want =>
  actual.some(t => (t.latestRevision == null || t.latestRevision === false) && t.weight === want.weight &&
    t.revisionName === want.revisionName && (t.label ?? undefined) === want.label))

export function matchesRelease(aca, release) {
  const base = release?.prodRevision ?? release?.bootstrapRevision
  return !!base && !!release.stageRevision && release.resourceId === aca.id && release.generation === aca.generation &&
    release.change === aca.change && sameTraffic(aca.traffic, trafficFor(base, release.prodRevision, release.stageRevision))
}

function firstApproval(json) {
  let policy
  try { policy = JSON.parse(json) } catch { throw fail('INVALID_PROMOTION') }
  requireThat(policy && Object.keys(policy).length === 3 && ['all', 'members'].includes(policy.access) &&
    typeof policy.enabled === 'boolean' && Array.isArray(policy.members) && policy.members.every(m =>
      typeof m === 'string' ? m.trim() : typeof m?.oid === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(m.oid) &&
        (m.upn === null || (typeof m.upn === 'string' && /^[^@\s,;]+@[^@\s,;]+$/.test(m.upn))) && Object.keys(m).length === 2), 'INVALID_PROMOTION')
  return policy
}

export function publication({ app, displayName = app, description = '', icon = 'auto', iconColor = 'auto', apis = [] }) {
  return { displayName, description, icon, iconColor, apis: [...apis] }
}

const assetWindow = 600_000
const assetLimit = 8

export function liveAssetHistory(release, now) {
  const history = { prod: [], stage: [] }
  if (release.assetHistory === undefined) return history
  const app = (release.stageRevision ?? release.prodRevision)?.split('--')[0]
  for (const role of Object.keys(history)) {
    const entries = release.assetHistory?.[role]
    requireThat(Array.isArray(entries) && entries.length <= assetLimit, 'INVALID_ASSET_HISTORY')
    for (const entry of entries) {
      requireThat(app && revisionFor(app, entry?.revision) && entry.revision.length <= 64 &&
        Number.isSafeInteger(entry.expiresAt) && entry.expiresAt <= now + assetWindow, 'INVALID_ASSET_HISTORY')
      if (entry.expiresAt > now) history[role].push(entry)
    }
  }
  return history
}

function nextAssetHistory(release, next, now) {
  const history = liveAssetHistory(release, now)
  for (const role of Object.keys(history)) {
    const from = release[`${role}Revision`], to = next[`${role}Revision`]
    history[role] = history[role].filter(({ revision }) => revision !== to && revision !== from)
    if (from && from !== to) history[role].unshift({ revision: from, expiresAt: now + assetWindow })
    // Never silently evict an unexpired bundle during rapid switches.
    requireThat(history[role].length <= assetLimit, 'ASSET_HISTORY_FULL')
  }
  return history
}

function planRelease(record, row, aca, revision) {
  const { app, operation, targetRevision } = record
  const { etag, release = {}, deploymentPolicy, ...development } = row
  const { prodRevision: prod, stageRevision: stage, previousRevision: previous } = release
  const base = aca.traffic?.find(t => t.weight === 100)?.revisionName
  requireThat(!release.resourceId || release.resourceId === aca.id, 'TARGET_CHANGED')
  requireThat(row.stage === 'dev' ? row.staticUpstream == null && !prod && !previous : row.stage === 'live' &&
    [aca.upstream, `${aca.upstream}/`].includes(row.staticUpstream) && release.development && revisionFor(app, prod) && stage, 'UPSTREAM_CONFLICT')
  requireThat(revisionFor(app, base) && (!stage || (revisionFor(app, stage) && validDigest(release.stageDigest) &&
    release.stageUpstream === (stage === prod ? aca.upstream : aca.stageUpstream))) &&
    (!previous || (revisionFor(app, previous) && previous !== prod)) &&
    sameTraffic(aca.traffic, trafficFor(base, prod, stage)), 'UNSAFE_TRAFFIC')
  const next = { ...release, generation: aca.generation, resourceId: aca.id, prodRevision: prod ?? null, previousRevision: previous ?? null,
    development: prod ? release.development : development }
  if (!prod) next.bootstrapRevision = base
  const delta = { release: next }
  const draft = publication(next.development)
  next.change = `${record.deploymentId}/switch`
  if (operation === 'deploy') {
    requireThat(![base, stage, previous].includes(revision), 'REVISION_COLLISION')
    next.stageRevision = revision
    next.stageSettings = draft
    next.reviewedDraft = draft
  } else {
    requireThat(record.requesterAdmin === true && revisionFor(app, targetRevision) && targetRevision !== prod &&
      targetRevision === (operation === 'promote' ? stage : previous), 'INVALID_PROMOTION')
    if (!prod) Object.assign(delta, firstApproval(record.promotionJson), { stage: 'live', staticUpstream: aca.upstream })
    else requireThat(record.promotionJson == null, 'INVALID_PROMOTION')
    const settings = operation === 'promote' ? release.stageSettings : release.previousSettings
    requireThat(settings && (operation !== 'promote' || JSON.stringify(draft) === JSON.stringify(release.reviewedDraft)), 'SETTINGS_CHANGED')
    Object.assign(delta, publication(settings))
    next.previousSettings = prod ? publication(row) : null
    if (stage === targetRevision && prod) {
      next.stageSettings = next.previousSettings
      next.reviewedDraft = draft
    }
    next.transitionId = record.deploymentId
    next.previousRevision = prod ?? null
    next.prodRevision = targetRevision
    next.stageRevision = stage === targetRevision && prod ? prod : stage
  }
  next.stageUpstream = next.stageRevision === next.prodRevision ? aca.upstream : aca.stageUpstream
  if (release.routing?.mode === 'revision') nextAssetHistory(release, next, Date.now())
  return { delta, traffic: trafficFor(base, next.prodRevision, next.stageRevision), base }
}

function deploymentRevision({ app, deploymentId, tagPrefix, commit }, runId) {
  // Older records also contain a commit, but their builds used the bare Run ID.
  if (tagPrefix !== undefined) {
    requireThat(/^git-[0-9a-f]{7}-$/.test(tagPrefix) && tagPrefix === `git-${commit?.slice(0, 7)}-`, 'INVALID_SOURCE')
    if (runId) {
      requireThat(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(runId) && `${app}--${tagPrefix}${runId}`.length <= 64, 'RUN_MISMATCH')
      return `${app}--${tagPrefix}${runId}`
    }
  }
  return `${app}--d${deploymentId.split('.')[1].replaceAll('-', '').slice(0, 20)}`
}

async function verifyFailedRevision(record, aca, bootstrap, cloud) {
  const { app } = record
  const id = aca.marker?.split('/')[0]
  const restored = aca.marker === `${id}/restore`
  requireThat(validId(id) && id.startsWith(`${app}.`) && id !== record.deploymentId &&
    (restored || aca.marker === `${id}/revision`), 'TARGET_CHANGED')
  const prior = await bootstrap.readDeployment(id)
  const state = prior?.workerState
  requireThat(prior?.deploymentId === id && prior.app === app && prior.appEtag === record.appEtag &&
    (!prior.tagPrefix || (prior.runId && prior.runId === state?.runId)) && aca.revision === deploymentRevision(prior, prior.runId) &&
    prior.autoPrepare === true && prior.operation === 'deploy' && prior.status === 'failed' &&
    state?.operation === 'deploy' && state.revision === true && !state.pending && !state.committing &&
    (restored
      ? prior.errorCode === 'ROUTE_PROBE_FAILED' && state.switch === true && state.restore === true
      : prior.errorCode === 'REVISION_PROBE_FAILED' && !state.switch && !state.restore) &&
    sameTraffic(state.traffic, trafficFor(`${app}--bootstrap`, null, aca.revision)) &&
    state.targetId === aca.id && state.generation === aca.generation && state.originalChange === aca.change &&
    state.snapshot === aca.snapshot && concrete(state.templateHash) && state.templateHash === aca.templateHash &&
    sameTraffic(state.original, aca.traffic) && validDigest(prior.digest) && state.digest === prior.digest, 'TARGET_CHANGED')
  const image = `${cloud.registry}/${app}@${prior.digest}`
  const latest = await cloud.revision(record, aca.revision)
  requireThat(latest?.ready && latest.image === image && aca.template.containers[0].image === image, 'TARGET_CHANGED')
}

async function prepareApp({ record, targetId, state, cloud, bootstrap, permitted, guard, poll }) {
  const { app, deploymentId, appEtag } = record
  const image = cloud.bootstrapImage, revision = `${app}--bootstrap`
  const observe = () => cloud.app(record, { provisioning: true })
  let intent = await bootstrap.read()
  if (state.targetId) requireThat(intent?.status === 'ready' && intent.generation === state.generation &&
    state.targetId === targetId, 'TARGET_CHANGED')
  if (!intent) {
    requireThat(await observe() === null, 'TARGET_CHANGED')
    await permitted()
    // Only the successful inserter may issue PUT. Even a crash before the send is read-only on recovery.
    intent = await bootstrap.create({ generation: `${app}.${randomUUID()}`, targetId, image })
    requireThat(await observe() === null, 'TARGET_CHANGED')
    await permitted()
    await guard()
    try { await cloud.createApp(record, intent.generation) } catch (error) {
      if (error.safeCode && error.safeCode !== 'REMOTE_INDETERMINATE') throw error
    }
  }
  const { generation, status } = intent
  requireThat(intent.appEtag === appEtag && intent.targetId === targetId && intent.image === image &&
    validId(generation) && generation.startsWith(`${app}.`) && validId(intent.deploymentId) &&
    intent.deploymentId.startsWith(`${app}.`) && (status === 'ready' ||
      (status === 'provisioning' && intent.deploymentId === deploymentId)), 'TARGET_CHANGED')
  if (record.status !== 'queued') return
  const aca = await poll(async () => {
    const value = await observe()
    if (!value?.ready) return null
    const { template } = value
    requireThat(value.id === targetId && concrete(value.snapshot) && value.generation === generation &&
      value.change === `${generation}/bootstrap` && value.revision === `${app}--${template?.revisionSuffix}` &&
      template.scale?.minReplicas === 1 && template.scale.maxReplicas === 2 &&
      sameTraffic(value.traffic, trafficFor(revision)), 'TARGET_CHANGED')
    if (!value.readyRevision) return null
    requireThat(value.readyRevision === value.revision, 'TARGET_CHANGED')
    if (value.revision === revision) {
      requireThat(template.containers[0].image === image, 'TARGET_CHANGED')
    } else {
      requireThat(status === 'ready', 'TARGET_CHANGED')
      await verifyFailedRevision(record, value, bootstrap, cloud)
    }
    const pinned = await cloud.revision(record, revision)
    if (!pinned?.ready) return null
    requireThat(pinned.image === image, 'TARGET_CHANGED')
    return value
  })
  await permitted()
  if (status === 'provisioning') await bootstrap.ready(intent)
  return aca
}

// Bind the pre-commit checkpoint to the exact serialized app without duplicating it in Table storage.
function commitHash(record, { committing, commitHash, ...checkpoint }, { etag, ...app }) {
  const { deploymentId, appEtag, operation, targetRevision, promotionJson, requesterOid } = record
  return createHash('sha256').update(JSON.stringify([
    deploymentId, appEtag, operation, targetRevision, promotionJson, requesterOid, checkpoint, app,
  ])).digest('hex')
}

export async function runDeployment({ record, save, guard, authorize, commit, readCommitted, cloud, bootstrap, drain, pause = () => sleep(5000), polls = 240 }) {
  if (terminal.has(record.status) || record.status === 'awaitingUpload') return
  const { deploymentId: id, app, operation, status } = record
  const state = structuredClone(record.workerState ?? {})
  const deploy = operation === 'deploy'
  const rollback = operation === 'rollback'
  let preparing = false
  const persist = async (delta, patch = {}) => {
    await guard()
    Object.assign(state, delta)
    try { await save({ ...patch, workerState: { ...state } }) } catch { throw fail('LEASE_LOST') }
  }
  const permitted = async () => {
    await guard()
    const row = await authorize(record)
    requireThat(row?.etag === record.appEtag && concrete(row.etag), 'APP_NOT_AUTHORIZED')
    return row
  }
  const poll = async fn => {
    for (let i = 0; i < polls; i++) {
      await guard()
      const value = await fn()
      if (value) return value
      if (i + 1 < polls) await pause()
    }
    throw fail('REMOTE_INDETERMINATE')
  }
  const current = async () => {
    const aca = await cloud.app(record)
    requireThat(aca?.id === cloud.targetId(app) && concrete(aca.snapshot), 'UNSAFE_TARGET')
    if (state.targetId) requireThat(aca.generation === state.generation &&
      aca.upstream === state.upstream && aca.stageUpstream === state.stageUpstream, 'TARGET_CHANGED')
    return aca
  }
  const verifyRevision = async (name, digest, expectedChange) => {
    const rev = await poll(async () => {
      const value = await cloud.revision(record, name)
      if (rollback && !value) throw fail('REVISION_UNAVAILABLE')
      if (rollback && value.active === false) {
        requireThat(!cloud.automatic?.(app) && cloud.activate && !state.switch && !state.pending &&
          value.image === `${cloud.registry}/${app}@${digest}`, 'REVISION_UNAVAILABLE')
        if (!state.activating) {
          const before = await current()
          requireThat(expectedChange && before.ready && before.change === expectedChange && before.snapshot === state.snapshot &&
            sameTraffic(before.traffic, state.original), 'TARGET_CHANGED')
          await persist({ activating: name })
          await permitted()
          await cloud.activate(record, name, state.snapshot)
        }
        return null
      }
      return value?.ready && value
    })
    const prefix = `${cloud.registry}/${app}@`
    const found = rev.image?.startsWith(prefix) && rev.image.slice(prefix.length)
    requireThat(validDigest(found) && (!digest || digest === found), 'IMAGE_MISMATCH')
    return found
  }
  // Persist intent before PATCH. A redelivery can only observe the original change, never reissue it.
  const mutate = async (step, action, matches) => {
    if (!state.pending) {
      await persist({ pending: step })
      await permitted()
      try { await action() } catch (e) {
        if (e.safeCode && e.safeCode !== 'REMOTE_INDETERMINATE') throw e
      }
    }
    requireThat(state.pending === step, 'REMOTE_INDETERMINATE')
    const observed = await poll(async () => {
      const aca = await current()
      if (!aca.ready || aca.marker !== `${id}/${step}`) return null
      requireThat(step === 'revision' || aca.templateHash === state.templateHash, 'TARGET_CHANGED')
      requireThat(aca.change === (step === 'switch' ? aca.marker : state.originalChange) && matches(aca), 'TARGET_CHANGED')
      return aca
    })
    await persist({ pending: null, [step]: true, snapshot: observed.snapshot, templateHash: observed.templateHash })
  }
  const restore = () => mutate('restore', () => cloud.traffic(record, state.original, state.snapshot, 'restore', state.originalChange),
    aca => sameTraffic(aca.traffic, state.original))
  const checkSwitch = async () => {
    const aca = await current()
    requireThat(aca.ready && aca.snapshot === state.snapshot && aca.change === `${id}/switch` &&
      sameTraffic(aca.traffic, state.traffic), 'TARGET_CHANGED')
    return aca
  }
  const succeed = (etag, release) => persist({ committedEtag: etag }, { status: 'succeeded', previewUrl: `/app/${app}-stage/`,
    ...(release.prodRevision && { appPath: `/app/${app}/` }) })
  const recoverCommit = async () => {
    requireThat(state.committing === true && state.switch === true && !state.pending && !state.restore && !state.committedEtag &&
      state.operation === operation && state.targetId === cloud.targetId(app) && validId(state.generation) &&
      Number.isSafeInteger(state.routingVersion) && state.routingVersion > 0 && concrete(record.appEtag) &&
      state.commitHash, 'REMOTE_INDETERMINATE')
    await guard()
    const row = await readCommitted(record)
    const { release, etag } = row
    requireThat(concrete(etag) && etag !== record.appEtag && commitHash(record, state, row) === state.commitHash &&
      release.routing?.mode === 'revision' && release.routing.version === state.routingVersion &&
      release.routing.generation === state.generation && release.change === `${id}/switch`, 'TARGET_CHANGED')
    if (deploy) requireThat(state.revision === true && state.submitted === true && state.runId &&
      release.stageRevision === deploymentRevision(record, state.runId) && release.stageDigest === state.digest, 'TARGET_CHANGED')
    else requireThat(release.transitionId === id && release.historyId === id && release.prodRevision === record.targetRevision, 'TARGET_CHANGED')
    const target = deploy ? release.stageRevision : release.prodRevision
    const digest = deploy ? release.stageDigest : release.prodDigest
    requireThat(validDigest(digest), 'IMAGE_MISMATCH')
    await verifyRevision(target, digest)
    const aca = await checkSwitch()
    requireThat(aca.marker === `${id}/switch` && aca.templateHash === state.templateHash && matchesRelease(aca, release), 'TARGET_CHANGED')
    await succeed(etag, release)
  }
  try {
    requireThat(validId(id) && id.split('.')[0] === app && ['deploy', 'promote', 'rollback'].includes(operation), 'INVALID_DEPLOYMENT')
    let revision = deploymentRevision(record, state.runId)
    const targetId = cloud.targetId(app)
    if (state.committing && state.routingVersion) {
      requireThat(status === 'linking' && (!deploy || (record.gatewayBuildRequested === true &&
        record.runId === state.runId && record.digest === state.digest)), 'REMOTE_INDETERMINATE')
      await recoverCommit()
      return
    }
    const row = await permitted()
    const routing = row.release?.routing
    if (routing !== undefined) requireThat(routing && ['revision', 'legacy'].includes(routing.mode) &&
      routing.generation === row.release.generation && Number.isSafeInteger(routing.version) && routing.version > 0, 'TARGET_CHANGED')
    const routingVersion = routing?.mode === 'revision' ? routing.version : undefined
    const first = !!cloud.automatic?.(app) && !row.release
    requireThat(first === (record.autoPrepare === true) &&
      (!first || (deploy && row.stage === 'dev' && row.staticUpstream == null)), 'APP_NOT_AUTHORIZED')
    if (deploy) requireThat(record.blobName === `${id}.tar.gz` && /^"0x[a-f0-9]+"$/i.test(record.sourceEtag), 'INVALID_SOURCE')
    if (!state.targetId) requireThat(status === 'queued' && !Object.keys(state).length && !record.runId, 'REMOTE_INDETERMINATE')
    let prepared
    if (first) {
      preparing = true
      prepared = await prepareApp({ record, targetId, state, cloud, bootstrap, permitted, guard, poll })
      if (prepared && state.targetId) requireThat(prepared.snapshot === state.snapshot, 'TARGET_CHANGED')
      preparing = false
    }
    if (!state.targetId) {
      const aca = prepared ?? await current()
      requireThat(aca.ready, 'UNSAFE_TARGET')
      requireThat(validId(aca.generation) && aca.generation.startsWith(`${app}.`) && (row.release
        ? matchesRelease(aca, row.release)
        : deploy && aca.change === `${aca.generation}/bootstrap`), 'TARGET_CHANGED')
      const { traffic, base } = planRelease(record, row, aca, revision)
      if (!rollback && !first) {
        const pinned = await cloud.revision(record, base)
        requireThat(pinned?.ready, 'UNSAFE_TRAFFIC')
        if (row.release?.prodRevision) requireThat(validDigest(row.release.prodDigest) &&
          pinned.image === `${cloud.registry}/${app}@${row.release.prodDigest}`, 'TARGET_CHANGED')
      }
      await persist({ targetId, operation, original: aca.traffic, traffic, snapshot: aca.snapshot, ...(routingVersion && { routingVersion }),
        generation: aca.generation, originalChange: aca.change, templateHash: aca.templateHash,
        upstream: aca.upstream, stageUpstream: aca.stageUpstream })
    }
    requireThat(state.targetId === targetId && validId(state.generation) && concrete(state.snapshot) &&
      state.operation === operation && state.routingVersion === routingVersion && !state.committing &&
      ['queued', 'building', 'deploying', 'verifying', 'linking'].includes(status), 'REMOTE_INDETERMINATE')
    const plan = () => planRelease(record, row, { ...state, id: targetId, traffic: state.original }, revision)
    let { delta, traffic } = plan()
    requireThat(sameTraffic(state.traffic, traffic), 'REMOTE_INDETERMINATE')
    if (state.pending === 'restore' || state.restore) {
      requireThat(state.switch && status === 'linking', 'REMOTE_INDETERMINATE')
      if (state.pending === 'restore') await restore()
      const restored = await current()
      requireThat(restored.ready && restored.snapshot === state.snapshot && restored.marker === `${id}/restore` &&
        restored.change === state.originalChange && sameTraffic(restored.traffic, state.original), 'TARGET_CHANGED')
      await persist({}, { status: 'failed', errorCode: 'ROUTE_PROBE_FAILED' })
      return
    }
    if (deploy) {
      if (!state.submitted) {
        requireThat(status === 'queued' && !await cloud.findRun(record, { preflight: true }), 'RUN_COLLISION')
        await permitted()
        await persist({ submitted: true }, { status: 'building', gatewayBuildRequested: true })
      } else requireThat(record.gatewayBuildRequested === true && state.runId === record.runId && state.digest === record.digest &&
        (status === 'building' ? !state.digest : state.runId && validDigest(state.digest)) &&
        (!state.runId || /^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/.test(state.runId)),
        'REMOTE_INDETERMINATE')
      if (!state.runId) {
        const runId = await poll(() => cloud.findRun(record))
        requireThat(typeof runId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/.test(runId), 'RUN_MISMATCH')
        // Checkpoint the final STAGE target together with the assigned Run ID.
        revision = deploymentRevision(record, runId)
        ;({ delta, traffic } = plan())
        await persist({ runId, traffic }, { runId })
      }
      if (!state.digest) {
        const result = await poll(async () => {
          const run = await cloud.getRun(record, state.runId)
          requireThat(run?.runId === state.runId, 'RUN_MISMATCH')
          if (['Queued', 'Started', 'Running'].includes(run.status)) return null
          if (['Failed', 'Canceled', 'Cancelled', 'Error', 'Timeout', 'TimedOut'].includes(run.status)) throw fail('BUILD_FAILED')
          requireThat(run.status === 'Succeeded', 'REMOTE_INDETERMINATE')
          return run
        })
        const tag = (record.tagPrefix ?? '') + state.runId
        const digest = resultDigest(result, { run: state.runId, tag, app, registry: cloud.registry,
          published: await cloud.publishedDigest(app, tag) })
        await persist({ digest }, { status: 'deploying', digest })
      }
      requireThat(validDigest(state.digest), 'IMAGE_MISMATCH')
      if (!state.revision) {
        if (!state.pending) requireThat(!await cloud.revision(record, revision), 'REVISION_COLLISION')
        await mutate('revision', () => cloud.createRevision(record, state.digest, revision, state.snapshot),
          aca => aca.revision === revision && sameTraffic(aca.traffic, state.original))
      }
      delta.release.stageDigest = state.digest
    }
    const next = delta.release
    const target = deploy ? revision : record.targetRevision
    const expected = deploy ? state.digest : rollback ? row.release.previousDigest : row.release.stageDigest
    requireThat(validDigest(expected), 'IMAGE_MISMATCH')
    if (!state.switch && !state.pending) await persist({}, { status: 'verifying' })
    const digest = await verifyRevision(target, expected, row.release?.change)
    if (state.activating && !state.activated && !state.pending && !state.switch) {
      const observed = await current()
      requireThat(observed.ready && observed.snapshot === state.snapshot && observed.change === row.release.change &&
        sameTraffic(observed.traffic, state.original), 'TARGET_CHANGED')
      await persist({ activated: true })
    }
    if (!deploy) {
      next.prodDigest = digest
      if (rollback) {
        next.previousDigest = row.release.prodDigest
        next.stageDigest = next.stageRevision === next.previousRevision ? next.previousDigest : row.release.stageDigest
        requireThat(validDigest(next.previousDigest) && validDigest(next.stageDigest), 'IMAGE_MISMATCH')
      } else {
        next.previousDigest = row.release.prodRevision ? await verifyRevision(row.release.prodRevision, row.release.prodDigest) : null
        next.stageDigest = next.stageRevision === next.prodRevision ? digest : next.previousDigest
      }
    }
    if (!state.switch) {
      if (!state.pending) {
        try { await cloud.probe(record, target) } catch { throw fail('REVISION_PROBE_FAILED') }
        await verifyRevision(target, digest)
        const before = await current()
        requireThat(before.ready && before.snapshot === state.snapshot && sameTraffic(before.traffic, state.original), 'TARGET_CHANGED')
        await permitted()
        await persist({}, { status: 'linking' })
        if (!routingVersion) await drain?.()
      }
      await mutate('switch', () => cloud.traffic(record, traffic, state.snapshot, 'switch'), aca => sameTraffic(aca.traffic, traffic))
    }
    await checkSwitch()
    try {
      if (!deploy) await cloud.probeRoute(record, { preview: false, label: false })
      if (!rollback) await cloud.probeRoute(record, { preview: true, label: next.stageRevision !== next.prodRevision })
    } catch { throw fail('ROUTE_PROBE_FAILED') }
    await verifyRevision(target, digest)
    await checkSwitch()
    await permitted()
    if (first && cloud.registryPolicy) {
      delta.deploymentPolicy = row.deploymentPolicy ?? { provisioning: 'automatic', autoCleanup: false }
      next.routing = { mode: 'revision', version: 1, generation: next.generation }
    }
    if (routingVersion) {
      if (!deploy) next.historyId = id
      const now = Date.now()
      next.assetHistory = nextAssetHistory(row.release, next, now)
      Object.assign(delta, { updatedAt: new Date(now).toISOString(), updatedBy: record.requesterOid })
    }
    await persist({ committing: true, ...(routingVersion && { commitHash: commitHash(record, state, { ...row, ...delta }) }) })
    let etag
    try {
      etag = await commit(record, delta)
      requireThat(concrete(etag), 'REMOTE_INDETERMINATE')
    } catch (error) {
      if (!routingVersion || error.safeCode === 'LEASE_LOST') throw error
      await recoverCommit()
      return
    }
    await succeed(etag, next)
  } catch (error) {
    if (error.safeCode === 'LEASE_LOST') throw error
    const code = error.safeCode ?? 'REMOTE_INDETERMINATE'
    let operator = preparing || Boolean(state.pending || state.switch || state.committing) ||
      ['REMOTE_INDETERMINATE', 'RUN_COLLISION', 'RUN_MISMATCH', 'TARGET_CHANGED'].includes(code)
    if (rollback && !state.activating && !state.pending && !state.switch && !state.committing && code === 'REMOTE_INDETERMINATE') operator = false
    if (state.switch && !state.pending && !state.committing && code === 'ROUTE_PROBE_FAILED') {
      try {
        await checkSwitch()
        await restore()
        operator = false
      } catch (e) { if (e.safeCode === 'LEASE_LOST') throw e }
    }
    await persist({}, { status: operator ? 'needsOperator' : 'failed', errorCode: code })
  }
}
