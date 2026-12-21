import { TableClient } from '@azure/data-tables'

const partitionKey = 'v1'
const directoryPartition = 'member-directory-v1'

const modified = () => Object.assign(new Error('record modified'), { code: 'RECORD_MODIFIED' })
const exists = code => Object.assign(new Error('record exists'), { code })

export function createTableStore({
  endpoint,
  credential,
  createClient = table => new TableClient(endpoint, table, credential),
  log = () => {},
}) {
  const apps = createClient('apps')
  const apis = createClient('apis')

  async function list(client) {
    const result = []
    for await (const entity of client.listEntities()) {
      if (entity.partitionKey === directoryPartition) continue
      try {
        result.push({ ...JSON.parse(entity.data), etag: entity.etag })
      } catch {
        log(`registry: skipped corrupt table row ${entity.rowKey}`)
      }
    }
    return result
  }

  const entityOf = (name, obj) => ({ partitionKey, rowKey: name, data: JSON.stringify(withoutEtag(obj)) })

  function withoutEtag(obj) {
    const copy = { ...obj }
    delete copy.etag
    return copy
  }

  const put = async (client, name, obj) => (await client.upsertEntity(entityOf(name, obj), 'Replace'))?.etag

  async function create(client, name, obj, existsCode) {
    try {
      return (await client.createEntity(entityOf(name, obj))).etag
    } catch (error) {
      if (error.statusCode === 409) throw exists(existsCode)
      throw error
    }
  }

  async function update(client, name, obj, etag) {
    if (!etag) throw modified()
    try {
      return (await client.updateEntity(entityOf(name, obj), 'Replace', { etag })).etag
    } catch (error) {
      if (error.statusCode === 412 || error.statusCode === 404) throw modified()
      throw error
    }
  }

  async function remove(client, name, etag) {
    try {
      await client.deleteEntity(partitionKey, name, etag ? { etag } : undefined)
    } catch (error) {
      if (error.statusCode === 404 && !etag) return
      if (error.statusCode === 412 || error.statusCode === 404) throw modified()
      throw error
    }
  }

  return {
    async getMemberDirectory() {
      let entity
      try { entity = await apps.getEntity(directoryPartition, 'directory') } catch (error) {
        if (error.statusCode === 404 && error.code !== 'TableNotFound') return undefined
        throw error
      }
      return { ...JSON.parse(entity.data), etag: entity.etag }
    },
    async saveMemberDirectory(directory, etag) {
      if (!etag || etag === '*') throw modified()
      const entity = { partitionKey: directoryPartition, rowKey: 'directory', data: JSON.stringify(withoutEtag(directory)) }
      try {
        const result = etag === '"empty"'
          ? await apps.createEntity(entity)
          : await apps.updateEntity(entity, 'Replace', { etag })
        return result.etag
      } catch (error) {
        if ([404, 409, 412].includes(error.statusCode)) throw modified()
        throw error
      }
    },
    async getApp(name) {
      let entity
      try {
        entity = await apps.getEntity(partitionKey, name)
      } catch (error) {
        if (error.statusCode === 404 && error.code !== 'TableNotFound') return undefined
        throw error
      }
      return { ...JSON.parse(entity.data), etag: entity.etag }
    },
    listApps: () => list(apps),
    listApis: () => list(apis),
    async fenceSettings(name, etag, deploymentId) {
      if (!etag || etag === '*') throw modified()
      try {
        await apps.updateEntity({ partitionKey, rowKey: name, settingsFence: deploymentId }, 'Merge', { etag })
      } catch (error) {
        // A changed or removed entity already rejects a delayed If-Match write.
        if (error.statusCode !== 412 && !(error.statusCode === 404 && error.code !== 'TableNotFound')) throw error
      }
    },
    putApp: obj => put(apps, obj.app, obj),
    createApp: obj => create(apps, obj.app, obj, 'APP_EXISTS'),
    updateApp: (obj, etag) => update(apps, obj.app, obj, etag),
    deleteApp: (name, etag) => remove(apps, name, etag),
    putApi: obj => put(apis, obj.name, obj),
    createApi: obj => create(apis, obj.name, obj, 'API_EXISTS'),
    updateApi: (obj, etag) => update(apis, obj.name, obj, etag),
    deleteApi: (name, etag) => remove(apis, name, etag),
  }
}
