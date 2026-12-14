import { setTimeout as sleep } from 'node:timers/promises'
import { pilotApp, provisionPilot } from './pilot.mjs'

export const terminal = new Set(['succeeded', 'failed', 'needsOperator', 'expired'])
export const fail = code => Object.assign(new Error(code), { safeCode: code })
const requireThat = (ok, code) => { if (!ok) throw fail(code) }
function rootOrigin(value) {
  // Inspect the raw syntax first: URL parsing erases "/./", empty "?" and fragments.
  requireThat(typeof value === 'string' && !/\s/.test(value) &&
    /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/i.test(value), 'UPSTREAM_CONFLICT')
  try { return new URL(value).origin } catch { throw fail('UPSTREAM_CONFLICT') }
}
const optionalOrigin = value => value == null ? null : rootOrigin(value)
const pinned = revisionName => [{ revisionName, weight: 100 }]
const eqTraffic = (a, b) => a?.length === 1 && b?.length === 1 && a[0].weight === 100 &&
  b[0].weight === 100 && !a[0].label && !b[0].label &&
  (a[0].latestRevision === true ? b[0].latestRevision === true : a[0].revisionName === b[0].revisionName && !b[0].latestRevision)
export const validDigest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
export const validId = id => typeof id === 'string' &&
  /^[a-z0-9][a-z0-9-]{1,30}\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)

export function resultDigest(result, { run, app, registry, published }) {
  const outputs = result?.outputImages?.filter(i => i.registry === registry && i.repository === app && i.tag === run)
  requireThat(result?.status === 'Succeeded' && result.runId === run && outputs?.length === 1 &&
    validDigest(published) && outputs[0].digest === published, 'IMAGE_MISMATCH')
  return published
}

export async function runDeployment({ record, save, guard, authorize, target, claimTarget, link, cloud,
  pause = () => sleep(5000), polls = 240 }) {
  if (terminal.has(record.status) || record.status === 'awaitingUpload') return
  const { deploymentId: id, app } = record
  let state = structuredClone(record.workerState ?? {})
  const revision = `${app}--d${id.split('.')[1]?.replaceAll('-', '').slice(0, 20)}`
  let targetId
  const persist = async (delta, patch = {}) => {
    const next = { ...state, ...delta }
    await guard()
    // A failed CAS must stop the runner, not enter compensation under the stale lease.
    try { await save({ ...patch, workerState: next }) } catch { throw fail('LEASE_LOST') }
    state = next
  }
  const permitted = async () => { await guard(); return authorize(record) }
  const owned = async (allowMissing = false) => {
    const mapping = await target(app)
    requireThat((mapping?.resourceId === targetId && validId(mapping.originDeploymentId) &&
      mapping.originDeploymentId.split('.')[0] === app && (!state.origin || state.origin === mapping.originDeploymentId)) ||
      (allowMissing && !mapping), 'TARGET_NOT_OWNED')
    return mapping
  }
  const poll = async (fn, delayMissing = true) => {
    for (let n = 0; n < polls; n++) {
      await guard()
      const value = await fn()
      if (value) return value
      if (!delayMissing || n + 1 === polls) break
      await pause()
    }
    throw fail('REMOTE_INDETERMINATE')
  }
  const mutation = async (name, action, confirm, delta, options = {}) => {
    await persist({ pending: name })
    await permitted()
    await owned(options.newTarget)
    let responseLost = false
    try { await action() } catch (e) {
      if (e.safeCode && e.safeCode !== 'REMOTE_INDETERMINATE') throw e
      responseLost = true
    }
    const observed = await poll(async () => {
      const current = await confirm()
      return current?.change === `${id}/${name}` && current.origin === state.origin && current
    })
    await persist({ ...delta(observed), ...(responseLost && name === 'switch' && { reconciledSwitch: true }), pending: null })
    return observed
  }
  const appNow = async () => {
    const current = await cloud.app(record)
    return current && { ...current, upstream: rootOrigin(current.upstream) }
  }
  const trafficIs = async desired => {
    const current = await appNow()
    return current?.id === targetId && current.etag && eqTraffic(current.traffic, desired) ? current : null
  }
  const checkCandidate = async () => {
    const candidate = await cloud.revision(record, revision)
    if (!candidate?.ready) return null
    requireThat(candidate.image === `${cloud.registry}/${app}@${state.digest}`, 'IMAGE_MISMATCH')
    return candidate
  }
  try {
    requireThat(validId(id) && id.split('.')[0] === app && record.blobName === `${id}.tar.gz`, 'INVALID_DEPLOYMENT')
    requireThat(typeof record.sourceEtag === 'string' && /^"0x[a-f0-9]+"$/i.test(record.sourceEtag), 'INVALID_SOURCE')
    if (state.upstream !== undefined) state.upstream = rootOrigin(state.upstream)
    if (state.priorUpstream !== undefined) state.priorUpstream = optionalOrigin(state.priorUpstream)
    requireThat(/^[a-z](?![a-z0-9-]*--)[a-z0-9-]{0,29}[a-z0-9]$/.test(app), 'UNSUPPORTED_APP_NAME')
    const status = record.status
    requireThat((status === 'queued' && !state.submitted && !record.runId) ||
      (status === 'building' && state.submitted) ||
      (['deploying', 'verifying', 'linking'].includes(status) && state.submitted &&
        state.runId === record.runId && validDigest(state.digest) && state.digest === record.digest), 'REMOTE_INDETERMINATE')
    if (cloud.pilot) {
      requireThat(app === pilotApp || (cloud.trustedApps && app !== 'ikgw-build-input'), 'NOT_PILOT_APP')
      requireThat(!state.rollbackIntent && (state.pilotVersion === 1 || (status === 'queued' && !Object.keys(state).length)), 'REMOTE_INDETERMINATE')
      const row = await permitted()
      if (!state.pilotVersion) {
        const prior = optionalOrigin(row.staticUpstream)
        const marker = row.candidateDeploymentId
        requireThat(prior ? validId(marker) && marker.split('.')[0] === app && marker !== id &&
          cloud.pilot.address(marker).upstream === prior : !marker, 'UPSTREAM_CONFLICT')
        requireThat(row.etag && row.etag !== '*', 'UPSTREAM_CONFLICT')
        const keys = ['target', 'target-alt']
        const slots = await Promise.all(keys.map(key => target(app, key)))
        const occupied = slots.filter(Boolean)
        requireThat(marker ? occupied.length === 1 && occupied[0].originDeploymentId === marker &&
          cloud.pilot.matchesPriorTarget(marker, occupied[0].resourceId) : !occupied.length, 'PILOT_SLOT_OCCUPIED')
        await persist({ pilotVersion: 1, slotKey: keys[slots.findIndex(s => !s)],
          beforeUrl: prior, beforeMarker: marker ?? null, beforeEtag: row.etag })
      }
      requireThat(['target', 'target-alt'].includes(state.slotKey), 'REMOTE_INDETERMINATE')
    } else targetId = cloud.targetId(app)
    await permitted()
    if (state.pending) {
      // Only a mutation uniquely stamped by this deployment may be recognized after a crash.
      // An absent or contradictory stamp is not permission to issue the write again.
      const step = state.pending
      const current = await appNow()
      const mapping = await owned(step === 'candidate' && state.isNew)
      requireThat(current?.etag && current.id === targetId && current.change === `${id}/${step}` &&
        current.origin === (state.isNew ? id : mapping?.originDeploymentId), 'REMOTE_INDETERMINATE')
      if (step === 'candidate') {
        requireThat(current.revision === revision && (state.isNew || eqTraffic(current.traffic, pinned(state.oldRevision))) &&
          await poll(checkCandidate), 'REMOTE_INDETERMINATE')
        await persist({ pending: null, candidate: true, upstream: current.upstream, expectedEtag: current.etag })
      } else if (step === 'switch' || step === 'pin') {
        requireThat(eqTraffic(current.traffic, pinned(step === 'switch' ? revision : state.oldRevision)), 'REMOTE_INDETERMINATE')
        await persist({ pending: null, [step === 'switch' ? 'switched' : 'pinned']: true,
          reconciledSwitch: step === 'switch', expectedEtag: current.etag })
      } else throw fail('REMOTE_INDETERMINATE')
    }
    if (!state.runId) {
      const recovery = Boolean(state.submitted)
      if (!recovery) {
        // The deterministic taskRun resource name permits GET recovery. PUT is never retried.
        requireThat(!await cloud.findRun(record, { preflight: true }), 'RUN_COLLISION')
        await persist({ submitted: true, ...(cloud.gatewayBuild && { gatewayBuild: true }) },
          { status: 'building', ...(cloud.gatewayBuild && { gatewayBuildRequested: true }) })
        await permitted()
        if (!state.gatewayBuild) {
          try { await cloud.startRun(record) } catch { /* reconcile from ARM, never resubmit */ }
        }
      }
      const runId = await poll(() => cloud.findRun(record), !recovery || state.gatewayBuild)
      requireThat(typeof runId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/.test(runId), 'REMOTE_INDETERMINATE')
      await persist({ runId }, { runId })
    }
    if (!state.digest) {
      const run = await poll(async () => {
        const r = await cloud.getRun(record, state.runId)
        requireThat(r?.runId === state.runId, 'RUN_MISMATCH')
        if (['Queued', 'Started', 'Running'].includes(r.status)) return null
        if (['Failed', 'Canceled', 'Cancelled', 'Error', 'Timeout', 'TimedOut'].includes(r.status)) throw fail('BUILD_FAILED')
        requireThat(r.status === 'Succeeded', 'REMOTE_INDETERMINATE')
        return r
      })
      const digest = resultDigest(run, { run: state.runId, app, registry: cloud.registry, published: await cloud.publishedDigest(app, state.runId) })
      await persist({ digest }, { status: 'deploying', digest })
    }
    if (cloud.pilot) {
      await permitted()
      const dest = cloud.pilot.address(id)
      let slot = await target(app, state.slotKey)
      if (!slot && !state.reserved) { await claimTarget(app, dest.id, state.slotKey); slot = await target(app, state.slotKey) }
      requireThat(slot?.resourceId === dest.id && slot.originDeploymentId === id, 'PILOT_SLOT_OCCUPIED')
      if (!state.reserved) await persist({ reserved: true })
      await provisionPilot({ record, pilot: cloud.pilot, state: { ...state }, persist, permitted, poll, target, link })
      return
    }
    if (!state.planned) {
      const row = await permitted()
      const current = await appNow()
      const mapping = await owned(!current)
      requireThat(Boolean(current) === Boolean(mapping), 'TARGET_NOT_OWNED')
      const priorUpstream = optionalOrigin(row.staticUpstream)
      requireThat(!priorUpstream || current?.upstream === priorUpstream, 'UPSTREAM_CONFLICT')
      const old = current?.traffic?.[0]
      const oldRevision = old?.latestRevision ? current.revision : old?.revisionName
      if (current) {
        requireThat(current.id === targetId && current.etag && validId(mapping?.originDeploymentId) &&
          mapping.originDeploymentId.split('.')[0] === app && current.origin === mapping.originDeploymentId &&
          oldRevision && oldRevision !== revision &&
          eqTraffic(current.traffic, [old]) && (await cloud.revision(record, oldRevision))?.ready, 'UNSAFE_TRAFFIC')
      }
      await persist({ planned: true, isNew: !current, origin: mapping?.originDeploymentId ?? id, originalTraffic: current?.traffic ?? [], oldRevision,
        expectedEtag: current?.etag, priorUpstream, priorRegistryEtag: row.etag })
    }
    if (!state.isNew && !state.pinned) {
      const desired = pinned(state.oldRevision)
      if (eqTraffic(state.originalTraffic, desired)) await persist({ pinned: true })
      else await mutation('pin', () => cloud.traffic(record, desired, state.expectedEtag, 'pin'), () => trafficIs(desired),
        cur => ({ pinned: true, expectedEtag: cur.etag }))
    }
    if (!state.candidate) {
      const old = state.isNew ? null : pinned(state.oldRevision)
      await mutation('candidate', async () => {
        const cur = await appNow()
        requireThat(state.isNew ? !cur && !await target(app) : cur?.etag === state.expectedEtag &&
          eqTraffic(cur.traffic, old), 'TARGET_CHANGED')
        await cloud.candidate(record, state.digest, revision, old, state.expectedEtag)
      }, async () => {
        const cur = await appNow()
        return cur?.id === targetId && cur.etag && (!state.isNew || cur.origin === id) &&
          cur.revision === revision && (!old || eqTraffic(cur.traffic, old)) && cur
      }, cur => ({ candidate: true, expectedEtag: cur.etag, upstream: cur.upstream }), { newTarget: state.isNew })
    }
    if (state.isNew && !state.mapped) {
      await permitted()
      const map = await owned(true), cur = await appNow()
      requireThat(cur?.id === targetId && cur.origin === id && cur.revision === revision &&
        cur.etag === state.expectedEtag, 'TARGET_CHANGED')
      if (!map) await claimTarget(app, targetId)
      await owned()
      await persist({ mapped: true })
    }
    if (!state.verified) {
      await persist({}, { status: 'verifying' })
      await poll(checkCandidate)
      try { await cloud.probe(record, revision) } catch { throw fail('CANDIDATE_PROBE_FAILED') }
      await persist({ verified: true }, { status: 'linking' })
    }
    if (!state.switched) {
      const desired = pinned(revision)
      const current = await appNow()
      requireThat(current?.etag === state.expectedEtag && (state.isNew || eqTraffic(current.traffic, pinned(state.oldRevision))), 'TARGET_CHANGED')
      requireThat(await checkCandidate(), 'CANDIDATE_FAILED')
      const row = await permitted()
      const upstream = optionalOrigin(row.staticUpstream)
      requireThat(!upstream || upstream === state.upstream, 'UPSTREAM_CONFLICT')
      if (eqTraffic(current.traffic, desired)) await persist({ switched: true })
      else await mutation('switch', () => cloud.traffic(record, desired, state.expectedEtag, 'switch'), () => trafficIs(desired),
        cur => ({ switched: true, expectedEtag: cur.etag }))
    }
    if (!state.linked) {
      await owned()
      const row = await permitted()
      const upstream = optionalOrigin(row.staticUpstream)
      if (upstream !== state.upstream) {
        requireThat(!upstream && row.etag === state.priorRegistryEtag && !state.priorUpstream, 'UPSTREAM_CONFLICT')
        await persist({ pending: 'link' })
        await permitted()
        await owned()
        let linkEtag
        try { linkEtag = await link(record, state.upstream, row.etag) } catch (e) {
          if (e.statusCode !== 412 && e.safeCode !== 'UPSTREAM_CONFLICT') throw e
          await persist({ pending: null })
          throw fail('UPSTREAM_CONFLICT')
        }
        requireThat(linkEtag && linkEtag !== '*', 'REMOTE_INDETERMINATE')
        await persist({ linked: true, linkEtag, pending: null })
      } else await persist({ linked: true })
    }
    await owned()
    const final = await trafficIs(pinned(revision))
    requireThat(final && final.origin === state.origin && final.upstream === state.upstream && await checkCandidate() &&
      optionalOrigin((await permitted()).staticUpstream) === state.upstream, 'FINAL_MISMATCH')
    await persist({}, { status: 'succeeded', appPath: `/app/${app}/` })
  } catch (error) {
    if (error.safeCode === 'LEASE_LOST') throw error
    const code = error.safeCode ?? 'REMOTE_INDETERMINATE'
    if (cloud.pilot) {
      const uncertain = state.linkIntent || state.rollbackIntent || ['REMOTE_INDETERMINATE', 'RUN_COLLISION', 'RUN_MISMATCH'].includes(code) ||
        (state.putIntent && ['TARGET_NOT_OWNED', 'UNSAFE_TARGET', 'PILOT_SLOT_OCCUPIED'].includes(code))
      await persist({}, { status: uncertain ? 'needsOperator' : 'failed', errorCode: code })
      return
    }
    let operator = Boolean(state.pending) || ['REMOTE_INDETERMINATE', 'RUN_COLLISION', 'RUN_MISMATCH', 'TARGET_CHANGED'].includes(code)
    if (!operator) {
      try {
        if (state.linkEtag) {
          const row = await permitted()
          await owned()
          requireThat(row.etag === state.linkEtag && optionalOrigin(row.staticUpstream) === state.upstream, 'RECOVERY_CONFLICT')
          await persist({ pending: 'restoreLink' })
          await link(record, optionalOrigin(state.priorUpstream), state.linkEtag)
          await persist({ linkEtag: null, pending: null })
        }
        if (state.switched && !state.isNew) {
          const cur = await trafficIs(pinned(revision))
          requireThat(cur && cur.etag === state.expectedEtag && !state.reconciledSwitch, 'RECOVERY_CONFLICT')
          await mutation('restoreTraffic', () => cloud.traffic(record, pinned(state.oldRevision), cur.etag, 'restoreTraffic'),
            () => trafficIs(pinned(state.oldRevision)), () => ({ switched: false }))
        }
      } catch (recovery) { if (recovery.safeCode === 'LEASE_LOST') throw recovery; operator = true }
    }
    await persist({}, { status: operator ? 'needsOperator' : 'failed', errorCode: code })
  }
}
