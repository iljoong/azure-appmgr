import test from 'node:test'
import assert from 'node:assert/strict'
import { runDeployment, resultDigest } from '../worker.mjs'

const digest = `sha256:${'a'.repeat(64)}`
const id = 'demo.12345678-0000-4000-8000-0123456789ab'
const app = 'demo', registry = 'images.azurecr.io', run = 'ab12'
const image = { registry, repository: app, tag: run, digest }

test('requires one run-specific output and the separately published digest', () => {
  const check = (outputs, published = digest) => resultDigest({ runId: run, status: 'Succeeded', outputImages: outputs }, { run, app, registry, published })
  assert.equal(check([image]), digest)
  for (const outputs of [[], [image, image], [{ ...image, tag: 'latest' }]]) assert.throws(() => check(outputs))
  assert.throws(() => check([image], `sha256:${'b'.repeat(64)}`))
})

function fixture() {
  const record = { app, deploymentId: id, status: 'queued', sourceEtag: '"0x123"', blobName: `${id}.tar.gz` }
  const calls = []
  let aca = { id: 'resource', etag: 'a', origin: id, upstream: 'https://internal', revision: 'old', traffic: [{ latestRevision: true, weight: 100 }] }
  let appRow = { staticUpstream: null, etag: 'r' }
  let n = 0
  const cloud = {
    registry, targetId: () => 'resource',
    findRun: async () => n ? run : null,
    startRun: async () => { calls.push('build'); n++ },
    getRun: async () => ({ status: 'Succeeded', runId: run, outputImages: [image] }),
    publishedDigest: async () => digest,
    app: async () => structuredClone(aca),
    revision: async (_r, rev) => ({ ready: true, image: rev === 'old' ? 'old-image' : `${registry}/${app}@${digest}` }),
    candidate: async (_r, _d, rev, _old, etag) => {
      assert.equal(etag, aca.etag); calls.push('candidate')
      assert.deepEqual(aca.traffic, [{ revisionName: 'old', weight: 100 }])
      aca = { ...aca, etag: 'c', revision: rev, change: `${id}/candidate` }
    },
    traffic: async (_r, traffic, etag, step) => {
      assert.equal(etag, aca.etag); calls.push(`traffic:${traffic[0].revisionName}`)
      aca = { ...aca, traffic, etag: `${aca.etag}t`, change: `${id}/${step}` }
    },
    probe: async () => { calls.push('probe') },
  }
  return { record, calls, cloud, polls: 2, pause: async () => {}, getAca: () => aca, save: async patch => Object.assign(record, structuredClone(patch)),
    guard: async () => {}, authorize: async () => appRow, target: async () => ({resourceId:'resource',originDeploymentId:id}), claimTarget: async () => {},
    link: async (_r, value, etag) => {
      assert.equal(etag, appRow.etag); calls.push('link'); appRow = { staticUpstream: value, etag: 'r2' }; return 'r2'
    },
  }
}

test('pins before creating candidate, probes before switching and linking', async () => {
  const f = fixture()
  await runDeployment(f)
  assert.equal(f.record.status, 'succeeded')
  assert.equal(f.record.digest, digest)
  assert.deepEqual(f.calls, ['build', 'traffic:old', 'candidate', 'probe', `traffic:${f.getAca().revision}`, 'link'])
})

test('Gateway submission mode checkpoints a request and waits without issuing a worker PUT', async () => {
  const f = fixture()
  f.cloud.gatewayBuild = true
  f.cloud.findRun = async () => f.record.gatewayBuildRequested ? run : null
  await runDeployment(f)
  assert.equal(f.record.status, 'succeeded')
  assert.ok(!f.calls.includes('build'))
})

test('build runs without a worker Blob adapter; only the trusted Task needs source access', async () => {
  const f = fixture()
  f.cloud.checkSource = async () => { throw Error('worker has no Blob access') }
  await runDeployment(f)
  assert.equal(f.record.status, 'succeeded')
})

test('an equivalent Gateway-normalized upstream is never rewritten on redeployment', async () => {
  const f = fixture()
  f.authorize = async () => ({ staticUpstream: 'https://internal/', etag: 'r' })
  await runDeployment(f)
  assert.equal(f.record.status, 'succeeded')
  assert.ok(!f.calls.includes('link'))
})

test('normalization during a final read does not break conditional link rollback', async () => {
  const f = fixture(), authorize = f.authorize, revision = f.cloud.revision
  f.authorize = async r => {
    const row = await authorize(r)
    return { ...row, staticUpstream: row.staticUpstream && `${row.staticUpstream}/` }
  }
  f.cloud.revision = async (r, rev) => f.calls.includes('link') ? null : revision(r, rev)
  await runDeployment(f)
  assert.equal(f.record.status, 'failed')
  assert.deepEqual(f.calls.filter(c => c === 'link'), ['link', 'link'])
  assert.deepEqual(f.getAca().traffic, [{ revisionName: 'old', weight: 100 }])
})

test('non-root, credentialed, query and fragment upstreams are not comparable even when identical', async () => {
  for (const upstream of ['https://internal/sub', 'https://internal/./', 'https://internal//',
    'https://user@internal', 'https://@internal', 'https://internal?', 'https://internal#', 'https://internal\\', 'http://internal']) {
    const f = fixture()
    f.getAca().upstream = upstream
    f.authorize = async () => ({ staticUpstream: upstream, etag: 'r' })
    await runDeployment(f)
    assert.equal(f.record.status, 'failed', upstream)
    assert.ok(!f.calls.includes('candidate'))
  }
})

test('lost submission with no remote evidence retains lock; never resubmits', async () => {
  const f = fixture()
  f.cloud.startRun = async () => { f.calls.push('build'); throw Error('lost response') }
  await runDeployment(f)
  await runDeployment(f)
  assert.equal(f.record.status, 'needsOperator')
  assert.deepEqual(f.calls, ['build'])
})

test('unmapped existing app is never adopted', async () => {
  const f = fixture(); f.target = async () => null
  await runDeployment(f)
  assert.equal(f.record.status, 'failed')
  assert.deepEqual(f.calls, ['build'])
})

test('failed probe preserves working revision', async () => {
  const f = fixture(); f.cloud.probe = async () => { throw Error('invalid candidate') }
  await runDeployment(f)
  assert.equal(f.record.status, 'failed')
  assert.deepEqual(f.getAca().traffic, [{ revisionName: 'old', weight: 100 }])
  assert.ok(!f.calls.includes('link'))
})

test('recovers persisted submission from exact remote run without a second build', async () => {
  const f = fixture()
  f.record.workerState = { submitted: true }; f.record.status = 'building'
  f.cloud.findRun = async () => run
  await runDeployment(f)
  assert.equal(f.record.status, 'succeeded')
  assert.ok(!f.calls.includes('build'))
})

test('new internal target is recorded only after the created app proves its origin', async () => {
  const f = fixture()
  let mapping, cur
  f.target = async () => mapping
  f.claimTarget = async (_app, id) => { f.calls.push('map'); mapping = id }
  f.cloud.app = async () => cur
  f.cloud.candidate = async (_r, _d, rev, old) => {
    assert.equal(old, null)
    cur = { id: 'resource', etag: 'a', upstream: 'https://internal', revision: rev,
      origin: 'wrong-origin', traffic: [{ revisionName: rev, weight: 100 }] }
  }
  await runDeployment(f)
  assert.equal(f.record.status, 'needsOperator')
  assert.ok(!mapping && !f.calls.includes('link'))
})

test('new application is claimed before probing, switching, and linking', async () => {
  const f = fixture()
  let mapping, cur
  f.target = async () => mapping
  f.claimTarget = async (_app, resourceId) => {
    f.calls.push('map'); mapping = { resourceId, originDeploymentId: id }
  }
  f.cloud.app = async () => cur
  f.cloud.candidate = async (_r, _d, rev, old) => {
    assert.equal(old, null)
    cur = { id: 'resource', etag: 'a', upstream: 'https://internal', revision: rev,
      origin: id, change: `${id}/candidate`, traffic: [{ latestRevision: true, weight: 100 }] }
  }
  f.cloud.traffic = async (_r, traffic, etag, step) => {
    assert.equal(etag, cur.etag)
    cur = { ...cur, traffic, etag: 'b', change: `${id}/${step}` }
    f.calls.push(step)
  }
  await runDeployment(f)
  assert.equal(f.record.status, 'succeeded')
  assert.deepEqual(f.calls, ['build', 'map', 'probe', 'switch', 'link'])
})

test('retains the lock when another actor changed traffic after our switch', async () => {
  const f = fixture()
  f.link = async () => { throw Error('concurrent writer') }
  await runDeployment(f)
  assert.equal(f.record.status, 'needsOperator')
  assert.deepEqual(f.calls.filter(c => c === 'traffic:old'), ['traffic:old'])
})

test('resumes after candidate write and lost checkpoint without creating another revision', async () => {
  const f = fixture(), save = f.save
  let crashed = false
  f.save = async p => {
    if (!crashed && p.workerState.candidate) { crashed = true; throw Error('crash') }
    return save(p)
  }
  await assert.rejects(runDeployment(f), /LEASE_LOST/)
  assert.equal(f.record.workerState.pending, 'candidate')
  await runDeployment(f)
  assert.equal(f.record.status, 'succeeded')
  assert.equal(f.calls.filter(c => c === 'candidate').length, 1)
})

test('definite link CAS failure restores only our switched traffic', async () => {
  const f = fixture()
  f.link = async () => { throw Object.assign(Error(), { statusCode: 412 }) }
  await runDeployment(f)
  assert.equal(f.record.status, 'failed')
  assert.deepEqual(f.getAca().traffic, [{ revisionName: 'old', weight: 100 }])
})

test('uncertain rollback never overwrites a concurrent traffic change', async () => {
  const f = fixture()
  f.link = async () => { f.getAca().etag = 'someone-else'; throw Object.assign(Error(), { statusCode: 412 }) }
  await runDeployment(f)
  assert.equal(f.record.status, 'needsOperator')
  assert.equal(f.calls.filter(c => c === 'traffic:old').length, 1)
})

test('promotion or deletion before switch does not expose a failed candidate', async () => {
  for (const reason of ['promoted', 'deleted']) {
    const f = fixture(), authorize = f.authorize
    f.authorize = async r => {
      if (f.calls.includes('probe')) throw Object.assign(Error(reason), { safeCode: 'APP_NOT_AUTHORIZED' })
      return authorize(r)
    }
    await runDeployment(f)
    assert.equal(f.record.status, 'failed')
    assert.deepEqual(f.getAca().traffic, [{ revisionName: 'old', weight: 100 }])
  }
})

test('unknown ACR status and inconsistent build checkpoint require an operator', async () => {
  const f = fixture()
  f.cloud.getRun = async () => ({ status: 'Unexpected', runId: run })
  await runDeployment(f)
  assert.equal(f.record.status, 'needsOperator')
  const missing = fixture()
  missing.record.status = 'building'
  await runDeployment(missing)
  assert.equal(missing.record.status, 'needsOperator')
  assert.deepEqual(missing.calls, [])
})

test('a candidate that stopped being healthy before switching never receives traffic', async () => {
  const f = fixture(), revision = f.cloud.revision
  f.cloud.revision = async (r, rev) => rev !== 'old' && f.calls.includes('probe') ? { ready: false } : revision(r, rev)
  await runDeployment(f)
  assert.equal(f.record.status, 'failed')
  assert.ok(!f.calls.includes('link'))
  assert.deepEqual(f.calls.filter(c => c.startsWith('traffic:')), ['traffic:old'])
})
