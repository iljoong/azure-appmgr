#!/usr/bin/env node
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { openAuth } from './auth.mjs'
import { changeApp, parseChange } from './change.mjs'
import { CliError, createClient } from './client.mjs'
import { createProject } from './create.mjs'
import { parseDeployment, runDeployment } from './deployment.mjs'
import { getHelp, usage } from './help.mjs'
import { loadProfiles } from './profiles.mjs'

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

export async function main(args, dir = join(homedir(), '.gwctl'), open = openAuth) {
  const help = getHelp(args)
  if (help) return console.log(help)
  let override
  const index = args.indexOf('--profile')
  if (index !== -1) {
    if (args[0] === 'profile' || index < 2 || index !== args.length - 2 || !args[index + 1] || args[index + 1].startsWith('-')) {
      throw new CliError('auth, apps, deployments 명령 끝에 --profile <이름>을 한 번만 지정하세요.')
    }
    override = args[index + 1]
    args = args.slice(0, index)
  }
  const [group, action, arg] = args
  if (group === 'profile') {
    const profiles = await loadProfiles(dir)
    if (action === 'list' && args.length === 2) {
      console.log('  PROFILE\tTENANT ID\tGATEWAY\tALLOW APPLY')
      for (const name of profiles.names) {
        const config = profiles.get(name)
        console.log(`${name === profiles.defaultProfile ? '*' : ' '} ${name}\t${config.tenantId}\t${config.gatewayOrigin}\t${config.allowApply}`)
      }
    } else if (action === 'show' && args.length <= 3) {
      const name = arg ?? profiles.defaultProfile
      console.log(format({ name, isDefault: name === profiles.defaultProfile, ...profiles.get(name) }))
    } else if (action === 'set' && args.length === 3) {
      await profiles.set(arg)
      console.log(`기본 프로필: ${arg}`)
    } else throw new CliError(getHelp(['profile', '--help']))
    return
  }
  if (group === 'auth' && action === 'status') {
    const all = args.length === 3 && arg === '--all'
    if (args.length !== 2 && (!all || override)) throw new CliError(getHelp(['auth', 'status', '--help']))
    const profiles = await loadProfiles(dir)
    const names = all ? profiles.names : [override ?? profiles.defaultProfile]
    console.log('  PROFILE\tACCOUNT\tAUTH STATUS')
    for (const name of names) {
      const config = profiles.get(name)
      let status
      try { status = await (await open(config, dir)).status() }
      catch { status = { state: '확인 실패' } }
      const account = status.account ? format(status.account).slice(1, -1) : '-'
      console.log(`${name === profiles.defaultProfile ? '*' : ' '} ${name}\t${account}\t${status.state}`)
    }
    return
  }
  const commands = { list: 2, show: 3, config: 3 }
  const change = group === 'apps' && ['add', 'set', 'create'].includes(action) ? await parseChange(args.slice(2), action) : null
  const deployment = parseDeployment(group, action, args.slice(2))
  const writeOptions = change || (deployment?.action === 'deploy' && deployment)
  const writing = writeOptions && !writeOptions.dryRun
  const authCommand = group === 'auth' && ['login', 'logout'].includes(action) && args.length === 2
  if (!change && !deployment && !authCommand && (group !== 'apps' || !Object.hasOwn(commands, action) || args.length !== commands[action])) throw new CliError(usage)
  if (writing && !writeOptions.noConfirm && !(process.stdin.isTTY && process.stderr.isTTY)) throw new CliError('변경에는 사람이 제어하는 TTY가 필요합니다.')
  const profiles = await loadProfiles(dir)
  const name = override ?? profiles.defaultProfile
  const config = profiles.get(name)
  if (writing && !config.allowApply) throw new CliError('로컬 설정에서 쓰기가 비활성화되어 있습니다 (allowApply).')
  const auth = await open(config, dir)
  if (authCommand) {
    if (action === 'login') console.log(`[${name}] 로그인했습니다 (OID: ${await auth.login()}).`)
    else { await auth.logout(); console.log(`[${name}] gwctl에서 로그아웃했습니다.`) }
    return
  }
  const client = createClient({ ...config, profile: name }, auth.getToken)
  if (deployment) {
    const result = await runDeployment(deployment, { client, cwd: process.cwd(), log: console.error,
      confirm: deployment.noConfirm ? preview => { console.error(format(preview)); return true } : approve })
    console.log(format(result))
    if ((action === 'wait' || (action === 'deploy' && !deployment.noWait && !deployment.dryRun)) && result.status !== 'succeeded') process.exitCode = 1
  } else if (change) {
    const confirm = change.noConfirm ? preview => {
      if (action === 'create') console.error(format(preview))
      return true
    } : approve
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

if (import.meta.main) {
  try { await main(process.argv.slice(2)) } catch (error) {
    console.error(error instanceof CliError ? error.message : '명령을 완료하지 못했습니다. 설정과 Gateway 응답을 확인하세요.')
    process.exitCode = 1
  }
}
