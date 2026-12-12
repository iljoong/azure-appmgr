import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changeApp } from './change.mjs'
import { checkApp, CliError } from './client.mjs'
import { extractTemplate } from './extract.mjs'
import { fallbackConfig, initProject, placeProject, validateAppConfig } from './project.mjs'
import { downloadTemplate, TEMPLATE_REPOSITORY } from './template.mjs'

const updateHint = '최신 템플릿과 맞지 않으면 gwctl을 업데이트하세요.'

const existingApp = app => new CliError(`이미 있는 앱입니다: ${app}. 설정만 받으려면 gwctl apps config ${app}를 실행하세요.`)

const registeredFailure = (app, reason) => Object.assign(new CliError(
  `${reason} 앱 ${app}는 Gateway에 등록되었습니다. 프로젝트를 만들지 못했습니다. `
  + `Web에서 앱을 삭제한 뒤 다시 실행하거나, 다른 위치에서 스타터 ZIP과 gwctl apps config ${app}로 직접 구성하세요.`,
), { registered: true })

async function assertTargetFree(path) {
  try { await lstat(path) } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return
    throw new CliError(`대상 경로를 확인할 수 없습니다: ${path}`)
  }
  throw new CliError(`대상 경로가 이미 있습니다: ${path}`)
}

async function assertAppMissing(client, app) {
  try { await client.read(app) } catch (error) {
    if (error?.status === 404) return
    throw error
  }
  throw existingApp(app)
}

async function register(client, app, fields, confirm, announce) {
  try {
    return await changeApp(client, 'add', app, fields, preview => {
      announce()
      return confirm(preview)
    })
  } catch (error) {
    if (error?.status === 409) throw existingApp(app)
    throw error
  }
}

async function projectConfig(client, app, dir, body) {
  try {
    const { data } = await client.read(app, true)
    if (!validateAppConfig(data).length) return { config: data, appConfig: 'gateway' }
  } catch { /* falls back to template defaults below */ }
  const registered = { app, displayName: body.displayName ?? app, description: body.description ?? '', apis: body.apis ?? [] }
  try { return { config: await fallbackConfig(dir, registered), appConfig: 'template' } } catch (error) {
    throw registeredFailure(app, `${error.message} ${updateHint}`)
  }
}

async function place(app, dir, target, config) {
  try { await initProject(dir, config) } catch (error) {
    throw registeredFailure(app, `${error instanceof CliError ? error.message : '템플릿을 초기화하지 못했습니다.'} ${updateHint}`)
  }
  try { await placeProject(dir, target) } catch (error) {
    throw registeredFailure(app, error?.code === 'EEXIST' ? error.message : `대상 폴더를 만들 수 없습니다: ${target}`)
  }
}

export async function createProject({ client, app, fields, dryRun, confirm, cwd, fetcher = fetch, log = console.error, remove = rm }) {
  checkApp(app)
  const path = join(cwd, app)
  await assertTargetFree(path)
  await assertAppMissing(client, app)
  if (dryRun) {
    return { dryRun: true, path, templateRepository: TEMPLATE_REPOSITORY, preview: await changeApp(client, 'add', app, fields) }
  }

  const { tag, zip } = await downloadTemplate(fetcher)
  const dir = await mkdtemp(join(tmpdir(), 'gwctl-create-'))
  try {
    await extractTemplate(zip, dir)
    const result = await register(client, app, fields, confirm, () => log(`템플릿 ${tag} → ${path}`))
    if (result.applied === false) return { applied: false }
    const { config, appConfig } = await projectConfig(client, app, dir, result.body)
    await place(app, dir, path, config)
    const created = { app, path, template: tag, registered: true, appConfig }
    if (appConfig === 'template') {
      created.warning = `앱은 등록되었지만 Gateway 설정을 받지 못했습니다. gwctl apps config ${app}로 다시 받으세요.`
    }
    return created
  } finally {
    // 정리 실패가 등록 결과나 오류를 덮어쓰지 않게 한다. Windows의 EBUSY/EPERM은 재시도한다.
    await remove(dir, { recursive: true, force: true, maxRetries: 3 })
      .catch(() => log(`임시 폴더를 지우지 못했습니다. 직접 삭제하세요: ${dir}`))
  }
}
