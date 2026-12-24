import { isRegistryName, validateApi, validateApp } from './validate.mjs'
import { guid, matchesOid, memberForUser, memberLabel, reconcileMembers, validateDirectory } from './members.mjs'

const adminRole = 'Gateway.Admin'
const developerRole = 'Gateway.Developer'

export const isAdmin = user => Boolean(user?.roles?.includes(adminRole))

export function isMember(app, user) {
  if (!user) return false
  const username = user.username?.toLowerCase()
  return matchesOid(app.members, user.oid) || Boolean(username && app.members.some(member =>
    typeof member === 'string' && !guid.test(member) && member.toLowerCase() === username))
}

export function canDevelop(app, user) {
  if (app.managed || app.release) {
    const dev = projectDevelopment(app)
    return Boolean(dev && canManageDevApp(dev, user))
  }
  return isAdmin(user) || isMember(app, user)
}

export const isDeveloper = user => isAdmin(user) || Boolean(user?.roles?.includes(developerRole))

export const canManageDevApp = (app, user, { oidOnly = false } = {}) => app.stage === 'dev'
  && (isAdmin(user) || (isDeveloper(user) && (oidOnly ? matchesOid(app.members, user.oid) : isMember(app, user))))

export function canAccess(app, user) {
  if (!app.enabled) return false
  if (app.stage === 'dev') return canDevelop(app, user)
  return app.access === 'all' || isAdmin(user) || isMember(app, user)
}

export function projectDevelopment(app) {
  if (app?.stage === 'dev') return app
  if (app?.stage === 'live' && app.release?.development) {
    return { ...app.release.development, app: app.app, stage: 'dev', etag: app.etag }
  }
}

export const isManagedApp = (app, deployments) => Boolean(app?.release || (deployments?.policySource === 'registry'
  ? app?.stage === 'dev' && !app.staticUpstream && app.deploymentPolicy
  : deployments?.managedApps?.has(app?.app)))

const unavailable = () => Object.assign(new Error('registry unavailable'), { code: 'REGISTRY_UNAVAILABLE' })
export const serializeStoredApp = app => ({ ...app, staticUpstream: app.staticUpstream?.href ?? null })
export function serializeApp(app) {
  const result = serializeStoredApp(app)
  delete result.release
  delete result.deploymentPolicy
  result.members = app.members.map(memberLabel).filter(Boolean)
  return result
}
export function toStored(record) {
  const stored = { ...record }
  delete stored.etag
  return stored
}
export const serializeApi = api => ({ ...api, upstream: api.upstream.href, devUpstream: api.devUpstream?.href ?? null })

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('registry load timed out')), ms) })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export function createRegistry({ store, ttlMs = 30_000, loadTimeoutMs = 5_000, now = Date.now, staticUpstreamSuffix, knownMembers = [], log = () => {} }) {
  const directorySeed = validateDirectory(knownMembers)
  let cache
  let loadedAt = -Infinity
  let loading
  let generation = 0
  let error

  const validateOptions = { staticUpstreamSuffix, now: () => new Date(now()) }
  const parseApp = raw => validateApp(raw, validateOptions)

  function parseAll(raws, validate, key, kind) {
    const map = new Map()
    for (const raw of raws) {
      try {
        const record = validate(raw)
        record.etag = raw.etag
        map.set(record[key], record)
      } catch (cause) {
        const name = typeof raw?.[key] === 'string' ? raw[key] : '(unnamed)'
        log(`registry: dropped invalid ${kind} record ${name} (${cause.code ?? 'INVALID'}${cause.field ? `:${cause.field}` : ''})`)
      }
    }
    return map
  }

  async function load() {
    const startedGeneration = generation
    try {
      const [apps, apis] = await withTimeout(Promise.all([store.listApps(), store.listApis()]), loadTimeoutMs)
      error = undefined
      // A write during this load means the loaded data may already be stale.
      if (startedGeneration !== generation && cache) return
      cache = {
        apps: parseAll(apps, parseApp, 'app', 'app'),
        apis: parseAll(apis, validateApi, 'name', 'api'),
      }
      loadedAt = startedGeneration === generation ? now() : -Infinity
    } catch {
      error = 'REGISTRY_UNAVAILABLE'
      log('registry: store unavailable (REGISTRY_UNAVAILABLE)')
      if (!cache) throw unavailable()
      loadedAt = now()
    }
  }

  function refresh() {
    loading ??= load().finally(() => { loading = undefined })
    return loading
  }

  // A warm cache is served immediately and refreshed in the background; only a cold cache waits for the store.
  async function ensure() {
    if (cache) {
      if (now() - loadedAt >= ttlMs) refresh().catch(() => {})
      return cache
    }
    await refresh()
    return cache
  }

  function invalidate() {
    generation += 1
    loadedAt = -Infinity
  }

  // Apply a successful write to the cache so a failing store reload cannot revert it.
  async function mutate(action, apply) {
    try {
      await action()
    } catch (cause) {
      // A rejected precondition means the cached record is stale; reload on the next read.
      if (['RECORD_MODIFIED', 'APP_EXISTS', 'API_EXISTS'].includes(cause?.code)) {
        invalidate()
        // A load already in flight predates the invalidation and is discarded, so wait for it and load again.
        if (loading) await loading.catch(() => {})
        await refresh().catch(() => {})
      }
      throw cause
    }
    invalidate()
    if (cache) apply(cache)
  }

  // Authorization reads never share UI refreshes or their stale-on-error fallback.
  async function authoritativeRead(read) {
    try { return await withTimeout(read(), loadTimeoutMs) } catch { throw unavailable() }
  }

  const authoritative = {
    async getApp(name) {
      if (!isRegistryName(name)) return undefined
      const raw = await authoritativeRead(() => store.getApp(name))
      return raw && parseAll([raw], parseApp, 'app', 'app').get(name)
    },
    async listApps() {
      return [...parseAll(await authoritativeRead(() => store.listApps()), parseApp, 'app', 'app').values()]
    },
    async listApis() {
      return [...parseAll(await authoritativeRead(() => store.listApis()), validateApi, 'name', 'api').values()]
    },
  }

  async function getMemberDirectory() {
    return authoritativeRead(async () => {
      const record = await store.getMemberDirectory()
      return record ? { members: validateDirectory(record.members), etag: record.etag } : { members: directorySeed, etag: '"empty"' }
    })
  }

  return {
    authoritative,
    getMemberDirectory,
    async saveMemberDirectory(members, etag) {
      const directory = { members: validateDirectory(members) }
      if (Buffer.byteLength(JSON.stringify(directory), 'utf16le') > 60_000) {
        throw Object.assign(new Error('Directory too large'), { code: 'MEMBER_DIRECTORY_TOO_LARGE', status: 413, expose: true })
      }
      let next
      try { next = await store.saveMemberDirectory(directory, etag) } catch (cause) {
        if (cause?.code === 'RECORD_MODIFIED') throw cause
        throw unavailable()
      }
      return { ...directory, etag: next }
    },
    async reconcileMembers(input, existing = [], user) {
      const self = memberForUser(user)
      const known = self?.upn ? [self] : []
      if (Array.isArray(input) && input.every(upn => typeof upn === 'string' && memberLabel(upn))) {
        const labels = new Set([...existing.map(memberLabel).filter(Boolean), ...known.map(memberLabel)].map(upn => upn.toLowerCase()))
        if (input.some(upn => !labels.has(upn.toLowerCase()))) known.push(...(await getMemberDirectory()).members)
      }
      return reconcileMembers(input, existing, known)
    },
    async getApp(name) { return (await ensure()).apps.get(name) },
    async getApi(name) { return (await ensure()).apis.get(name) },
    async listApps() { return [...(await ensure()).apps.values()] },
    async listApis() { return [...(await ensure()).apis.values()] },
    async putApp(input, actor) {
      const record = validateApp({ ...input, updatedAt: undefined, updatedBy: actor }, validateOptions)
      await mutate(async () => { record.etag = await store.putApp(toStored(serializeStoredApp(record))) }, c => c.apps.set(record.app, record))
      return record
    },
    async createApp(input, actor) {
      const record = validateApp({ ...input, updatedAt: undefined, updatedBy: actor }, validateOptions)
      if (record.app.endsWith('-stage')) throw Object.assign(new Error('Reserved app alias'), { code: 'INVALID_APP', field: 'app' })
      await mutate(async () => { record.etag = await store.createApp(toStored(serializeStoredApp(record))) }, c => c.apps.set(record.app, record))
      return record
    },
    async updateApp(input, actor, etag) {
      const record = validateApp({ ...input, updatedAt: undefined, updatedBy: actor }, validateOptions)
      await mutate(async () => { record.etag = await store.updateApp(toStored(serializeStoredApp(record)), etag) }, c => c.apps.set(record.app, record))
      return record
    },
    deleteApp: (name, etag) => mutate(() => store.deleteApp(name, etag), c => c.apps.delete(name)),
    async putApi(input) {
      const record = validateApi(input)
      await mutate(async () => { record.etag = await store.putApi(toStored(serializeApi(record))) }, c => c.apis.set(record.name, record))
      return record
    },
    async createApi(input) {
      const record = validateApi(input)
      await mutate(async () => { record.etag = await store.createApi(toStored(serializeApi(record))) }, c => c.apis.set(record.name, record))
      return record
    },
    async updateApi(input, etag) {
      const record = validateApi(input)
      await mutate(async () => { record.etag = await store.updateApi(toStored(serializeApi(record)), etag) }, c => c.apis.set(record.name, record))
      return record
    },
    deleteApi: (name, etag) => mutate(() => store.deleteApi(name, etag), c => c.apis.delete(name)),
    invalidate,
    lastError: () => error,
  }
}
