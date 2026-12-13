import { createHash } from 'node:crypto'

const etagOf = record => `"${createHash('sha256').update(JSON.stringify(record)).digest('hex').slice(0, 16)}"`
const fail = code => Object.assign(new Error(code), { code })

// In-memory store with the same etag semantics as the real stores; tests may mutate data.apps/data.apis directly.
export function createMemoryStore(data = { apps: [], apis: [] }) {
  const kind = (list, key, existsCode) => ({
    list: async () => data[list].map(record => ({ ...record, etag: etagOf(record) })),
    create: async record => {
      if (data[list].some(item => item[key] === record[key])) throw fail(existsCode)
      data[list] = [...data[list], record]
      return etagOf(record)
    },
    update: async (record, etag) => {
      const current = data[list].find(item => item[key] === record[key])
      if (!current || etagOf(current) !== etag) throw fail('RECORD_MODIFIED')
      data[list] = data[list].map(item => (item === current ? record : item))
      return etagOf(record)
    },
    remove: async (name, etag) => {
      const current = data[list].find(item => item[key] === name)
      if (etag && (!current || etagOf(current) !== etag)) throw fail('RECORD_MODIFIED')
      data[list] = data[list].filter(item => item !== current)
    },
    put: async record => {
      data[list] = [...data[list].filter(item => item[key] !== record[key]), record]
      return etagOf(record)
    },
  })
  const apps = kind('apps', 'app', 'APP_EXISTS')
  const apis = kind('apis', 'name', 'API_EXISTS')
  return {
    data,
    getMemberDirectory: async () => data.memberDirectory && { ...data.memberDirectory, etag: etagOf(data.memberDirectory) },
    saveMemberDirectory: async (directory, etag) => {
      const current = data.memberDirectory
      if (!etag || (current ? etagOf(current) !== etag : etag !== '"empty"')) throw fail('RECORD_MODIFIED')
      data.memberDirectory = directory
      return etagOf(directory)
    },
    getApp: async name => (await apps.list()).find(app => app.app === name),
    listApps: apps.list,
    listApis: apis.list,
    createApp: apps.create,
    updateApp: apps.update,
    deleteApp: apps.remove,
    putApp: apps.put,
    createApi: apis.create,
    updateApi: apis.update,
    deleteApi: apis.remove,
    putApi: apis.put,
  }
}
