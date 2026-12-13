import { guid, memberLabel } from './registry/members.mjs'

const failure = (code = 'MEMBER_LOOKUP_UNAVAILABLE', status = 502) => Object.assign(new Error(code), { code, status, expose: true })

export function createGraphMemberLookup({ credential, tenantId, fetchImpl = fetch, timeoutMs = 5_000 }) {
  return async upn => {
    if (!memberLabel(upn)) throw failure('INVALID_MEMBER_DIRECTORY', 400)
    const controller = new AbortController()
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(failure()) }, timeoutMs)
    })
    try {
      return await Promise.race([timeout, (async () => {
        const result = await credential.getToken('https://graph.microsoft.com/.default')
        controller.signal.throwIfAborted()
        const claims = JSON.parse(Buffer.from(result.token.split('.')[1], 'base64url').toString('utf8'))
        if (typeof claims.tid !== 'string' || claims.tid.toLowerCase() !== tenantId.toLowerCase()) throw failure()
        const escaped = encodeURIComponent(upn.replaceAll("'", "''")).replaceAll("'", '%27')
        const url = new URL(`https://graph.microsoft.com/v1.0/users('${escaped}')`)
        url.searchParams.set('$select', 'id,userPrincipalName')
        const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${result.token}` }, signal: controller.signal, redirect: 'error' })
        if (response.status === 404) throw failure('MEMBER_NOT_FOUND', 404)
        if ([401, 403].includes(response.status)) throw failure('MEMBER_LOOKUP_FORBIDDEN', 403)
        if (response.status !== 200) throw failure()
        const user = await response.json()
        if (!guid.test(user.id) || typeof user.userPrincipalName !== 'string' || user.userPrincipalName.toLowerCase() !== upn.toLowerCase()) throw failure()
        return { oid: user.id.toLowerCase(), upn: user.userPrincipalName }
      })()])
    } catch (error) {
      throw error?.expose ? error : failure()
    } finally {
      clearTimeout(timer)
    }
  }
}
