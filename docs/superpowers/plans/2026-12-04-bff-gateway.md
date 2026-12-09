# BFF 게이트웨이 구현 계획

> **보관용 · 대체됨.** 초기 BFF 전환 계획이다. `GATEWAY_ROUTES`, Dashboard Node 중계, Azure CLI 토큰을 쓰는 L2 절차는 현재 구현이 아니다.
> [레지스트리·페어링 설계](../specs/2026-12-07-gateway-app-registry-design.md)와
> [현재 구현](../../research/single-gateway-bff-local-dev-design.md#구현-현황)을 참고한다. 아래 체크박스는 실행할 작업 목록이 아니다.

**Goal:** Entra 로그인과 토큰을 서버에서만 다루는 Node BFF 게이트웨이(external)를 추가하고, 기존 대시보드를 로그인 코드 없는 internal 앱으로 바꿔 `https://<gw>/app/dashboard1/`로 제공한다.

**Architecture:** `gateway/`는 `node:http` + `@azure/msal-node` 독립 패키지다. 세션별 MSAL ConfidentialClientApplication을 메모리에 두고, `/app/{name}/*` 요청마다 라우트 scope로 `acquireTokenSilent` 후 접두사를 제거해 업스트림으로 스트리밍 프록시한다. 대시보드는 들어온 `Authorization`만 사용하며(로컬 L2는 dev 전용 `az` 토큰 주입), 모든 경로를 상대 경로로 바꾼다.

**Tech Stack:** Node.js ≥ 22.18(`node:test`, `--experimental-strip-types`), `@azure/msal-node`, React 19 + Vite 8, Bicep, GitHub Actions, Azure Container Apps, Key Vault.

**Spec:** [BFF 게이트웨이 설계](../specs/2026-12-04-bff-gateway-design.md)

## Global Constraints

- Node ≥ 22.18. 게이트웨이 런타임 의존성은 `@azure/msal-node` 하나뿐. 프레임워크(Express 등) 금지.
- 토큰·리프레시 토큰·client secret은 브라우저 응답, 로그, 업스트림 응답, 이미지, Git에 절대 포함하지 않는다. 오류 응답은 `{ code }` JSON만(기존 `server/index.mjs` 스타일).
- 세션 쿠키: HTTPS면 `__Host-gw; Secure; HttpOnly; SameSite=Lax; Path=/`, `http://localhost`면 `gw; HttpOnly; SameSite=Lax; Path=/`. 값은 `crypto.randomBytes(32).toString('base64url')`.
- 세션 유휴 8시간, 절대 24시간, 로그인 진행 상태 10분.
- 라우트 `name`: `^[a-z0-9][a-z0-9-]*$`. 업스트림: HTTPS만, `localhost`/`127.0.0.1`/`[::1]`은 HTTP 허용, 자격 증명·쿼리·프래그먼트 금지.
- 업스트림 타임아웃 30초. 업스트림 실패 502 `{ code: 'UPSTREAM_UNAVAILABLE' }`.
- 대시보드 앱은 로그인·토큰 발급 코드를 갖지 않는다. 모든 브라우저 URL은 상대 경로(게이트웨이 `/auth/*` 제외).
- 환경 차이는 환경변수로만. 같은 이미지가 로컬·ACA에서 동작.
- 게이트웨이 ACA: `minReplicas = maxReplicas = 1`, Multiple revision + 고정 가중치(항상 한 revision 100%).
- 문서·UI 문구는 한국어(기존 README 스타일).

## Review Focus

1. **`returnTo` 오픈 리디렉트**: `//evil.com`, `/\evil.com`, `https://evil.com`, `%2F%2Fevil.com` → 모두 `/`로 대체. (Task 3 테스트)
2. **게이트웨이 쿠키/클라이언트 Authorization 누출**: 브라우저가 보낸 `Cookie`와 `Authorization: Bearer forged`는 업스트림에 도달하지 않아야 함. (Task 4 테스트)
3. **세션 만료 중 API 호출**: `acquireTokenSilent`가 `InteractionRequiredAuthError`면 XHR은 401 `{ code:'AUTH_REQUIRED', loginUrl }`, 탐색은 302 로그인, 세션은 폐기. (Task 5 테스트)
4. **경로 탈출**: `/app/dashboard1/../admin`, `/app/dashboard1/%2e%2e/x`, `/app/unknown/` → 다른 라우트나 업스트림 상위로 가지 않음(정규화 후 접두사 재검사, 미등록 404). (Task 4, 5 테스트)
5. **게이트웨이 경유 대시보드 POST**: `Host`가 내부 FQDN, `Origin`이 게이트웨이일 때 `api/rows`가 403을 내지 않아야 함(`X-Forwarded-Host` 비교). (Task 8 테스트)

---

## File Structure

| 파일 | 책임 |
|---|---|
| `gateway/package.json` | 독립 패키지, scripts `dev`/`start`/`test` |
| `gateway/src/config.mjs` | 환경변수·라우트 JSON 검증 → `GatewayConfig` |
| `gateway/src/sessions.mjs` | 메모리 세션·로그인 진행 상태 저장소, 쿠키 직렬화 |
| `gateway/src/auth.mjs` | MSAL 래퍼(로그인 URL, 코드 교환, 토큰, 로그아웃 URL), `safeReturnTo` |
| `gateway/src/proxy.mjs` | 접두사 제거 스트리밍 프록시 |
| `gateway/src/server.mjs` | HTTP 라우팅(`/`, `/auth/*`, `/healthz`, `/app/*`), 홈 HTML |
| `gateway/index.mjs` | 엔트리포인트(설정 로드, listen, 신호 처리) |
| `gateway/smoke.mjs` | 배포 스모크 |
| `gateway/Dockerfile`, `gateway/.env.example`, `gateway/README.md` | 패키징·로컬 실행 문서 |
| `server/index.mjs` | 대시보드: `/auth/*` 제거, `api/me`, 출처 검사 수정, dev 토큰 훅 |
| `server/dev-token.mjs` | L2 dev 전용 `az` 토큰 주입 |
| `server/spa-config.mjs`, `src/auth.ts`, `src/auth.test.mjs` | 삭제 |
| `src/session.ts` (+ `src/session.test.mjs`) | `api/me` 조회, 로그인/로그아웃 이동 |
| `src/dashboard-api.ts`, `src/App.tsx`, `vite.config.ts` | 상대 경로, 토큰 제거, UI 연동, base |
| `infra/keyvault.bicep`, `infra/gateway-identity.bicep`, `infra/gateway.bicep`, `infra/gateway-routes.json` | 게이트웨이 인프라 |
| `infra/app.bicep`, `infra/smoke.mjs`, `infra/release.mjs`, `infra/README.md` | 대시보드 internal 전환, 릴리스 일반화, 런북 |
| `.github/workflows/ci.yml`, `.github/workflows/deploy.yml` | 게이트웨이 CI, 대상 선택 CD |

---

### Task 1: 게이트웨이 패키지와 설정 검증

**Files:**
- Create: `gateway/package.json`, `gateway/src/config.mjs`, `gateway/src/config.test.mjs`, `gateway/.env.example`
- Modify: `eslint.config.js`(루트 lint가 `gateway/**/*.mjs`를 Node globals로 검사하도록), `.gitignore`(`gateway/.env`, `gateway/node_modules`)

**Interfaces:**
- Produces:
  ```ts
  type Route = { name: string; upstream: URL; scopes: string[] }
  type GatewayConfig = {
    publicOrigin: URL; redirectUri: string; secureCookies: boolean
    tenantId: string; clientId: string; clientSecret: string
    authority: string            // https://login.microsoftonline.com/<tenant>
    loginScopes: string[]        // ['openid','profile','offline_access', ...routes[0].scopes]
    routes: Map<string, Route>
  }
  loadConfig(env: Record<string,string|undefined>, readFile?: (p: string) => string): GatewayConfig  // throws Error(message without secret values)
  ```

- [ ] **Step 1: `gateway/package.json`** — `"type":"module"`, `engines.node >=22.18.0`, dependency `@azure/msal-node`(최신 3.x), scripts: `"dev": "node --env-file-if-exists=.env index.mjs --dev"`, `"start": "node --env-file-if-exists=.env index.mjs"`, `"test": "node --test src/*.test.mjs smoke.test.mjs"`. `cd gateway && npm install`로 lockfile 생성.
- [ ] **Step 2: 실패 테스트 작성** (`config.test.mjs`)
  - `parses routes JSON and derives redirect URI`: env `GATEWAY_PUBLIC_ORIGIN=https://gw.example.io`, `ENTRA_TENANT_ID=t1`, `ENTRA_CLIENT_ID=c1`, `ENTRA_CLIENT_SECRET=s1`, `GATEWAY_ROUTES='[{"name":"dashboard1","upstream":"https://d1.internal.example.io","scopes":["api://pg/.default"]}]'` → `redirectUri === 'https://gw.example.io/auth/callback'`, `secureCookies === true`, `routes.get('dashboard1').upstream.href === 'https://d1.internal.example.io/'`, `loginScopes` deepEqual `['openid','profile','offline_access','api://pg/.default']`.
  - `localhost origin disables secure cookies`: `http://localhost:8080` → `secureCookies === false`.
  - `reads GATEWAY_ROUTES_FILE when GATEWAY_ROUTES is unset`: `readFile` 스텁이 같은 JSON 반환.
  - `rejects invalid input without echoing secrets`: 각각 throw — 이름 `Bad_Name`, 중복 이름, `http://d1.example.io` 업스트림, `https://u:p@d1`, 업스트림 쿼리, 빈 scopes, origin에 경로 포함(`https://gw/x`), `http://gw.example.io`(비 loopback HTTP), 테넌트 `../x`, 비어 있는 secret. 모든 오류 메시지에 `s1` 미포함 assert.
- [ ] **Step 3: 실행 → FAIL** `cd gateway; npm test` → `Cannot find module './config.mjs'`
- [ ] **Step 4: `loadConfig` 구현** — 업스트림·테넌트 검증 규칙은 `server/index.mjs`의 `API_HOST`, `server/spa-config.mjs`의 tenant 규칙과 동일.
- [ ] **Step 5: 실행 → PASS**, 루트 `npm run lint` PASS
- [ ] **Step 6: `.env.example`** — 위 변수와 로컬 예시(`GATEWAY_PUBLIC_ORIGIN=http://localhost:8080`, upstream `http://localhost:5173`), `HOST`/`PORT` 주석.
- [ ] **Step 7: Commit** `feat(gateway): add package and config validation`

### Task 2: 세션 저장소와 쿠키

**Files:**
- Create: `gateway/src/sessions.mjs`, `gateway/src/sessions.test.mjs`

**Interfaces:**
- Produces:
  ```ts
  type Session = { id: string; createdAt: number; lastSeenAt: number; client: unknown; account: object; user: { name: string; username: string } }
  type Pending = { state: string; verifier: string; nonce: string; returnTo: string; createdAt: number }
  createSessionStore(opts?: { now?: () => number; idleMs?: number; absoluteMs?: number; pendingMs?: number; maxSessions?: number }): {
    create(data: Omit<Session,'id'|'createdAt'|'lastSeenAt'>): Session
    get(id: string | undefined): Session | undefined   // 만료면 삭제 후 undefined, 아니면 lastSeenAt 갱신
    destroy(id: string | undefined): void
    putPending(p: Omit<Pending,'createdAt'>): void      // key = state
    takePending(state: string | undefined): Pending | undefined  // 1회용
    sweep(): void
    size(): number
  }
  readCookie(header: string | undefined, name: string): string | undefined
  sessionCookie(name: string, value: string, secure: boolean): string        // Set-Cookie 값
  clearCookie(name: string, secure: boolean): string
  cookieName(secure: boolean): '__Host-gw' | 'gw'
  ```
  기본값: idle 8h, absolute 24h, pending 10m, `maxSessions` 10 000(초과 시 가장 오래된 세션 제거).

- [ ] **Step 1: 실패 테스트** — 가짜 `now`로: idle 8h+1ms 경과 시 `get`이 undefined, 활동하면 idle 연장되지만 24h 절대 만료는 넘지 못함, `takePending` 두 번째 호출 undefined, pending 10m 만료, `maxSessions: 2`에서 세 번째 `create` 시 첫 세션 제거, 세션 ID 43자 base64url이며 서로 다름, `sessionCookie('__Host-gw','v',true)` 정확히 `__Host-gw=v; Path=/; HttpOnly; Secure; SameSite=Lax`, `secure:false`면 `Secure` 없음, `readCookie('a=1; gw=x', 'gw') === 'x'`.
- [ ] **Step 2: 실행 → FAIL**
- [ ] **Step 3: 구현** — `Map` 두 개, `crypto.randomBytes`.
- [ ] **Step 4: 실행 → PASS**
- [ ] **Step 5: Commit** `feat(gateway): add in-memory session store`

### Task 3: MSAL 인증 래퍼

**Files:**
- Create: `gateway/src/auth.mjs`, `gateway/src/auth.test.mjs`

**Interfaces:**
- Consumes: `GatewayConfig`(Task 1)
- Produces:
  ```ts
  safeReturnTo(value: unknown): string   // '/'로 시작하고 '//' '/\' 로 시작하지 않으며 디코드 후에도 같은 규칙, 제어문자 없음. 아니면 '/'
  createAuth(config: GatewayConfig, deps?: { createClient?: (cfg) => ConfidentialClientLike; cryptoProvider?: { generatePkceCodes(): Promise<{verifier,challenge}> } }): {
    beginLogin(returnTo: string): Promise<{ url: string; pending: Omit<Pending,'createdAt'> }>
    completeLogin(query: URLSearchParams, pending: Pending): Promise<{ client; account; user: { name; username } }>  // 실패 시 Error{code:'LOGIN_FAILED'}
    acquireToken(session: Session, scopes: string[]): Promise<string>   // InteractionRequired → Error{code:'AUTH_REQUIRED'}, 그 외 Error{code:'TOKEN_UNAVAILABLE'}
    logoutUrl(): string   // `${authority}/oauth2/v2.0/logout?post_logout_redirect_uri=${publicOrigin}/`
  }
  ```
  세션마다 `createClient`로 새 ConfidentialClientApplication(`auth: { clientId, authority, clientSecret }`)을 만들어 `Session.client`에 보관한다(세션 간 캐시 격리). `beginLogin`은 임시 클라이언트로 `getAuthCodeUrl({ scopes: loginScopes, redirectUri, state, nonce, codeChallenge, codeChallengeMethod:'S256', responseMode:'query', prompt:'select_account' })`.

- [ ] **Step 1: 실패 테스트** — 가짜 클라이언트로:
  - `safeReturnTo`: `'/app/dashboard1/?y=2'` 유지; `'//evil.com'`, `'/\\evil.com'`, `'https://evil.com'`, `'/%2F%2Fevil.com'`, `'/%5Cevil.com'`, `'x'`, `undefined`, `'/a\nb'` → `'/'`.
  - `beginLogin` URL 파라미터에 state/nonce/code_challenge 포함, pending에 verifier·returnTo 저장.
  - `completeLogin`: query `state` 불일치, `error=access_denied`, `code` 없음 → `LOGIN_FAILED`; 정상 시 `acquireTokenByCode`에 `code`, `redirectUri`, `codeVerifier`, `scopes`가 전달되고 user가 `idTokenClaims.name`/`account.username`.
  - `acquireToken`: `acquireTokenSilent({ account, scopes })` 결과 accessToken 반환; `InteractionRequiredAuthError` → `AUTH_REQUIRED`; 일반 오류 → `TOKEN_UNAVAILABLE`; 오류 객체 메시지에 토큰·secret 미포함.
  - `logoutUrl()` === `https://login.microsoftonline.com/t1/oauth2/v2.0/logout?post_logout_redirect_uri=https%3A%2F%2Fgw.example.io%2F`.
- [ ] **Step 2: 실행 → FAIL**
- [ ] **Step 3: 구현** (`CryptoProvider`는 `@azure/msal-node`에서)
- [ ] **Step 4: 실행 → PASS**
- [ ] **Step 5: Commit** `feat(gateway): add MSAL confidential client wrapper`

### Task 4: 스트리밍 프록시

**Files:**
- Create: `gateway/src/proxy.mjs`, `gateway/src/proxy.test.mjs`

**Interfaces:**
- Consumes: `Route`(Task 1)
- Produces:
  ```ts
  matchRoute(pathname: string, routes: Map<string,Route>): { route: Route; prefix: string; rest: string } | { redirect: string } | undefined
    // '/app/x' → { redirect:'/app/x/' }; '/app/x/a/b' → rest '/a/b'; 디코드 후 '..' 세그먼트나 '\\' 포함 시 undefined
  proxyRequest(req, res, opts: { route: Route; rest: string; search: string; prefix: string; token: string; publicOrigin: URL; timeoutMs?: number }): Promise<void>
  ```
  요청 헤더: `cookie`, `authorization`, `host`, 홉별(`connection`, `keep-alive`, `proxy-*`, `te`, `trailer`, `transfer-encoding`, `upgrade`), 기존 `x-forwarded-*` 제거 → `authorization: Bearer <token>`, `x-forwarded-prefix: <prefix>`, `x-forwarded-host: <publicOrigin.host>`, `x-forwarded-proto: <publicOrigin.protocol without ':'>` 추가. 응답 헤더: `set-cookie`, 홉별 제거, `location`이 업스트림 출처 절대 URL이거나 `/`로 시작하면 `prefix`를 붙인 게이트웨이 상대 경로로 재작성, 그 외 출처면 제거. 응답에 `cache-control` 없으면 `private, no-store` 추가.

- [ ] **Step 1: 실패 테스트** — 로컬 업스트림 `node:http` 서버로:
  - `/app/dashboard1/api/rows?x=1` POST 본문 스트리밍, 업스트림이 받은 경로 `/api/rows?x=1`, `authorization: Bearer injected`, `x-forwarded-prefix: /app/dashboard1`, `x-forwarded-host: gw.example.io`, `cookie` 없음(브라우저가 `Cookie: gw=abc`, `Authorization: Bearer forged` 보냄).
  - 업스트림 `Set-Cookie` 제거, `Location: /next` → `/app/dashboard1/next`, `Location: https://other.example/` 제거.
  - `matchRoute`: `/app/dashboard1` → redirect `/app/dashboard1/`; `/app/dashboard1/../admin`, `/app/dashboard1/%2e%2e/x`, `/app/unknown/` → undefined.
  - 업스트림 연결 거부 → 502 `{code:'UPSTREAM_UNAVAILABLE'}`; 응답 지연 > `timeoutMs: 50` → 502.
  - 클라이언트가 요청 중단 시 업스트림 요청도 abort.
- [ ] **Step 2: 실행 → FAIL**
- [ ] **Step 3: 구현** (`node:http`/`node:https` `request`, `pipeline`)
- [ ] **Step 4: 실행 → PASS**
- [ ] **Step 5: Commit** `feat(gateway): add prefix-stripping streaming proxy`

### Task 5: 게이트웨이 HTTP 서버와 엔트리포인트

**Files:**
- Create: `gateway/src/server.mjs`, `gateway/src/server.test.mjs`, `gateway/index.mjs`

**Interfaces:**
- Consumes: Task 1–4 전체
- Produces:
  ```ts
  createGatewayServer(opts: { config: GatewayConfig; auth: ReturnType<typeof createAuth>; sessions: ReturnType<typeof createSessionStore>; releaseId?: string }): http.Server
  ```
  라우팅(스펙 표 그대로):
  - `GET /healthz` → 200 `{ status:'ok', release: releaseId }`, `no-store`.
  - `GET /` → HTML: 로그인 시 사용자 이름, 라우트 이름별 `<a href="/app/{name}/">`, `<form method="post" action="/auth/logout">`; 미로그인 시 `/auth/login` 링크. 이름은 HTML 이스케이프. CSP `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'`.
  - `GET /auth/login` → `pending` 저장 후 302 Entra URL.
  - `GET /auth/callback` → `takePending(state)` 없으면 400 `{code:'LOGIN_FAILED'}`; 성공 시 이전 세션 destroy, 새 세션 create, `Set-Cookie`, 302 `pending.returnTo`.
  - `POST /auth/logout` → 출처 검사, 세션 destroy, 쿠키 삭제, 303 `auth.logoutUrl()`. `GET /auth/logout` → 405.
  - `GET /auth/me` → 200 `{name, username}` 또는 401 `{code:'AUTH_REQUIRED'}`.
  - `/app/*` → `matchRoute`; redirect면 301; 미등록 404. 세션 없거나 `AUTH_REQUIRED`면 세션 destroy 후 탐색 요청(`sec-fetch-mode: navigate` 또는 GET+`accept`에 `text/html`)은 302 `/auth/login?returnTo=<encoded 원래 경로+쿼리>`, 그 외 401 `{code:'AUTH_REQUIRED', loginUrl:'/auth/login?returnTo=...'}`; `TOKEN_UNAVAILABLE` → 502. 비 GET/HEAD/OPTIONS는 `Origin`(없으면 `sec-fetch-site === 'same-origin'`)이 `publicOrigin`과 같아야 함, 아니면 403 `{code:'ORIGIN_NOT_ALLOWED'}`.
  - 그 외 404. 예외 시 500 `{code:'INTERNAL_ERROR'}`(기존 서버 패턴).
  - `index.mjs`: `loadConfig(process.env)` 실패 시 `console.error('Gateway configuration error: ' + message)` 후 exit 1. `HOST`/`PORT` 기본: `--dev`면 `127.0.0.1:8080`, 아니면 `0.0.0.0:3000`. `releaseId`는 `RELEASE_ID` env 또는 `release-id.txt`(있으면). 1분마다 `sessions.sweep()`(`unref`). SIGINT/SIGTERM 처리는 `server/index.mjs`와 동일.

- [ ] **Step 1: 실패 테스트** — 가짜 `auth`(beginLogin/completeLogin/acquireToken 스텁)와 로컬 업스트림으로:
  - 미로그인 `GET /app/dashboard1/`(`accept: text/html`) → 302 `/auth/login?returnTo=%2Fapp%2Fdashboard1%2F`; 미로그인 XHR → 401 + `loginUrl`.
  - 로그인 플로: `/auth/login?returnTo=/app/dashboard1/` → 302 Entra; `/auth/callback?state=<pending.state>&code=c` → 302 `/app/dashboard1/` + `Set-Cookie: gw=...`(localhost) ; 그 쿠키로 `/app/dashboard1/x` → 업스트림이 `Bearer <token>` 수신. state 재사용 → 400.
  - 로그인 시 기존 세션 쿠키가 있으면 새 ID로 교체(세션 고정 방지): 이전 ID로 요청 시 401.
  - `acquireToken`이 `AUTH_REQUIRED` throw → XHR 401, 이후 같은 쿠키도 401(세션 폐기).
  - `POST /app/dashboard1/api/rows` with `Origin: https://evil.example` → 403, 업스트림 미호출. 같은 출처 → 프록시.
  - `POST /auth/logout` → 303 logoutUrl, `Set-Cookie`에 `Max-Age=0`, 이후 `/auth/me` 401.
  - `/healthz` 200 release 포함; `/` 홈에 `<script>` 사용자 이름이 이스케이프됨; 응답 어디에도 토큰 문자열·`clientSecret` 없음.
- [ ] **Step 2: 실행 → FAIL**
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행 → PASS**
- [ ] **Step 5: Commit** `feat(gateway): add gateway server and entrypoint`

### Task 6: 게이트웨이 패키징·스모크·로컬 문서

**Files:**
- Create: `gateway/Dockerfile`, `gateway/.dockerignore`, `gateway/smoke.mjs`, `gateway/smoke.test.mjs`, `gateway/README.md`

**Interfaces:**
- Produces: `smoke(origin: string, configured?: boolean, releaseId?: string): Promise<void>` — `infra/smoke.mjs`와 같은 시그니처(Task 10의 릴리스가 대상별로 선택).

- [ ] **Step 1: 실패 테스트** (`smoke.test.mjs`) — Task 5 서버(가짜 auth, `releaseId:'r1'`)에 `smoke(url, true, 'r1')` 성공, `'r2'`면 reject.
- [ ] **Step 2: `smoke` 구현** — `/healthz` 200 + `release === releaseId`(지정 시), `GET /app/<첫 라우트>/`(`accept: text/html`, `redirect:'manual'`) 302 `/auth/login?...`, 같은 경로 `accept: application/json` 401 `AUTH_REQUIRED`, `/auth/login` 302이며 `Location` 호스트가 `login.microsoftonline.com`(configured일 때). CLI: `node smoke.mjs <origin> [--unconfigured] [releaseId]`(기존과 동일 인자 형태).
- [ ] **Step 3: 실행 → PASS**
- [ ] **Step 4: Dockerfile** — `node:24-bookworm-slim`, `npm ci --omit=dev`, `COPY index.mjs src/ smoke.mjs`, `ARG RELEASE_ID=local` → `release-id.txt`, `ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000`, `USER node`, `EXPOSE 3000`. 테스트 파일 제외.
- [ ] **Step 5: 이미지 확인** — `docker build -t gw:local gateway`; 더미 설정(`GATEWAY_PUBLIC_ORIGIN=http://localhost:18081`, upstream `http://localhost:9`, 가짜 tenant/client/secret)으로 실행 후 `node gateway/smoke.mjs http://127.0.0.1:18081 configured local` PASS. 설정 없이 실행하면 컨테이너가 exit 1이고 로그에 secret 값 없음.
- [ ] **Step 6: `gateway/README.md`** — 로컬 L1 실행(게이트웨이 앱 등록 Web 리디렉션 `http://localhost:8080/auth/callback`, `.env`), 엔드포인트 표, 라우트 추가 방법, **MVP 단일 인스턴스 주의사항·확장 시 수정사항 표**(스펙 그대로), secret 만료 관리.
- [ ] **Step 7: Commit** `feat(gateway): add container image, smoke test, and docs`

### Task 7: 대시보드 브라우저 — MSAL 제거, 상대 경로

**Files:**
- Create: `src/session.ts`, `src/session.test.mjs`
- Delete: `src/auth.ts`, `src/auth.test.mjs`
- Modify: `src/dashboard-api.ts:4,23-39`, `src/dashboard-api.test.mjs`, `src/App.tsx:6-7,186-200,410-495`, `vite.config.ts`, `package.json`(`@azure/msal-browser` 제거, test 스크립트에서 `auth.test.mjs` → `session.test.mjs`)

**Interfaces:**
- Produces:
  ```ts
  export type AuthUser = { name: string; username: string }
  export type SessionInfo = { user?: AuthUser; logoutUrl?: string }
  createSession(deps?: { fetchImpl?: typeof fetch; location?: { pathname: string; search: string; assign(url: string): void } }): {
    loadSession(signal: AbortSignal): Promise<SessionInfo>   // GET 'api/me': 200 → {user, logoutUrl}, 401 → {}, 그 외 throw Error{status}
    login(): void          // location.assign('/auth/login?returnTo=' + encodeURIComponent(pathname + search))
  }
  export const { loadSession, login } = createSession()
  createQueryRows(fetchImpl?: typeof fetch): QueryRows      // fetch('api/rows', POST JSON, Authorization 없음)
  ```
- `App.tsx`: 로그인 버튼 → `login()`, 로그아웃 → `logoutUrl`이 있을 때만 `<form method="post" action={logoutUrl}>` 버튼, `onAuthRequired` → `login()`. MSAL 관련 상태(`authPending` 등)는 `loadSession` 결과로 단순화.
- `vite.config.ts`: `defineConfig(({ command }) => ({ base: command === 'build' ? './' : (process.env.APP_BASE_PATH || '/'), ... }))`.

- [ ] **Step 1: 실패 테스트** — `session.test.mjs`: 가짜 fetch가 `'api/me'`(상대 경로, 선행 `/` 없음) 호출 확인; 401 → `{}`; 500 → reject status 500; `login()`이 `/auth/login?returnTo=%2Fapp%2Fdashboard1%2F%3Fy%3D2` 이동. `dashboard-api.test.mjs`의 `createQueryRows` 테스트를 바꿔 URL `'api/rows'`, 헤더에 `Authorization` 없음, 401 시 `onAuthRequired` 호출 유지.
- [ ] **Step 2: 실행 → FAIL** `npm test`
- [ ] **Step 3: 구현** (`src/session.ts`, `dashboard-api.ts`, `App.tsx`, `vite.config.ts`, `npm uninstall @azure/msal-browser`)
- [ ] **Step 4: 실행 → PASS** `npm test && npm run lint && npm run build`; `dist/index.html`의 자산 경로가 `./assets/`로 시작.
- [ ] **Step 5: Commit** `refactor(dashboard): drop MSAL and use relative paths behind gateway`

### Task 8: 대시보드 서버 — `/auth` 제거, `api/me`, 출처 검사, L2 dev 토큰

**Files:**
- Create: `server/dev-token.mjs`, `server/dev-token.test.mjs`
- Delete: `server/spa-config.mjs`
- Modify: `server/index.mjs`, `server/index.test.mjs`, `Dockerfile`(COPY에서 `spa-config.mjs` 제거), `.env.example`, `package.json`(test 스크립트에 `server/dev-token.test.mjs`)

**Interfaces:**
- Produces:
  ```ts
  createAppServer({ apiUrl, distDir, middleware, fetchImpl, logoutUrl = process.env.LOGOUT_URL, injectToken }?)   // entra 옵션 제거
    // injectToken?: (req) => Promise<string | undefined>  — dev에서만 전달. Authorization 없는 /api/* 요청에 'Bearer <token>' 설정
  createDevTokenProvider(opts: { scope: string; run?: (args: string[]) => Promise<string>; now?: () => number }): () => Promise<string>
    // az account get-access-token --scope <scope> --query "{t:accessToken,e:expires_on}" -o json, expires_on(초) 5분 전까지 캐시
  ```
- `GET /api/me`: Bearer 필요(없으면 401 `AUTH_REQUIRED`). JWT payload(두 번째 세그먼트) base64url 디코드, `name`/`preferred_username`(없으면 `upn`) 반환 + `logoutUrl`(설정 시). 디코드 실패 400 `INVALID_TOKEN`. 표시 전용 — 주석으로 명시.
- 출처 검사: 비교 대상 호스트 = `x-forwarded-host`가 있으면 그 값, 없으면 `host`.
- `/auth/*` 전용 분기 삭제(SPA 폴백 대상이 됨).
- dev 모드(`--dev`)에서 `DEV_API_SCOPE`가 있으면 `injectToken = createDevTokenProvider({ scope })`. `--dev`가 아닌데 `DEV_API_SCOPE`가 설정돼 있으면 시작 거부(오류 출력, exit 1). dev 모드에서 `X-Forwarded-Prefix`가 있고 `req.url`이 `APP_BASE_PATH`로 시작하지 않으면 Vite 미들웨어 전에 `req.url = APP_BASE_PATH 기준 경로`로 복원(L1에서 Vite dev가 `/app/dashboard1/`를 base로 사용). Vite HMR은 `hmr: { server, clientPort: port }`로 앱 포트에 직접 연결.

- [ ] **Step 1: 실패 테스트**
  - `index.test.mjs`: 기존 `/auth/config` 테스트 2개 삭제. 추가: `api/me`가 `name`/`preferred_username`/`logoutUrl` 반환, 토큰 없으면 401, 형식 오류 400; `POST /api/rows` with `Host: d1.internal`, `X-Forwarded-Host: gw.example.io`, `Origin: https://gw.example.io` → 업스트림 호출(Review Focus 5); `X-Forwarded-Host: gw.example.io`, `Origin: https://evil.example` → 403; `injectToken` 제공 시 Authorization 없는 `api/rows`가 `Bearer dev-token`으로 중계, Authorization이 있으면 덮어쓰지 않음.
  - `dev-token.test.mjs`: `run` 스텁 호출 인자 정확히 `['account','get-access-token','--scope','api://pg/.default','--query','{t:accessToken,e:expires_on}','-o','json']`; 캐시 재사용; 만료 5분 전 재호출; `run` 실패 시 Error 메시지에 stdout 미포함.
- [ ] **Step 2: 실행 → FAIL**
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행 → PASS** `npm test && npm run lint`
- [ ] **Step 5: `.env.example`·README 갱신** — `ENTRA_*` 삭제; `LOGOUT_URL=/auth/logout`(L1/ACA), `APP_BASE_PATH=/app/dashboard1/`(L1 전용), `DEV_API_SCOPE=api://<pgapi>/.default`(L2 전용). README의 "Entra 사용자 인증 설정" 섹션을 "게이트웨이 뒤에서 실행"·"로컬 개발 L1/L2"·"로컬과 ACA에서 코드 수정 없이 동작하기 위한 규칙"(스펙 4개 규칙)으로 교체. L2 사전 조건: pgapi API 앱 등록 **Expose an API → Authorized client applications**에 Azure CLI `04b07795-8ddb-461a-bbee-02f9e1bf7b46` 추가, `az login`.
- [ ] **Step 6: 수동 확인(L2)** — `.env`에 `DEV_API_SCOPE`만 설정, `npm run dev` → `http://localhost:5173` 새로고침으로 데이터 조회, 사용자 이름 표시, 로그아웃 버튼 미표시.
- [ ] **Step 7: Commit** `refactor(dashboard): trust gateway bearer token and add dev token injection`

### Task 9: 인프라 — Key Vault, 게이트웨이, 대시보드 internal

**Files:**
- Create: `infra/keyvault.bicep`, `infra/gateway-identity.bicep`, `infra/gateway.bicep`, `infra/gateway-routes.json`
- Modify: `infra/app.bicep`(params `entraTenantId`/`entraClientId`/`entraScope`/`entraRedirectUri` 삭제, env에 `LOGOUT_URL=/auth/logout` 추가), `infra/smoke.mjs`, `infra/acr-pull-role.bicep`(재사용만, 수정 불필요 시 그대로)

**Interfaces:**
- `keyvault.bicep`: params `prefix`, `location`; `Microsoft.KeyVault/vaults` `${prefix}-kv`(이름 길이 24 제한 → `take('${prefix}-kv', 24)`), `enableRbacAuthorization: true`, `enableSoftDelete: true`, `enablePurgeProtection: true`, `publicNetworkAccess: 'Enabled'`; output `vaultName`, `vaultUri`.
- `gateway-identity.bicep`: params `prefix`, `location`, `registryName`, `registryResourceGroup`, `gatewayAppName`, `registryPermissionMode`, `vaultName`; MI `${prefix}-gateway-mi`; `acr-pull-role.bicep` 모듈 재사용(appName = gatewayAppName); Vault 범위 `Key Vault Secrets User`(`4633458b-17de-408a-b874-0445c86b69e6`); output `gatewayIdentityId`, `gatewayIdentityClientId`.
- `gateway.bicep`: `app.bicep` 구조를 따르되 params `gatewayAppName`, `environmentName`, `location`, `registryName`, `registryResourceGroup`, `gatewayIdentityId`, `imageDigest`, `publicOrigin`, `entraTenantId`, `entraClientId`, `clientSecretUri`(Key Vault secret URI), `pinnedTraffic`, `workloadProfileName`, `revisionSuffix`; `configuration.secrets: [{ name: 'entra-client-secret', keyVaultUrl: clientSecretUri, identity: gatewayIdentityId }]`; env `GATEWAY_PUBLIC_ORIGIN`, `ENTRA_*`, `ENTRA_CLIENT_SECRET`(secretRef), `GATEWAY_ROUTES: loadTextContent('gateway-routes.json')`; `external: true`; scale min/max 1; readiness `/healthz`; output `fqdn`.
- `gateway-routes.json`: `[{"name":"dashboard1","upstream":"https://<dashboard-app>.internal.<defaultDomain>","scopes":["api://<pgapi-app-id>/.default"]}]` — 자리표시자는 운영자가 커밋 전 실제 값으로 교체(비밀 아님).
- `infra/smoke.mjs`(대시보드): `/auth/config`·`/auth/callback` 검사 삭제. `/` HTML 200, `api/me` 무토큰 401 `AUTH_REQUIRED`, `api/rows` 무토큰 401 유지, `release-id` 동일. `configured` 인자는 무시하되 CLI 호환 유지.

- [ ] **Step 1: Bicep 컴파일** — `foreach ($f in Get-ChildItem infra\*.bicep) { az bicep build --file $f --stdout > $null }` 오류 없음. `node -e "JSON.parse(require('fs').readFileSync('infra/gateway-routes.json','utf8'))"` 성공.
- [ ] **Step 2: 대시보드 이미지 스모크** — `docker build -t dash:local .`, 실행 후 `node infra/smoke.mjs http://127.0.0.1:18080 --unconfigured` PASS.
- [ ] **Step 3: Commit** `feat(infra): add key vault, gateway app, and internal dashboard ingress`

### Task 10: CI/CD와 배포 런북

**Files:**
- Modify: `infra/release.mjs:113-140`(main 블록만), `infra/release.test.mjs`(필요 시), `.github/workflows/ci.yml`, `.github/workflows/deploy.yml`, `infra/README.md`, `README.md`(배포 섹션 링크·아키텍처 요약)

**Interfaces:**
- `release()` 함수 시그니처·로직은 그대로. main 블록에서 `RELEASE_TARGET`(`gateway`|`dashboard1`)에 따라:
  - `app`: `gateway` → `env.GATEWAY_APP_NAME`, `dashboard1` → `env.ACA_APP_NAME`.
  - `smoke`: `gateway` → `gateway/smoke.mjs`의 `smoke`; `dashboard1` → `env.DASHBOARD_HTTP_SMOKE === 'true'`면 `infra/smoke.mjs`의 `smoke`, 아니면 `async () => console.log('HTTP smoke skipped: internal ingress; revision health verified.')`.
  - 그 외 `RELEASE_TARGET` → 오류 종료.
- `deploy.yml`: `workflow_dispatch.inputs.target`(choice: `gateway`, `dashboard1`, 필수). Build 단계: `context = target == 'gateway' ? 'gateway' : '.'`로 `docker build ... $context`. env에 `RELEASE_TARGET`, `GATEWAY_APP_NAME: ${{ vars.GATEWAY_APP_NAME }}`, `DASHBOARD_HTTP_SMOKE: ${{ vars.DASHBOARD_HTTP_SMOKE }}`. concurrency 그룹은 `aca-production-${{ inputs.target }}`.
- `ci.yml`: `npm ci --prefix gateway && npm test --prefix gateway` 추가; 기존 이미지 스모크의 Entra 설정 실행 분기 삭제(대시보드는 `--unconfigured` 한 번); 게이트웨이 이미지 빌드 + 더미 설정 실행 + `node gateway/smoke.mjs ... configured local`.

- [ ] **Step 1: 실패 테스트** — `release.mjs`에서 `selectTarget(env): { app: string; smoke: Function }`를 export하고 `release.test.mjs`에 추가: `{RELEASE_TARGET:'gateway', GATEWAY_APP_NAME:'gw'}` → app `gw`, smoke = 게이트웨이 smoke; `{RELEASE_TARGET:'dashboard1', ACA_APP_NAME:'d1'}` + `DASHBOARD_HTTP_SMOKE` 미설정 → app `d1`, no-op smoke; `'true'`면 `infra/smoke.mjs`의 smoke; 알 수 없는 target → throw.
- [ ] **Step 2: 실행 → FAIL** `node --test infra/release.test.mjs`
- [ ] **Step 3: 구현** (`release.mjs`, 워크플로)
- [ ] **Step 4: 실행 → PASS** `node --test infra/release.test.mjs`; 워크플로 YAML은 `actionlint`가 있으면 실행, 없으면 CI에서 확인.
- [ ] **Step 5: `infra/README.md` 런북 재작성** — 기존 1~4장 구조 유지, 다음을 추가·수정:
  1. Key Vault 배포(`keyvault.bicep` what-if → create), 운영자에게 `Key Vault Secrets Officer` 임시 부여 후 `az keyvault secret set --vault-name <kv> --name gateway-entra-client-secret --file <임시파일>`(셸 기록에 값 남지 않게), secret URI 확보.
  2. Entra: 게이트웨이 신규 앱 등록(Web 플랫폼, 리디렉션 `https://<gw-fqdn>/auth/callback`·`http://localhost:8080/auth/callback`), API permissions에 pgapi delegated scope + 관리자 동의, client secret 발급·만료일 기록. pgapi API 등록에 Azure CLI 사전 승인(L2).
  3. 게이트웨이 이미지 게시, `gateway-identity.bicep`, `gateway.bicep` what-if/create, FQDN 확인 후 `GATEWAY_PUBLIC_ORIGIN`·리디렉션 URI 일치 확인(최초에는 FQDN을 알기 위해 기본 도메인 규칙 `<app>.<defaultDomain>` 사용).
  4. **컷오버**(스펙 순서): 대시보드 새 이미지 + `externalIngress=false` 재배포 → internal FQDN을 `gateway-routes.json`에 반영·커밋 → `gateway.bicep` 재적용 → 브라우저 로그인·조회·로그아웃 확인 → 기존 SPA 앱 등록에서 운영 콜백 제거. 다운타임 허용 명시.
  5. 새 앱 추가 절차: 앱 ACA(internal) 배포 → `gateway-routes.json` 항목 추가 → 게이트웨이 앱 등록에 해당 API delegated 권한·동의 → `gateway.bicep` 재적용.
  6. CD: GitHub `production` 변수 `GATEWAY_APP_NAME`, `DASHBOARD_HTTP_SMOKE`(self-hosted runner가 환경 네트워크에 접근 가능할 때만 `true`) 추가. CD ID에 게이트웨이 앱 범위 `Container Apps Contributor`, 게이트웨이 이미지 저장소 push 권한 추가. 게이트웨이 배포 시 모든 사용자 세션이 끊겨 재로그인됨을 명시.
  7. MVP 단일 인스턴스 주의사항 표 링크(`gateway/README.md`).
- [ ] **Step 6: 전체 검증** — 루트 `npm test && node --test infra/release.test.mjs && npm run lint && npm run build`, `npm test --prefix gateway`, Bicep 컴파일 모두 PASS.
- [ ] **Step 7: Commit** `ci: build gateway and select deploy target; document cutover runbook`

### Task 11: 로컬 L1 종단 확인 (수동)

- [ ] **Step 1:** 대시보드 `.env`: `API_HOST`, `LOGOUT_URL=/auth/logout`, `APP_BASE_PATH=/app/dashboard1/`. 게이트웨이 `gateway/.env`: `.env.example` 기준 실제 tenant/client/secret, upstream `http://localhost:5173`.
- [ ] **Step 2:** 터미널 2개에서 `npm run dev`, `npm run dev --prefix gateway`.
- [ ] **Step 3:** `http://localhost:8080/app/dashboard1/` → 로그인 → 같은 경로로 복귀 → 새로고침 데이터 조회 → 사용자 이름 표시 → HMR 동작(소스 수정 반영) → 로그아웃 후 `/app/dashboard1/` 재접근 시 로그인으로 이동.
- [ ] **Step 4:** 브라우저 DevTools에서 `sessionStorage`/`localStorage`에 토큰 없음, 쿠키는 `gw`(HttpOnly)만, 네트워크 요청에 `Authorization` 헤더 없음 확인.
- [ ] **Step 5:** 발견 사항이 있으면 해당 Task로 돌아가 수정 후 커밋.
