import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const modified = () => Object.assign(new Error('record modified'), { code: 'RECORD_MODIFIED' })
const exists = code => Object.assign(new Error('record exists'), { code })

const stored = obj => {
  const copy = { ...obj }
  delete copy.etag
  return copy
}
const etagOf = obj => `"${createHash('sha256').update(JSON.stringify(stored(obj))).digest('hex').slice(0, 16)}"`
const withEtag = obj => ({ ...obj, etag: etagOf(obj) })

export function createFileStore(path) {
  let queue = Promise.resolve()

  async function read() {
    try {
      const data = JSON.parse(await readFile(path, 'utf8'))
      return { ...data, apps: data.apps ?? [], apis: data.apis ?? [] }
    } catch (error) {
      if (error.code === 'ENOENT') return { apps: [], apis: [] }
      throw error
    }
  }

  async function write(data) {
    await mkdir(dirname(path), { recursive: true })
    const temp = `${path}.${process.pid}.tmp`
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`)
    await rename(temp, path)
  }

  // Reads, changes and writes inside one queued step so check-then-write is atomic within this process.
  const update = (kind, change) => {
    const result = queue.then(async () => {
      const data = await read()
      const outcome = change(data[kind])
      data[kind] = outcome.list
      await write(data)
      return outcome.etag
    })
    queue = result.catch(() => {})
    return result
  }

  const upsert = (key, obj) => list => {
    const record = stored(obj)
    return { list: [...list.filter(item => item[key] !== record[key]), record], etag: etagOf(record) }
  }

  const create = (key, obj, existsCode) => list => {
    const record = stored(obj)
    if (list.some(item => item[key] === record[key])) throw exists(existsCode)
    return { list: [...list, record], etag: etagOf(record) }
  }

  const replace = (key, obj, etag) => list => {
    const record = stored(obj)
    const current = list.find(item => item[key] === record[key])
    if (!current || etagOf(current) !== etag) throw modified()
    return { list: list.map(item => (item === current ? record : item)), etag: etagOf(record) }
  }

  const remove = (key, name, etag) => list => {
    const current = list.find(item => item[key] === name)
    if (etag && (!current || etagOf(current) !== etag)) throw modified()
    return { list: list.filter(item => item !== current) }
  }

  return {
    async getMemberDirectory() {
      const directory = (await read()).memberDirectory
      return directory && withEtag(directory)
    },
    saveMemberDirectory(directory, etag) {
      const result = queue.then(async () => {
        const data = await read()
        const current = data.memberDirectory
        if (!etag || (current ? etagOf(current) !== etag : etag !== '"empty"')) throw modified()
        data.memberDirectory = stored(directory)
        await write(data)
        return etagOf(data.memberDirectory)
      })
      queue = result.catch(() => {})
      return result
    },
    async getApp(name) {
      const app = (await read()).apps.find(row => row.app === name)
      return app && withEtag(app)
    },
    async listApps() { return (await read()).apps.map(withEtag) },
    async listApis() { return (await read()).apis.map(withEtag) },
    putApp: obj => update('apps', upsert('app', obj)),
    createApp: obj => update('apps', create('app', obj, 'APP_EXISTS')),
    updateApp: (obj, etag) => update('apps', replace('app', obj, etag)),
    deleteApp: (name, etag) => update('apps', remove('app', name, etag)).then(() => {}),
    putApi: obj => update('apis', upsert('name', obj)),
    createApi: obj => update('apis', create('name', obj, 'API_EXISTS')),
    updateApi: (obj, etag) => update('apis', replace('name', obj, etag)),
    deleteApi: (name, etag) => update('apis', remove('name', name, etag)).then(() => {}),
  }
}
