import { setTimeout as sleep } from 'node:timers/promises'
import { fail, validDigest, validId, publication, liveAssetHistory } from './worker.mjs'

export function migrate(row, aca, digest, developers = []) {
  const { app, stage } = row
  const generation = aca.generation
  const live = stage === 'live'
  const target = aca.traffic.find(t => t.label === (live ? 'prod' : 'stage'))
  const base = aca.traffic.find(t => !t.label && t.weight === 100)
  if (row.release || !row.staticUpstream || (!live && stage !== 'dev') || !validDigest(digest) ||
      !validId(generation) || generation.split('.')[0] !== app || aca.change !== `${generation}/switch` ||
      !target?.revisionName?.startsWith(`${app}--`) || target.weight !== (live ? 100 : 0) ||
      aca.traffic.some(t => t.latestRevision) || aca.traffic.length !== (live ? 1 : 2) ||
      (!live && (!base?.revisionName?.startsWith(`${app}--`) || base.revisionName === target.revisionName)))
    throw fail('INVALID_MIGRATION')
  const members = developers.length ? developers.map(oid => ({ oid: oid.toLowerCase(), upn: null })) : live ? [] : row.members
  const ids = members.map(m => m.oid ?? m)
  if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !validId(`${app}.${id}`)))
    throw fail('DEVELOPERS_REQUIRED')
  const settings = publication(row)
  const development = { ...settings, app, members, stage: 'dev', staticUpstream: null, access: 'members', enabled: live || row.enabled }
  return { ...row, ...(live ? { staticUpstream: aca.upstream } : development), release: {
    generation, resourceId: aca.id, change: aca.change, development,
    ...(!live && { bootstrapRevision: base.revisionName }),
    stageRevision: target.revisionName, stageDigest: digest, stageSettings: settings, reviewedDraft: settings,
    stageUpstream: live ? aca.upstream : aca.stageUpstream, previousRevision: null,
    prodRevision: live ? target.revisionName : null, prodDigest: live ? digest : null,
  } }
}

export function protectedAssets(release, now) {
  const { prod, stage } = liveAssetHistory(release, now)
  return new Set([...prod, ...stage].map(entry => entry.revision))
}

export function retention(release, aca, revisions, manifests, now = Date.now()) {
  const protectedNames = new Set([release.prodRevision, release.previousRevision, release.stageRevision,
    aca.revision, ...aca.traffic.map(t => t.revisionName), ...protectedAssets(release, now)])
  const used = new Set([release.prodDigest, release.stageDigest, release.previousDigest])
  const cutoff = now - 30 * 86400000
  const deactivate = []
  let complete = revisions.length > 0
  for (const { name, properties: p } of revisions) {
    if (!name || !p.template?.containers?.length) complete = false
    for (const c of [...(p.template?.containers ?? []), ...(p.template?.initContainers ?? [])]) {
      const digest = c.image?.split('@')[1]
      if (!validDigest(digest)) complete = false
      used.add(digest)
    }
    if (p.active === true && !protectedNames.has(name) && Date.parse(p.createdTime) < cutoff) deactivate.push(name)
  }
  for (const manifest of manifests)
    for (const child of manifest.relatedArtifacts ?? []) used.add(child.digest)
  const images = complete ? manifests.filter(m => validDigest(m.digest) && !used.has(m.digest) && m.canDelete !== false &&
    Array.isArray(m.tags) && !m.tags.length && m.lastUpdatedOn instanceof Date && m.lastUpdatedOn.getTime() < cutoff
  ).map(m => m.digest) : []
  return { deactivate, images }
}

export async function restorePrevious(table, row) {
  const r = row.release
  if (!r?.historyId) throw fail('HISTORY_MISSING')
  const snapshot = JSON.parse((await table.getEntity(row.app, `history.${r.historyId}`)).data)
  if (!validId(r.historyId) || r.historyId.split('.')[0] !== row.app ||
      ['historyId', 'generation', 'resourceId', 'prodRevision', 'prodDigest', 'previousRevision'].some(k => !r[k] || r[k] !== snapshot[k]) ||
      !validDigest(snapshot.previousDigest) || !snapshot.previousSettings) throw fail('HISTORY_MISMATCH')
  return { ...row, release: { ...r, previousDigest: snapshot.previousDigest, previousSettings: snapshot.previousSettings } }
}

export async function drain(table, app, guard, attempts = 60, { revision, exceptVersion } = {}) {
  const filter = `PartitionKey eq '${app}' and RowKey ge 'request.' and RowKey lt 'request/'`
  for (let i = 0; i < attempts; i++) {
    await guard()
    let busy = false
    for await (const row of table.listEntities({ queryOptions: { filter } })) {
      if (!row.rowKey.startsWith('request.')) continue
      if (exceptVersion && row.routingVersion === exceptVersion) continue
      if (revision && row.revision && row.revision !== revision && row.assetRevision !== revision) {
        if (row.assetRevisionsJson === undefined) continue
        try {
          const assets = JSON.parse(row.assetRevisionsJson)
          if (Array.isArray(assets) && assets.every(name => typeof name === 'string' &&
              name.startsWith(`${app}--`) && name !== revision)) continue
        } catch { /* An unreadable lease protects all revisions until expiry. */ }
      }
      if (row.etag && row.etag !== '*' && Date.parse(row.leaseUntil) < Date.now()) {
        try {
          await table.deleteEntity(app, row.rowKey, { etag: row.etag })
          continue
        } catch (error) {
          if (![404, 412].includes(error.statusCode)) throw error
        }
      }
      busy = true
      break
    }
    if (!busy) return
    if (i + 1 < attempts) await sleep(1000)
  }
  throw fail('DRAIN_TIMEOUT')
}
