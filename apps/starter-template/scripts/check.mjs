import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadAppConfig, validateAppConfig } from './app-config.mjs'

const RULES = [
  ['no-msal', /@azure\/msal|msal-/i],
  ['no-azure-identity', /@azure\/identity/],
  ['no-xhr', /\bXMLHttpRequest\b/],
  ['no-authorization-header', /\bauthorization\b/i],
  ['no-app-base-path', /['"`]\/app\//],
  ['no-bearer', /\bBearer\s/],
  ['no-token-storage', /(localStorage|sessionStorage)\.[a-z]+\([^)]*token/i],
  ['no-token-storage', /access_token|id_token|refresh_token/],
  ['no-cookie', /document\.cookie/],
  ['relative-api-path', /fetch\(\s*['"`]\/(?!auth\/)/],
  // paths['/api/rows'] indexes generated OpenAPI types, not a request URL
  ['relative-api-path', /(?<!\bpaths\[)['"`]\/api\//],
]
const DIRECT_FETCH = /\bfetch\(/

export function checkSources(files) {
  const violations = []
  for (const { path, text } of files) {
    const insideGateway = path.replaceAll('\\', '/').includes('src/gateway/')
    const rules = insideGateway ? RULES : [...RULES, ['no-direct-fetch', DIRECT_FETCH]]
    text.split(/\r?\n/).forEach((lineText, index) => {
      const hit = new Set()
      for (const [rule, regex] of rules) {
        if (regex.test(lineText) && !hit.has(rule)) {
          hit.add(rule)
          violations.push({ path, line: index + 1, rule })
        }
      }
    })
  }
  return violations
}

function collectSources(root) {
  return readdirSync(join(root, 'src'), { recursive: true })
    .map(entry => String(entry).replaceAll('\\', '/'))
    .filter(rel => /\.(ts|tsx)$/.test(rel) && !/\.test\.tsx?$/.test(rel) && !rel.startsWith('api/generated/'))
    .map(rel => ({ path: `src/${rel}`, text: readFileSync(join(root, 'src', rel), 'utf8') }))
}

function main() {
  let config
  try {
    config = loadAppConfig()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
  const problems = checkSources(collectSources(process.cwd())).map(v => `${v.path}:${v.line} ${v.rule}`)
  for (const message of validateAppConfig(config)) problems.push(`app.config.json ${message}`)
  if (problems.length > 0) {
    console.error(problems.join('\n'))
    process.exit(1)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
