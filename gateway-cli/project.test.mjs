import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CliError } from './client.mjs'
import { fallbackConfig, initProject, placeProject, validateAppConfig } from './project.mjs'
import { validateAppConfig as starterValidate } from '../apps/starter-template/scripts/app-config.mjs'

const starter = fileURLToPath(new URL('../apps/starter-template/', import.meta.url))
const FILES = ['app.config.json', 'index.html', 'package.json', 'package-lock.json']

const deploy = {
  resourceGroup: 'rg', environmentName: 'env', registryName: 'acr', pullIdentityId: 'id',
  pullIdentityResourceGroup: 'rg', workloadProfileName: 'wp', fqdn: 'todo.example.com'
}
const valid = () => ({
  app: 'todo-x', displayName: '할 일 <x> & y', description: '설명', port: 5175,
  apis: ['todos'], gatewayUrl: 'https://gw.example', deploy: { ...deploy }
})

async function withTemp(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'gwctl-project-'))
  try { await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

async function copyStarter(dir) {
  for (const file of FILES) await cp(join(starter, file), join(dir, file))
}

const readText = (dir, file) => readFile(join(dir, file), 'utf8')
const readJson = async (dir, file) => JSON.parse((await readText(dir, file)).replace(/^\uFEFF/, ''))

test('matches the starter validator', () => {
  const noFqdn = valid()
  delete noFqdn.deploy.fqdn
  const inputs = [
    valid(),
    { ...valid(), app: 'api' },
    { ...valid(), app: 'Bad_Name' },
    { ...valid(), port: 5172 },
    { ...valid(), port: 5173 },
    { ...valid(), port: 5179 },
    { ...valid(), port: 5180 },
    { ...valid(), port: '5175' },
    { ...valid(), gatewayUrl: 'http://localhost:5000' },
    { ...valid(), gatewayUrl: 'http://gw.example' },
    { ...valid(), gatewayUrl: '' },
    { ...valid(), gatewayUrl: 'not a url' },
    { ...valid(), displayName: '  ' },
    { ...valid(), description: 1 },
    { ...valid(), apis: [''] },
    { ...valid(), deploy: undefined },
    { ...valid(), deploy: [] },
    noFqdn,
    null,
    []
  ]
  for (const input of inputs) {
    assert.deepEqual(validateAppConfig(input), starterValidate(input), JSON.stringify(input))
    assert.equal(validateAppConfig(input).length === 0, starterValidate(input).length === 0)
  }
  assert.equal(validateAppConfig(valid()).length, 0)
})

test('initializes names and config', () => withTemp(async dir => {
  await copyStarter(dir)
  const before = await readJson(dir, 'package.json')
  const lockBefore = await readJson(dir, 'package-lock.json')
  const config = valid()
  await initProject(dir, config)

  const written = await readText(dir, 'app.config.json')
  assert.ok(!written.startsWith('\uFEFF'))
  assert.ok(written.endsWith('}\n'))
  assert.ok(!written.includes('\r'))
  assert.deepEqual(JSON.parse(written), config)

  assert.match(await readText(dir, 'index.html'), /<title>할 일 &lt;x&gt; &amp; y<\/title>/)

  const pkg = await readJson(dir, 'package.json')
  const lock = await readJson(dir, 'package-lock.json')
  assert.equal(pkg.name, 'todo-x')
  assert.equal(lock.name, 'todo-x')
  assert.equal(lock.packages[''].name, 'todo-x')
  assert.deepEqual(pkg.dependencies, before.dependencies)
  assert.deepEqual(lock.packages[''].dependencies, lockBefore.packages[''].dependencies)
  for (const file of ['package.json', 'package-lock.json']) {
    const text = await readText(dir, file)
    assert.ok(text.endsWith('}\n') && !text.includes('\r') && !text.startsWith('\uFEFF'))
  }
}))

test('accepts BOM and CRLF template JSON', () => withTemp(async dir => {
  await copyStarter(dir)
  for (const file of ['package.json', 'package-lock.json']) {
    const text = (await readText(dir, file)).replace(/\r?\n/g, '\r\n')
    await writeFile(join(dir, file), '\uFEFF' + text)
  }
  await initProject(dir, valid())
  assert.equal((await readJson(dir, 'package.json')).name, 'todo-x')
  assert.ok(!(await readText(dir, 'package.json')).includes('\r'))
}))

test('rejects invalid gateway config', () => withTemp(async dir => {
  await copyStarter(dir)
  const before = await Promise.all(FILES.map(file => readText(dir, file)))
  await assert.rejects(initProject(dir, { ...valid(), port: 80 }), CliError)
  assert.deepEqual(await Promise.all(FILES.map(file => readText(dir, file))), before)
}))

test('does not touch files when the template title is missing', () => withTemp(async dir => {
  await copyStarter(dir)
  await writeFile(join(dir, 'index.html'), '<html></html>')
  const before = await Promise.all(FILES.map(file => readText(dir, file)))
  await assert.rejects(initProject(dir, valid()), CliError)
  assert.deepEqual(await Promise.all(FILES.map(file => readText(dir, file))), before)
}))

test('fallback keeps template defaults', () => withTemp(async dir => {
  await copyStarter(dir)
  const template = await readJson(dir, 'app.config.json')
  const registered = { app: 'todo-x', displayName: '할 일', description: '설명', apis: ['todos'] }
  const config = await fallbackConfig(dir, registered)
  assert.equal(config.gatewayUrl, '')
  assert.equal(config.port, template.port)
  assert.deepEqual(config.deploy, template.deploy)
  for (const key of Object.keys(registered)) assert.deepEqual(config[key], registered[key])
  assert.deepEqual(validateAppConfig(config), [])
}))

test('places exclusively', async t => {
  await t.test('copies all files including hidden directories', () => withTemp(async dir => {
    const source = join(dir, 'source')
    await mkdir(join(source, '.github', 'skills'), { recursive: true })
    await writeFile(join(source, '.github', 'skills', 'a.md'), 'a')
    await writeFile(join(source, 'index.html'), 'x')
    const target = join(dir, 'target')
    await placeProject(source, target)
    assert.equal(await readText(target, '.github/skills/a.md'), 'a')
    assert.equal(await readText(target, 'index.html'), 'x')
  }))

  await t.test('refuses an existing target without touching it', () => withTemp(async dir => {
    const source = join(dir, 'source')
    const target = join(dir, 'target')
    await mkdir(source)
    await mkdir(target)
    await writeFile(join(source, 'index.html'), 'new')
    await writeFile(join(target, 'index.html'), 'old')
    await assert.rejects(placeProject(source, target), error => error instanceof CliError && error.code === 'EEXIST')
    assert.equal(await readText(target, 'index.html'), 'old')
  }))

  await t.test('removes only a target it created when copying fails', () => withTemp(async dir => {
    const source = join(dir, 'source')
    const target = join(dir, 'target')
    await mkdir(source)
    await writeFile(join(source, 'index.html'), 'x')
    const failing = async () => { throw new Error('copy failed') }
    await assert.rejects(placeProject(source, target, { cp: failing }), /copy failed/)
    await assert.rejects(stat(target), { code: 'ENOENT' })
  }))

  await t.test('surfaces EEXIST when the target appears after the pre-check', () => withTemp(async dir => {
    const source = join(dir, 'source')
    const target = join(dir, 'target')
    await mkdir(source)
    await mkdir(target)
    await writeFile(join(target, 'keep.txt'), 'keep')
    let copied = false
    await assert.rejects(placeProject(source, target, { cp: async () => { copied = true } }), { code: 'EEXIST' })
    assert.equal(copied, false)
    assert.equal(await readText(target, 'keep.txt'), 'keep')
  }))
})
