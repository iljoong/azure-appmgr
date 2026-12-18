import { execFile } from 'node:child_process'
import { join, win32 } from 'node:path'
import { homedir } from 'node:os'
import { mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { InteractionRequiredAuthError, PublicClientApplication } from '@azure/msal-node'
import { CliError, guid } from './client.mjs'

const exec = promisify(execFile)
export async function launchBrowser(url, { platform = process.platform, systemRoot = process.env.SystemRoot, run = exec } = {}) {
  if (new URL(url).origin !== 'https://login.microsoftonline.com') throw new CliError('로그인 주소가 올바르지 않습니다.')
  if (platform === 'win32') {
    if (!systemRoot || !/^[a-z]:\\/i.test(systemRoot)) throw new CliError('Windows 시스템 경로를 확인할 수 없습니다.')
    const cwd = win32.join(systemRoot, 'System32')
    await run(win32.join(cwd, 'rundll32.exe'), ['url.dll,FileProtocolHandler', url], { cwd, windowsHide: true })
  } else {
    await run(platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open', [url])
  }
}

export async function openAuth(config, dir = join(homedir(), '.gwctl')) {
  const profile = createHash('sha256').update(JSON.stringify([
    config.tenantId, config.cliClientId, config.apiClientId, config.gatewayOrigin,
  ])).digest('hex')
  try {
    const { PersistenceCreator, PersistenceCachePlugin, DataProtectionScope } = await import('@azure/msal-node-extensions')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const persistence = await PersistenceCreator.createPersistence({
      cachePath: join(dir, `auth-${profile}.cache`), serviceName: 'gwctl', accountName: profile,
      dataProtectionScope: DataProtectionScope.CurrentUser, usePlaintextFileOnLinux: false,
    })
    return createAuth(config, new PublicClientApplication({
      auth: { clientId: config.cliClientId, authority: `https://login.microsoftonline.com/${config.tenantId}` },
      cache: { cachePlugin: new PersistenceCachePlugin(persistence) },
    }))
  } catch { throw new CliError('OS의 보호된 인증 저장소를 열 수 없습니다. 로그인 세션과 키 저장소를 확인하세요.') }
}

function sameAccount(a, b) {
  return a.homeAccountId === b.homeAccountId && a.localAccountId === b.localAccountId && a.tenantId === b.tenantId
}

export function createAuth(config, pca, browser = launchBrowser) {
  const cache = pca.getTokenCache()
  const scopes = [`api://${config.apiClientId}/Gateway.Management.ReadWrite`]
  let first
  async function interactive() {
    // MSAL owns the loopback listener. Ending this one-shot CLI closes it even if the browser was abandoned.
    const timer = setTimeout(() => { console.error('로그인 시간이 초과되었습니다.'); process.exit(1) }, 180_000)
    try {
      return await pca.acquireTokenInteractive({
        scopes, openBrowser: browser, prompt: 'select_account', errorTemplate: 'Sign-in failed. You can close this window.',
      })
    } catch { throw new CliError('로그인이 취소되었거나 위임 토큰을 받을 수 없습니다.') }
    finally { clearTimeout(timer) }
  }
  function checked(result, expected) {
    const a = result?.account
    if (!result?.accessToken || a?.tenantId?.toLowerCase() !== config.tenantId || !guid.test(a.localAccountId) || !a.homeAccountId
      || (expected && !sameAccount(a, expected))) {
      throw new CliError('로그인 계정 또는 테넌트가 일치하지 않습니다.')
    }
    return a
  }
  return {
    async login() {
      const selected = checked(await interactive())
      for (const a of await cache.getAllAccounts()) {
        if (!sameAccount(a, selected)) await cache.removeAccount(a)
      }
      return selected.localAccountId
    },
    async logout() {
      for (const a of await cache.getAllAccounts()) await cache.removeAccount(a)
    },
    async status() {
      const accounts = await cache.getAllAccounts()
      if (accounts.length !== 1 || accounts[0].tenantId?.toLowerCase() !== config.tenantId) return { state: '로그인 필요' }
      const [account] = accounts
      try {
        const verified = checked(await pca.acquireTokenSilent({ account, scopes }), account)
        return { state: '로그인됨', account: verified.username || verified.localAccountId }
      } catch (error) {
        if (error instanceof InteractionRequiredAuthError) return { state: '재로그인 필요' }
        throw error
      }
    },
    async getToken(access) {
      const accounts = await cache.getAllAccounts()
      if (accounts.length !== 1 || accounts[0].tenantId?.toLowerCase() !== config.tenantId) throw new CliError('먼저 gwctl auth login으로 계정을 선택하세요.')
      const [account] = accounts
      if (access === 'Write' && (!first || !sameAccount(first, account))) throw new CliError('먼저 같은 계정으로 조회하세요.')
      let result
      try { result = await pca.acquireTokenSilent({ account, scopes }) }
      catch (error) {
        if (!(error instanceof InteractionRequiredAuthError)) throw new CliError('토큰을 갱신하지 못했습니다. 연결과 로그인을 확인하세요.')
        throw new CliError('다시 인증해야 합니다. gwctl auth login을 실행하세요.')
      }
      const verified = checked(result, account)
      first ??= verified
      return { oid: verified.localAccountId, token: result.accessToken }
    },
  }
}
