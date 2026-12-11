import { createRemoteJWKSet, jwtVerify } from 'jose'
import { guid } from './config.mjs'

// Only the configured tenant supplies discovery metadata. Never use a URL from a token.
function tenantKeys(issuer) {
  let keys
  async function discover() {
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, {
      redirect: 'error', signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw new Error('Discovery unavailable')
    const metadata = await response.json()
    const jwks = new URL(metadata.jwks_uri)
    if (metadata.issuer !== issuer || jwks.origin !== new URL(issuer).origin || jwks.username || jwks.password) {
      throw new Error('Unexpected discovery metadata')
    }
    return createRemoteJWKSet(jwks)
  }
  return async (...args) => {
    keys ??= discover().catch(error => { keys = undefined; throw error })
    return (await keys)(...args)
  }
}

export function createManagementVerifier({ tenantId, apiClientId, cliClientId }, { key, now = () => new Date() } = {}) {
  const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`
  const signingKey = key ?? tenantKeys(issuer)
  return async token => {
    const { payload } = await jwtVerify(token, signingKey, {
      algorithms: ['RS256'], issuer, audience: apiClientId, currentDate: now(), requiredClaims: ['exp', 'nbf'],
    })
    if (payload.ver !== '2.0' || payload.tid !== tenantId || payload.aud !== apiClientId ||
        payload.azp !== cliClientId || typeof payload.oid !== 'string' || !guid.test(payload.oid) ||
        payload.idtyp === 'app' || typeof payload.scp !== 'string' || !payload.scp.trim()) {
      throw new Error('Invalid delegated access token')
    }
    return {
      tenantId, clientId: cliClientId, oid: payload.oid.toLowerCase(), scopes: payload.scp.trim().split(/ +/),
      ...(typeof payload.preferred_username === 'string' && { username: payload.preferred_username }),
      roles: Array.isArray(payload.roles) ? payload.roles.filter(role => typeof role === 'string') : [],
    }
  }
}
