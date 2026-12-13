#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { openAuth } from './auth.mjs'
import { changeApp, parseChange } from './change.mjs'
import { CliError, createClient, validateConfig } from './client.mjs'
import { createProject } from './create.mjs'
import { parseDeployment, runDeployment } from './deployment.mjs'
import { getHelp, usage } from './help.mjs'

async function load(file, message) {
  try { return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')) }
  catch { throw new CliError(message) }
}

function format(value) {
  return JSON.stringify(value, null, 2).replace(/[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

async function approve(preview) {
  console.error(format(preview))
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return await prompt.question(`위 변경을 승인하려면 앱 ID (${preview.app})를 입력하세요: `) === preview.app
  } finally { prompt.close() }
}

async function main(args) {
  const help = getHelp(args)
  if (help) return console.log(help)
  const [group, action, arg] = args
  const commands = { list: 2, show: 3, config: 3 }
  const change = group === 'apps' && ['add', 'set', 'create'].includes(action) ? await parseChange(args.slice(2), action) : null
  const deployment = parseDeployment(group, action, args.slice(2))
  const writeOptions = change || (deployment?.action === 'deploy' && deployment)
  const writing = writeOptions && !writeOptions.dryRun
  const authCommand = group === 'auth' && ['login', 'logout'].includes(action) && args.length === 2
  if (!change && !deployment && !authCommand && (group !== 'apps' || !Object.hasOwn(commands, action) || args.length !== commands[action])) throw new CliError(usage)
  if (writing && !writeOptions.noConfirm && !(process.stdin.isTTY && process.stderr.isTTY)) throw new CliError('변경에는 사람이 제어하는 TTY가 필요합니다.')
  const config = validateConfig(await load(join(homedir(), '.gwctl', 'config.json'), '~/.gwctl/config.json 파일을 읽을 수 없습니다.'))
  if (writing && !config.allowApply) throw new CliError('로컬 설정에서 쓰기가 비활성화되어 있습니다 (allowApply).')
  const auth = await openAuth(config)
  if (authCommand) {
    if (action === 'login') console.log(`로그인했습니다 (OID: ${await auth.login()}).`)
    else { await auth.logout(); console.log('gwctl에서 로그아웃했습니다.') }
    return
  }
  const client = createClient(config, auth.getToken)
  if (deployment) {
    const result = await runDeployment(deployment, { client, cwd: process.cwd(), log: console.error,
      confirm: deployment.noConfirm ? preview => { console.error(format(preview)); return true } : approve })
    console.log(format(result))
    if ((action === 'wait' || (action === 'deploy' && !deployment.noWait && !deployment.dryRun)) && result.status !== 'succeeded') process.exitCode = 1
  } else if (change) {
    const confirm = change.noConfirm ? () => true : approve
    const result = action === 'create'
      ? await createProject({ client, app: change.app, fields: change.fields, dryRun: change.dryRun, confirm, cwd: process.cwd() })
      : await changeApp(client, action, change.app, change.fields, writing ? confirm : undefined, change.ifMatch)
    if (result.applied === false) throw new CliError('변경을 취소했습니다.')
    console.log(format(result))
    if (result.warning) {
      console.error(result.warning)
      process.exitCode = 1
    }
    if (result.registered) console.error(`다음 단계: cd ${result.app} → npm ci → npm run dev`)
  } else console.log(format((await client.read(arg, action === 'config')).data))
}

try { await main(process.argv.slice(2)) } catch (error) {
  console.error(error instanceof CliError ? error.message : '명령을 완료하지 못했습니다. 설정과 Gateway 응답을 확인하세요.')
  process.exitCode = 1
}
