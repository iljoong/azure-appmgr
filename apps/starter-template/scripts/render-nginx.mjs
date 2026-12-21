import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadAppConfig } from './app-config.mjs'

export function renderNginx(template, app) {
  return template.replaceAll('__APP_NAME__', app)
}

function main() {
  const outDir = process.argv[2]
  if (!outDir) {
    console.error('사용법: node scripts/render-nginx.mjs <outDir>')
    process.exit(1)
  }
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
  const { app } = loadAppConfig(root)
  const template = readFileSync(join(root, 'nginx.conf.template'), 'utf8')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'default.conf'), renderNginx(template, app))
  const target = join(outDir, 'html', 'app', app)
  mkdirSync(target, { recursive: true })
  cpSync(join(root, 'dist'), target, { recursive: true })
  const stage = `${target}-stage`
  mkdirSync(stage, { recursive: true })
  const html = readFileSync(join(target, 'index.html'), 'utf8')
  writeFileSync(join(stage, 'index.html'), html.replaceAll(`/app/${app}/`, `/app/${app}-stage/`))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
