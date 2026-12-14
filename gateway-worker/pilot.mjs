import { createHash } from 'node:crypto'

export const pilotApp = 'test-starter'
const check = (v, code) => { if (!v) throw Object.assign(new Error(code), { safeCode: code }) }
const tag = e => typeof e === 'string' && e.length && e !== '*'
const origin = s => s == null ? null : s.replace(/\/$/, '')

export function candidateName(id) {
  check(/^[a-z](?![a-z0-9-]*--)[a-z0-9-]{0,29}[a-z0-9]\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id), 'INVALID_DEPLOYMENT')
  return `gwc-${createHash('sha256').update(id).digest('hex').slice(0, 27)}`
}

export async function provisionPilot({ record, pilot, state, persist, permitted, poll, target, link }) {
  const { deploymentId: id, app } = record
  const { id: resourceId, upstream } = pilot.address(id)
  const owns = async () => {
    const slot = await target(app, state.slotKey)
    check(slot?.originDeploymentId === id && slot.resourceId === resourceId, 'TARGET_NOT_OWNED')
  }
  const save = async (delta, patch) => { await persist(delta, patch); Object.assign(state, delta) }
  const inspect = () => pilot.inspect(record, state.digest)
  const switched = row => row.candidateDeploymentId === id && origin(row.staticUpstream) === upstream
  await owns()
  await permitted()
  if (!state.putIntent) {
    check(!await inspect(), 'TARGET_NOT_OWNED')
    await save({ putIntent: true })
    await permitted()
    await owns()
    try { await pilot.create(record, state.digest) } catch { /* a lost PUT is reconciled by GET only */ }
  }
  if (!state.linkIntent) {
    await poll(async () => (await inspect())?.ready)
    await save({}, { status: 'verifying' })
    await pilot.probe(record)
    const row = await permitted()
    check(row.etag === state.beforeEtag && origin(row.staticUpstream) === state.beforeUrl, 'UPSTREAM_CONFLICT')
    await save({ linkIntent: true }, { status: 'linking' })
    await owns()
    await permitted()
    try {
      const e = await link(record, upstream, state.beforeEtag, id)
      check(tag(e), 'REMOTE_INDETERMINATE')
      await save({ switchedEtag: e })
    } catch (e) {
      if (e.safeCode === 'LEASE_LOST') throw e
      if (e.statusCode === 412 || e.safeCode === 'UPSTREAM_CONFLICT') {
        await save({ linkIntent: false })
        check(false, 'UPSTREAM_CONFLICT')
      }
      // Re-read the marker; never repeat a link after an ambiguous response.
    }
  }
  const row = await permitted()
  check(switched(row) && tag(row.etag) && (!state.switchedEtag || row.etag === state.switchedEtag), 'RECOVERY_CONFLICT')
  const expected = row.etag
  try {
    check((await inspect())?.ready, 'CANDIDATE_FAILED')
    await pilot.probe(record)
  } catch {
    const fresh = await permitted()
    check(state.switchedEtag === expected && switched(fresh) && fresh.etag === expected, 'RECOVERY_CONFLICT')
    await owns()
    await save({ rollbackIntent: true })
    await link(record, state.beforeUrl, expected, state.beforeMarker)
    await save({ rolledBack: true }, { status: 'failed', errorCode: 'CANDIDATE_FAILED' })
    return
  }
  const final = await permitted()
  check(switched(final) && final.etag === expected, 'RECOVERY_CONFLICT')
  await save({}, { status: 'succeeded', appPath: `/app/${app}/` })
}
