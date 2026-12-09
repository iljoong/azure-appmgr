import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

export async function smoke(origin, configured = true, releaseId, app = 'starter') {
  const request = async (path, status, options) => {
    const response = await fetch(new URL(path, origin), {
      redirect: 'manual', signal: AbortSignal.timeout(8000), ...options,
    })
    if (response.status !== status) {
      await response.body?.cancel()
      throw new Error(`${path}: expected HTTP ${status}, received ${response.status}`)
    }
    return response
  }
  const health = await (await request(`/healthz?release=${encodeURIComponent(releaseId ?? '')}`, 200, { cache: 'no-store' })).json()
  assert.equal(health.status, 'ok')
  assert.equal(health.registry, 'ok', 'The app registry is unavailable.')
  if (releaseId && health.release !== releaseId) throw new Error('Ingress is not serving the requested release.')
  const appPath = `/app/${app}/`
  const nav = await request(appPath, 302, { headers: { accept: 'text/html' } })
  assert.equal(nav.headers.get('location'), `/auth/login?returnTo=${encodeURIComponent(appPath)}`)
  const api = await request(appPath, 401, { headers: { accept: 'application/json' } })
  assert.equal((await api.json()).code, 'AUTH_REQUIRED')
  await request('/gw/admin', 302, { headers: { accept: 'text/html' } })
  if (configured) {
    const login = await request('/auth/login', 302)
    assert.equal(new URL(login.headers.get('location') ?? '').host, 'login.microsoftonline.com')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await smoke(process.argv[2], process.argv[3] !== '--unconfigured', process.argv[4], process.env.SMOKE_APP || undefined)
}
