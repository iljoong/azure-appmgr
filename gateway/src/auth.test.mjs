import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InteractionRequiredAuthError } from '@azure/msal-node'
import { loadConfig } from './config.mjs'
import { createAuth, safeReturnTo } from './auth.mjs'

const secret = 'super-secret-value'
const config = loadConfig({
  GATEWAY_PUBLIC_ORIGIN: 'https://gw.example.io',
  ENTRA_TENANT_ID: 't1',
  ENTRA_CLIENT_ID: 'c1',
  ENTRA_CLIENT_AUTH_MODE: 'secret',
  ENTRA_CLIENT_SECRET: secret,
  REGISTRY_STORE: 'file',
  REGISTRY_FILE: 'registry.json',
})

function fakeClient(overrides = {}) {
  const calls = []
  const client = {
    calls,
    async getAuthCodeUrl(request) {
      calls.push(['getAuthCodeUrl', request])
      const url = new URL('https://login.microsoftonline.com/t1/oauth2/v2.0/authorize')
      url.searchParams.set('state', request.state)
      url.searchParams.set('nonce', request.nonce)
      url.searchParams.set('code_challenge', request.codeChallenge)
      return url.href
    },
    async acquireTokenByCode(request, payload) {
      calls.push(['acquireTokenByCode', request, payload])
      return { account: { username: 'u@example.io' }, idTokenClaims: { name: 'User Name' }, accessToken: 'tok-code' }
    },
    async acquireTokenSilent(request) {
      calls.push(['acquireTokenSilent', request])
      return { accessToken: 'tok-silent' }
    },
    ...overrides,
  }
  return client
}

function setup(overrides, authConfig = config, credentials = {}) {
  const created = []
  const auth = createAuth(authConfig, {
    ...credentials,
    createClient: options => {
      const client = fakeClient(overrides)
      created.push({ options, client })
      return client
    },
    cryptoProvider: { generatePkceCodes: async () => ({ verifier: 'ver', challenge: 'chal' }) },
  })
  return { auth, created }
}

const fic = { ...config, clientAuthMode: 'fic', clientSecret: undefined }

test('FIC uses fresh assertions for login and isolated session clients', async () => {
  const scopes = []
  const { auth, created } = setup({}, fic, {
    assertionCredential: { async getToken(scope) {
      scopes.push(scope)
      return { token: `jwt-${scopes.length}` }
    } },
  })
  const sessions = []
  for (const code of ['one', 'two']) {
    const { pending } = await auth.beginLogin('/')
    sessions.push(await auth.completeLogin(new URLSearchParams({ state: pending.state, code }), pending))
  }
  assert.equal(new Set(created.map(entry => entry.client)).size, 3)
  for (const [i, { options }] of created.entries()) {
    assert.equal(options.auth.clientId, 'c1')
    assert.equal('clientSecret' in options.auth, false)
    assert.equal(await options.auth.clientAssertion(), `jwt-${i + 1}`)
  }
  assert.equal(await created[1].options.auth.clientAssertion(), 'jwt-4')
  assert.deepEqual(scopes, Array(4).fill('api://AzureADTokenExchange/.default'))
  for (const session of sessions) {
    await auth.acquireToken(session, ['api://example/read'])
    assert.equal(session.client.calls.at(-1)[1].account, session.account)
  }
})

test('FIC rejects missing credentials and never falls back or exposes assertion errors', async () => {
  assert.throws(() => createAuth(fic), /assertion/i)
  let appCalls = 0
  for (const result of [null, { token: '' }, new Error('private-jwt')]) {
    const clients = []
    const auth = createAuth(fic, {
      credential: { async getToken() { appCalls++; return { token: 'app' } } },
      assertionCredential: { async getToken() {
        if (result instanceof Error) throw result
        return result
      } },
      createClient: ({ auth }) => {
        const client = fakeClient({
          async acquireTokenByCode() { await auth.clientAssertion(); return { account: {} } },
          async acquireTokenSilent() { await auth.clientAssertion(); return { accessToken: 'user' } },
        })
        clients.push(client)
        return client
      },
    })
    const pending = { state: 's' }
    await assert.rejects(auth.completeLogin(new URLSearchParams('state=s&code=c'), pending),
      error => error.code === 'LOGIN_FAILED' && !error.reason.includes('private-jwt'))
    await assert.rejects(auth.acquireToken({ client: clients.at(-1), account: {} }, ['read']), { code: 'TOKEN_UNAVAILABLE' })
    assert.equal(appCalls, 0)
  }
})

test('safeReturnTo keeps same-origin paths and rejects everything else', () => {
  assert.equal(safeReturnTo('/app/dashboard1/?y=2'), '/app/dashboard1/?y=2')
  for (const value of ['//evil.com', '/\\evil.com', 'https://evil.com', '/%2F%2Fevil.com', '/%5Cevil.com', 'x', undefined, '/a\nb', '/%0d%0aSet-Cookie:x', '/%E0%A4%A']) {
    assert.equal(safeReturnTo(value), '/', String(value))
  }
})

test('login requests only base scopes', async () => {
  const { auth, created } = setup()
  const { url, pending } = await auth.beginLogin('/app/todos/')
  const params = new URL(url).searchParams
  assert.equal(params.get('state'), pending.state)
  assert.equal(params.get('nonce'), pending.nonce)
  assert.equal(params.get('code_challenge'), 'chal')
  assert.equal(pending.returnTo, '/app/todos/')
  assert.ok(pending.state.length >= 32)
  const request = created[0].client.calls[0][1]
  assert.deepEqual(request.scopes, ['openid', 'profile', 'offline_access'])
  assert.equal(request.redirectUri, 'https://gw.example.io/auth/callback')
  assert.equal(request.codeChallengeMethod, 'S256')
  assert.deepEqual(created[0].options.auth, { clientId: 'c1', authority: config.authority, clientSecret: secret })
})

test('completeLogin rejects mismatched state, errors, and missing codes', async () => {
  const { auth } = setup()
  const pending = { state: 's1', nonce: 'n1', verifier: 'ver', returnTo: '/' }
  for (const query of ['state=other&code=c', 'state=s1&error=access_denied', 'state=s1']) {
    await assert.rejects(auth.completeLogin(new URLSearchParams(query), pending), { code: 'LOGIN_FAILED' })
  }
})

test('completeLogin exchanges the code with the PKCE verifier', async () => {
  const { auth } = setup()
  const { pending } = await auth.beginLogin('/app/todos/')
  await auth.beginLogin('/app/dashboard1/')
  const result = await auth.completeLogin(new URLSearchParams({ state: pending.state, code: 'abc', scope: 'api://other/Other' }), pending)
  const [, request, payload] = result.client.calls.at(-1)
  assert.equal(request.code, 'abc')
  assert.equal(request.redirectUri, 'https://gw.example.io/auth/callback')
  assert.equal(request.codeVerifier, 'ver')
  assert.deepEqual(request.scopes, ['openid', 'profile', 'offline_access'])
  // msal-node 7 validates the ID token nonce from the request, not the payload.
  assert.equal(request.nonce, pending.nonce)
  assert.equal(payload.state, pending.state)
  assert.deepEqual(result.user, { name: 'User Name', username: 'u@example.io', oid: '', roles: [] })
  assert.deepEqual(result.account, { username: 'u@example.io' })
})

test('completeLogin returns oid and roles', async () => {
  const { auth } = setup({ acquireTokenByCode: async () => ({
    account: { username: 'u@example.io' },
    idTokenClaims: { name: 'N', oid: 'o1', roles: ['Gateway.Admin'] },
  }) })
  const { pending } = await auth.beginLogin('/')
  const result = await auth.completeLogin(new URLSearchParams({ state: pending.state, code: 'abc' }), pending)
  assert.equal(result.user.oid, 'o1')
  assert.deepEqual(result.user.roles, ['Gateway.Admin'])
})

test('completeLogin maps exchange failures to LOGIN_FAILED without secrets', async () => {
  const { auth } = setup({ acquireTokenByCode: async () => { throw new Error(`bad ${secret}`) } })
  await assert.rejects(auth.completeLogin(new URLSearchParams('state=s1&code=abc'), { state: 's1', nonce: 'n', verifier: 'v', returnTo: '/' }), error => {
    assert.equal(error.code, 'LOGIN_FAILED')
    assert.ok(!error.message.includes(secret))
    return true
  })
})

test('acquireToken returns the silent access token for the session account', async () => {
  const client = fakeClient()
  const { auth } = setup()
  const token = await auth.acquireToken({ client, account: { username: 'u' } }, ['api://pg/.default'])
  assert.equal(token, 'tok-silent')
  assert.deepEqual(client.calls[0][1], { account: { username: 'u' }, scopes: ['api://pg/.default'] })
})

test('acquireToken maps MSAL errors to safe codes', async () => {
  const { auth } = setup()
  const interaction = fakeClient({ acquireTokenSilent: async () => { throw new InteractionRequiredAuthError('invalid_grant', 'expired tok-secret') } })
  await assert.rejects(auth.acquireToken({ client: interaction, account: {} }, ['s']), error => {
    assert.equal(error.code, 'AUTH_REQUIRED')
    assert.ok(!error.message.includes('tok-secret'))
    return true
  })
  const broken = fakeClient({ acquireTokenSilent: async () => { throw new Error('network tok-secret') } })
  await assert.rejects(auth.acquireToken({ client: broken, account: {} }, ['s']), error => {
    assert.equal(error.code, 'TOKEN_UNAVAILABLE')
    assert.ok(!error.message.includes('tok-secret'))
    return true
  })
})

// MSAL replaces the constructor message with a docs link, so the server detail is attached afterwards.
const withDetail = (error, detail) => Object.assign(error, { errorMessage: detail })

test('acquireAppToken uses the gateway credential and hides failure details', async () => {
  const requested = []
  const credential = {
    getToken: async scopes => {
      requested.push(scopes)
      if (scopes.includes('bad')) throw new Error('CredentialUnavailableError tok-secret')
      return { token: 'tok-mi', expiresOnTimestamp: Date.now() + 3_600_000 }
    },
  }
  const auth = createAuth(config, { createClient: () => fakeClient(), credential })
  assert.equal(await auth.acquireAppToken(['https://ai.azure.com/.default']), 'tok-mi')
  assert.deepEqual(requested[0], ['https://ai.azure.com/.default'])
  await assert.rejects(auth.acquireAppToken(['bad']), error => {
    assert.equal(error.code, 'UPSTREAM_AUTH_UNAVAILABLE')
    assert.ok(!error.message.includes('tok-secret'))
    assert.ok(!String(error.reason).includes('tok-secret'))
    return true
  })
  const missing = createAuth(config, { createClient: () => fakeClient() })
  await assert.rejects(missing.acquireAppToken(['s']), { code: 'UPSTREAM_AUTH_UNAVAILABLE' })
})

test('classifies consent errors', async () => {
  const { auth } = setup()
  const classify = async error => {
    const client = fakeClient({ acquireTokenSilent: async () => { throw error } })
    return auth.acquireToken({ client, account: {} }, ['s']).then(() => null, caught => caught.code)
  }
  assert.equal(await classify(withDetail(new InteractionRequiredAuthError('invalid_grant'), 'AADSTS65001: no consent')), 'CONSENT_REQUIRED')
  assert.equal(await classify(new InteractionRequiredAuthError('consent_required', 'x')), 'CONSENT_REQUIRED')
  assert.equal(await classify(withDetail(new InteractionRequiredAuthError('interaction_required'), 'AADSTS50076: mfa')), 'AUTH_REQUIRED')
  assert.equal(await classify(new Error('AADSTS65001')), 'TOKEN_UNAVAILABLE')
})

test('logoutUrl returns to the gateway origin', () => {
  const { auth } = setup()
  assert.equal(auth.logoutUrl(), 'https://login.microsoftonline.com/t1/oauth2/v2.0/logout?post_logout_redirect_uri=https%3A%2F%2Fgw.example.io%2F')
})

test('completeLogin reports a safe failure reason for server logs', async () => {
  const { auth } = setup({ acquireTokenByCode: async () => {
    throw Object.assign(new Error(`AADSTS7000215: Invalid client secret provided. ${secret}`), { errorCode: 'invalid_client', errorMessage: `AADSTS7000215: Invalid client secret provided. ${secret}` })
  } })
  const pending = { state: 's1', nonce: 'n', verifier: 'v', returnTo: '/' }
  await assert.rejects(auth.completeLogin(new URLSearchParams('state=s1&code=abc'), pending), { reason: 'token exchange failed: invalid_client AADSTS7000215' })
  await assert.rejects(auth.completeLogin(new URLSearchParams('state=s1&error=consent_required&error_description=AADSTS65001%3A+The+user+has+not+consented'), pending),
    { reason: 'Entra returned consent_required AADSTS65001' })
  await assert.rejects(auth.completeLogin(new URLSearchParams('state=s1'), pending), { reason: 'callback has no code' })
})
