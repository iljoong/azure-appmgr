import { randomBytes } from 'node:crypto'
import { ConfidentialClientApplication, CryptoProvider, InteractionRequiredAuthError } from '@azure/msal-node'

function codedError(code, reason) {
  return Object.assign(new Error(code), { code, reason })
}

// Log-safe summary: only an OAuth error token and an AADSTS number, never messages that could echo secrets or input.
function describe(errorName, text) {
  const name = /^[a-z_]{1,64}$/i.test(errorName ?? '') ? errorName : 'unknown_error'
  const aadsts = /AADSTS\d+/.exec(text ?? '')?.[0]
  return aadsts ? `${name} ${aadsts}` : name
}

function classifyTokenError(error) {
  if (!(error instanceof InteractionRequiredAuthError)) return 'TOKEN_UNAVAILABLE'
  const consent = error.errorCode === 'consent_required' || error.subError === 'consent_required'
    || /AADSTS65001/.test(`${error.errorMessage ?? ''} ${error.message ?? ''}`)
  return consent ? 'CONSENT_REQUIRED' : 'AUTH_REQUIRED'
}

function hasControlChar(value) {
  for (const char of value) {
    const code = char.charCodeAt(0)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isSafePath(value) {
  return value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\') && !hasControlChar(value)
}

export function safeReturnTo(value) {
  if (typeof value !== 'string' || value.length > 2048 || !isSafePath(value)) return '/'
  let decoded
  try { decoded = decodeURIComponent(value) } catch { return '/' }
  return isSafePath(decoded) ? value : '/'
}

export function createAuth(config, {
  createClient = options => new ConfidentialClientApplication(options),
  cryptoProvider = new CryptoProvider(),
  credential,
  assertionCredential,
} = {}) {
  if (config.clientAuthMode === 'fic' && !assertionCredential) throw new Error('Missing FIC assertion credential')
  const clientAssertion = async () => {
    const result = await assertionCredential.getToken('api://AzureADTokenExchange/.default')
    if (!result?.token?.trim()) throw new Error('Missing FIC assertion')
    return result.token
  }
  const clientOptions = () => ({
    auth: {
      clientId: config.clientId,
      authority: config.authority,
      ...(config.clientAuthMode === 'secret' ? { clientSecret: config.clientSecret } : { clientAssertion }),
    },
  })
  const loginClient = createClient(clientOptions())

  return {
    async beginLogin(returnTo) {
      const { verifier, challenge } = await cryptoProvider.generatePkceCodes()
      const state = randomBytes(32).toString('base64url')
      const nonce = randomBytes(32).toString('base64url')
      const scopes = [...config.loginScopes]
      const url = await loginClient.getAuthCodeUrl({
        scopes,
        redirectUri: config.redirectUri,
        state,
        nonce,
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
        responseMode: 'query',
        prompt: 'select_account',
      })
      return { url, pending: { state, nonce, verifier, returnTo, scopes } }
    },

    async completeLogin(query, pending) {
      const code = query.get('code')
      if (!pending || query.get('state') !== pending.state) throw codedError('LOGIN_FAILED', 'state mismatch')
      if (query.get('error')) throw codedError('LOGIN_FAILED', `Entra returned ${describe(query.get('error'), query.get('error_description'))}`)
      if (!code) throw codedError('LOGIN_FAILED', 'callback has no code')
      const client = createClient(clientOptions())
      try {
        const result = await client.acquireTokenByCode(
          { code, scopes: pending.scopes, redirectUri: config.redirectUri, codeVerifier: pending.verifier, state: pending.state, nonce: pending.nonce },
          { code, state: pending.state },
        )
        if (!result?.account) throw new Error('missing account')
        const username = result.account.username ?? ''
        const claims = result.idTokenClaims ?? {}
        return {
          client,
          account: result.account,
          user: {
            name: String(claims.name ?? username),
            username,
            oid: typeof claims.oid === 'string' ? claims.oid : '',
            roles: Array.isArray(claims.roles) ? claims.roles.filter(role => typeof role === 'string') : [],
          },
        }
      } catch (error) {
        throw codedError('LOGIN_FAILED', `token exchange failed: ${describe(error?.errorCode ?? error?.name, error?.errorMessage ?? error?.message)}`)
      }
    },

    async acquireToken(session, scopes) {
      try {
        const result = await session.client.acquireTokenSilent({ account: session.account, scopes })
        if (!result?.accessToken) throw new Error('missing token')
        return result.accessToken
      } catch (error) {
        throw codedError(classifyTokenError(error))
      }
    },

    // Gateway identity token for APIs registered with auth "managed-identity"; @azure/identity caches and refreshes it.
    async acquireAppToken(scopes) {
      if (!credential) throw codedError('UPSTREAM_AUTH_UNAVAILABLE', 'no gateway credential')
      try {
        const result = await credential.getToken(scopes)
        if (!result?.token) throw new Error('missing token')
        return result.token
      } catch (error) {
        throw codedError('UPSTREAM_AUTH_UNAVAILABLE', /^[A-Za-z]{1,64}$/.test(error?.name ?? '') ? error.name : 'Error')
      }
    },

    logoutUrl() {
      const url = new URL(`${config.authority}/oauth2/v2.0/logout`)
      url.searchParams.set('post_logout_redirect_uri', new URL('/', config.publicOrigin).href)
      return url.href
    },
  }
}
