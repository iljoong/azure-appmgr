# Gateway 앱 레지스트리·개발 페어링 Implementation Plan

> **보관용 · 레지스트리·페어링 MVP 구현 기록.** 아래 체크리스트, 워크트리, Dashboard/Todos 배포 대상은 당시 기준이다.
> 앱 단계·권한·ETag는 [후속 개발자 앱 설계](../specs/2026-12-08-gateway-developer-apps-design.md)에서 확장되었다.
> 현재 앱 경로와 절차는 [구현 현황](../../research/single-gateway-bff-local-dev-design.md#구현-현황)을 참고한다.

**Goal:** Gateway를 재시작하지 않고 앱·API를 추가하고 관리할 수 있게 동적 레지스트리, 관리 화면, 개발 페어링을 구현한다. Dashboard와 Todos는 정적 SPA로 마이그레이션해 Azure에서 검증한다.

**Architecture:** Gateway(`gateway/`, Node ESM)가 레지스트리(Table Storage 또는 JSON 파일, TTL 캐시)에서 앱·API를 조회한다. `/app/{app}/api/{api}/*`에만 token을 주입하고, 나머지 `/app/{app}/*`는 prefix를 유지한 채 앱의 nginx 정적 upstream으로 전달한다. 로컬 개발은 `packages/gateway-dev` Vite plugin이 Azure Gateway와 PKCE로 페어링하고, `X-Gateway-Dev-Session` 헤더로 API를 프록시한다.

**Tech Stack:** Node.js ≥22.18 ESM, `node:http`, `node:test`, `@azure/msal-node`, `@azure/data-tables`, `@azure/identity`, Vite 8, React 19(Dashboard), nginx(unprivileged), Bicep, GitHub Actions.

**Spec:** [Gateway 앱 레지스트리·로컬 개발 페어링 설계](../specs/2026-12-07-gateway-app-registry-design.md)

## Global Constraints

- 모든 작업은 워크트리 `C:\Users\azureuser\workshop\azure-pgapi-gw-registry`(브랜치 `copilot/gateway-registry`)에서 한다.
- Gateway 코드 스타일: 세미콜론 없음, 작은따옴표, `.mjs`, 프레임워크 추가 금지(`node:http` 유지).
- 테스트는 `node --test`, 각 패키지의 기존 테스트 파일 옆(`*.test.mjs`)에 둔다.
- token, refresh token, client secret, 세션 ID, 개발 자격증명은 로그, 오류 응답, upstream 요청 헤더(API의 `Authorization` 제외), 브라우저 응답에 절대 포함하지 않는다.
- 앱 이름 `^[a-z0-9][a-z0-9-]{1,30}$`. 예약어 `auth`, `dev`, `gw`, `api`, `app`, `healthz`.
- 로그인 scope는 `openid profile offline_access`만 쓴다.
- 레지스트리 캐시 TTL 기본 30초(`REGISTRY_CACHE_TTL_SECONDS`).
- 개발 세션: 유휴 2시간, 절대 12시간. 페어링 code 만료 60초, 1회용. callback 포트 기본 `5173-5179`(`GATEWAY_DEV_PORTS`).
- 개발 세션 헤더 이름은 `x-gateway-dev-session`.
- 관리자 앱 역할 이름은 `Gateway.Admin`.
- API 프록시 요청 본문 상한 1MB(1,048,576 bytes).
- 오류 응답 형식은 `{ "code": "<CODE>" }`(필요 시 `loginUrl`)이며 `Cache-Control: no-store`.
- 커밋 메시지 끝에 `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

## Review Focus

1. **로그인 전 레지스트리 노출:** 미로그인 사용자가 `/app/<없는앱>/`에 접근하면 존재하는 앱과 똑같이 302/401을 받아야 한다(앱 존재 여부 노출 금지, smoke도 이에 의존). → Task 4 `unauthenticated unknown app looks like known app`
2. **레지스트리 장애 중 서비스:** Table 조회가 실패해도 마지막 정상 캐시로 계속 프록시해야 하며, 관리자가 방금 바꾼 값이 장애로 되돌아가면 안 된다. → Task 1 `serves stale cache when store fails`
3. **인코딩 우회 경로:** `/app/todos/api/todo/..%2F..%2Fadmin`, `/app/todos/%2e%2e/` 등은 거부되어야 하고, 앱 경계를 넘어 다른 앱이나 API로 가면 안 된다. → Task 4 `rejects encoded traversal in api and static paths`
4. **페어링 code 탈취:** 다른 프로세스가 callback URL의 code를 가로채도 verifier 없이는 자격증명을 얻지 못하고, code는 한 번만 쓸 수 있다. → Task 6 `token exchange rejects wrong verifier and replay`
5. **멤버 제외 직후 개발 세션:** 관리 API로 멤버를 제외하면 같은 Gateway 인스턴스에서 다음 요청부터 개발 세션이 거부되어야 한다(캐시 TTL을 기다리지 않음). → Task 6 `member removal invalidates dev session immediately`

---

## File Structure

```text
gateway/
  index.mjs                     (수정) 레지스트리·개발 세션 연결
  package.json                  (수정) @azure/data-tables, @azure/identity 추가
  Dockerfile, smoke.mjs         (수정)
  scripts/seed-registry.mjs     (신규) 초기 데이터 upsert
  registry.sample.json          (신규) 로컬·seed 예시
  src/config.mjs                (재작성) 레지스트리·개발 설정
  src/auth.mjs                  (수정) 역할 claim, 오류 분류, 고정 로그인 scope
  src/sessions.mjs              (수정) 사용자별 세션 조회
  src/dev-sessions.mjs          (신규) 페어링 code·개발 자격증명
  src/registry/validate.mjs     (신규) 앱·API 레코드 검증
  src/registry/file-store.mjs   (신규) JSON 파일 저장소
  src/registry/table-store.mjs  (신규) Table Storage 저장소
  src/registry/registry.mjs     (신규) TTL 캐시 + 접근 규칙
  src/proxy.mjs                 (재작성) 경로 분류, 정적/API 프록시
  src/server.mjs                (재작성) 라우터, /app, /auth
  src/admin.mjs                 (신규) /gw/admin, /gw/api/*
  src/admin-page.mjs            (신규) 관리 화면 HTML (+ public/admin.js)
  src/pairing.mjs               (신규) /dev/pair, /dev/token
  public/admin.js               (신규) 관리 화면 스크립트(인라인 금지)
packages/gateway-dev/
  package.json, index.mjs       (신규) Vite plugin
  src/pairing.mjs, src/proxy.mjs, *.test.mjs
apps/dashboard/                 (수정) 정적 SPA, server/ 삭제, nginx
apps/todos/                     (수정) Vite multi-page, server.js 삭제, nginx
infra/registry.bicep            (신규)
infra/app.bicep, gateway.bicep, identity.bicep, release.mjs, README.md (수정)
infra/gateway-routes.json       (삭제)
.github/workflows/ci.yml, deploy.yml (수정)
manual/client-app-gateway-token-guide.md, gateway/README.md, apps/*/README.md (수정)
```

---

### Task 1: 레지스트리 (검증, 저장소, 캐시, 접근 규칙)

**Files:**
- Create: `gateway/src/registry/validate.mjs`, `file-store.mjs`, `table-store.mjs`, `registry.mjs`, 각 `*.test.mjs` (table-store는 fake TableClient로 테스트)
- Modify: `gateway/package.json` (dependencies에 `@azure/data-tables`, `@azure/identity`; test 스크립트를 `node --test src/*.test.mjs src/registry/*.test.mjs smoke.test.mjs`로)

**Interfaces:**
- Produces:
  - `validateApp(input, { staticUpstreamSuffix: string|undefined, now: () => Date }) -> AppRecord` (잘못되면 `Error` with `code: 'INVALID_APP'`, `field`)
  - `validateApi(input) -> ApiRecord` (`code: 'INVALID_API'`)
  - `AppRecord = { app, displayName, enabled, access: 'all'|'members', members: string[], apis: string[], staticUpstream: URL|null, updatedAt: string, updatedBy: string }`
  - `ApiRecord = { name, upstream: URL, devUpstream: URL|null, scopes: string[] }`
  - Store 인터페이스: `{ listApps(): Promise<object[]>, listApis(): Promise<object[]>, putApp(obj), deleteApp(name), putApi(obj), deleteApi(name) }` (원시 JSON 객체 저장, URL은 문자열)
  - `createFileStore(path) -> Store`, `createTableStore({ endpoint, credential, createClient? }) -> Store`
  - `createRegistry({ store, ttlMs = 30_000, now = Date.now, staticUpstreamSuffix, log }) -> Registry`
  - `Registry = { getApp(name): Promise<AppRecord|undefined>, getApi(name): Promise<ApiRecord|undefined>, listApps(), listApis(), putApp(input, actor), deleteApp(name, actor), putApi(input, actor), deleteApi(name, actor), invalidate(), lastError(): string|undefined }`
  - 접근 규칙(순수 함수, `registry.mjs`에서 export): `isAdmin(user)`, `isMember(app, user)`, `canAccess(app, user)`, `canDevelop(app, user)`. `user = { oid, username, roles: string[] }`.

- [ ] **Step 1: 실패하는 테스트 작성**

`validate.test.mjs`:
- `accepts a full app record`: 스펙 7.1의 todos 예시와 `staticUpstreamSuffix: '.internal.example.io'`, `staticUpstream: 'https://todos.internal.example.io'` → `staticUpstream.href === 'https://todos.internal.example.io/'`, `access` 기본값 `'all'`, `enabled` 기본값 `true`, `members`·`apis` 기본값 `[]`.
- `rejects reserved and malformed names`: `auth`, `gw`, `dev`, `api`, `app`, `healthz`, `A`, `-x`, 32자 이름 각각 `code === 'INVALID_APP'`.
- `rejects static upstream outside environment`: `https://evil.example.com`, `http://todos.internal.example.io`, `https://todos.internal.example.io/x`(경로), `https://u:p@todos.internal.example.io` → 거부. `staticUpstreamSuffix` 미설정이면 `http://127.0.0.1:5174`만 허용.
- `accepts null static upstream`.
- `validates api records`: `upstream`은 https(경로 허용)이거나 loopback http. `scopes`는 비어 있지 않고 공백 없는 문자열. `devUpstream`은 `null` 또는 같은 규칙. 이름 규칙은 앱과 같지만 예약어 검사는 하지 않음.
- `rejects unknown access value and non-string members`.

`registry.test.mjs` (메모리 fake store, 호출 횟수와 실패 스위치 포함):
- `caches within ttl and reloads after`: 첫 `getApp` 후 store 데이터 변경 → `now`를 29,999 ms 진행하면 이전 값, 30,000 ms 진행하면 새 값. store `listApps` 호출은 2회.
- `put invalidates immediately`: `putApp` 후 `getApp`이 새 값(시간 진행 없음). 레코드에 `updatedBy === actor`.
- `serves stale cache when store fails` (Review Focus 2): 로드 1회 후 store가 throw → TTL 경과 뒤 `getApp`이 마지막 값을 반환, `lastError()`에 `'REGISTRY_UNAVAILABLE'`, log 메시지에 오류 원문 없음. 첫 로드부터 실패하면 `getApp`이 `code: 'REGISTRY_UNAVAILABLE'` 오류를 throw.
- `drops invalid stored records with a log line`: 저장소에 잘못된 레코드가 섞여 있으면 그 레코드만 제외하고 앱 이름과 함께 로그.
- `access rules`: `canAccess`는 disabled → false. `access: 'all'` → 누구나. `'members'` → oid 또는 username(대소문자 무시) 일치나 `Gateway.Admin`만. `canDevelop`은 `access`와 관계없이 멤버나 관리자만.

`file-store.test.mjs`: 임시 디렉터리에 `{ "apps": [], "apis": [] }`를 만든다. put과 delete 후 파일을 다시 읽으면 반영되어 있다. 파일이 없으면 빈 목록이다. 쓰기는 임시 파일에 쓴 뒤 rename한다.

`table-store.test.mjs`: fake `createClient(table) → { listEntities(), upsertEntity(e, 'Replace'), deleteEntity(pk, rk) }`. 엔터티 `{ partitionKey: 'v1', rowKey: name, data: JSON.stringify(obj) }`. 테이블 `apps`, `apis`. 삭제 시 404는 무시한다.

- [ ] **Step 2: 실패 확인**

Run: `npm --prefix gateway test`
Expected: FAIL (모듈 없음)

- [ ] **Step 3: 구현**

`npm --prefix gateway install @azure/data-tables @azure/identity`. table-store 기본 `createClient`는 `new TableClient(endpoint, table, credential)`이다. registry는 앱과 API 목록을 함께 로드해 `Map`으로 캐시한다. 동시 요청은 진행 중인 로드 Promise 하나를 공유한다.

- [ ] **Step 4: 통과 확인**

Run: `npm --prefix gateway test`
Expected: 새 테스트와 기존 테스트 모두 PASS (기존 모듈은 이 작업에서 수정하지 않는다)

- [ ] **Step 5: Commit** — `feat(gateway): add app registry with ttl cache`

---

### Task 2: 설정과 인증 변경

**Files:**
- Modify: `gateway/src/config.mjs`, `config.test.mjs`, `gateway/src/auth.mjs`, `auth.test.mjs`, `gateway/.env.example`

**Interfaces:**
- Produces:
  - `loadConfig(env) -> { publicOrigin: URL, redirectUri, secureCookies, tenantId, clientId, clientSecret, authority, loginScopes: ['openid','profile','offline_access'], registry: { store: 'table'|'file', tableEndpoint?: string, file?: string, ttlMs: number }, staticUpstreamSuffix?: string, devPorts: Set<number> }`
  - `auth.beginLogin(returnTo) -> { url, pending }` (route scope 인자 제거)
  - `auth.completeLogin(query, pending) -> { client, account, user: { name, username, oid, roles: string[] } }` — `oid`, `roles`는 `idTokenClaims`에서 가져온다(없으면 `''`, `[]`)
  - `auth.acquireToken(session, scopes) -> string`. 실패 시 `code`는 `'CONSENT_REQUIRED'`(InteractionRequired이면서 `errorCode`/`subError`가 `consent_required`이거나 메시지에 `AADSTS65001`), `'AUTH_REQUIRED'`(그 밖의 InteractionRequired), `'TOKEN_UNAVAILABLE'`
- 삭제: `GATEWAY_ROUTES`, `GATEWAY_ROUTES_FILE`, `parseRoutes`

- [ ] **Step 1: 실패하는 테스트 작성**

`config.test.mjs`(기존 route 테스트 교체):
- `defaults`: `REGISTRY_STORE=file`, `REGISTRY_FILE=registry.json` → `ttlMs === 30_000`, `devPorts`에 5173과 5179가 있고 5180은 없음.
- `table store requires https endpoint`: `REGISTRY_STORE=table`이고 endpoint가 없거나 `http://x`이면 throw.
- `parses dev port ranges and lists`: `'5173,5200-5201'` → {5173, 5200, 5201}. `'0'`, `'70000'`, `'a'` → throw.
- `parses ttl`: `REGISTRY_CACHE_TTL_SECONDS=5` → 5000, 음수 → throw.
- `static upstream suffix must start with dot`.
- `ignores GATEWAY_ROUTES`(남아 있어도 오류 없이 무시).

`auth.test.mjs`(기존 fake MSAL 스타일):
- `login requests only base scopes`: `getAuthCodeUrl`의 `scopes`가 정확히 `['openid','profile','offline_access']`.
- `completeLogin returns oid and roles`: `idTokenClaims: { name, oid: 'o1', roles: ['Gateway.Admin'] }` → `user.oid === 'o1'`, `user.roles`가 `['Gateway.Admin']`.
- `classifies consent errors`: `new InteractionRequiredAuthError('invalid_grant', 'AADSTS65001: ...')` → `CONSENT_REQUIRED`. `errorCode: 'consent_required'` → `CONSENT_REQUIRED`. `'interaction_required'` + `AADSTS50076` → `AUTH_REQUIRED`. 일반 Error → `TOKEN_UNAVAILABLE`.

- [ ] **Step 2: 실패 확인** — `npm --prefix gateway test` FAIL
- [ ] **Step 3: 구현** — `config.mjs`의 `httpUrl`, `required`는 유지한다. `.env.example`을 7.5절 변수로 갱신한다.
- [ ] **Step 4: 통과 확인** — config, auth 테스트 PASS. server 테스트는 Task 4에서 교체하므로 이 커밋에서는 server.test.mjs가 깨질 수 있다. 이 경우 Task 3·4를 같은 PR 범위에서 이어서 진행하고 **Task 4 완료 시 전체 PASS**를 확인한다.
- [ ] **Step 5: Commit** — `feat(gateway): load registry config and classify consent errors`

---

### Task 3: 경로 분류와 프록시 분리

**Files:**
- Modify: `gateway/src/proxy.mjs`, `gateway/src/proxy.test.mjs`

**Interfaces:**
- Produces:
  - `parseAppPath(pathname) -> undefined | { app: string, redirect: string } | { app, kind: 'api', api: string, rest: string } | { app, kind: 'static', rest: string }`
    - `/app/todos` → `{ app, redirect: '/app/todos/' }`
    - `/app/todos/api/todo/api/todos` → `{ kind: 'api', api: 'todo', rest: '/api/todos' }`
    - `/app/todos/api/todo` → `{ kind:'api', api:'todo', rest:'/' }`
    - `/app/todos/api/` 또는 `/app/todos/api` → `undefined`(API 이름 없음)
    - `/app/todos/x.js` → `{ kind:'static', rest:'/app/todos/x.js' }` (**prefix 포함 전체 경로**)
    - 퍼센트 디코딩 실패, 디코딩 후 `.`·`..` 세그먼트나 `\`, 디코딩된 `/`(`%2F`)가 있으면 → `undefined`
  - `proxyRequest(req, res, { target: URL, rest: string, search: string, token?: string, forwarded?: { prefix, publicOrigin }, maxBodyBytes?: number, timeoutMs = 30_000, rewriteBase?: string }) -> Promise<void>`
    - `token`이 있으면 `authorization: Bearer <token>`, 없으면 `authorization` 헤더를 제거한다. `cookie`와 `x-gateway-dev-session`은 항상 제거한다.
    - `forwarded`가 있을 때만 `x-forwarded-prefix/host/proto`를 붙인다(정적 경로 전용).
    - `maxBodyBytes`를 넘으면 `413 { code: 'REQUEST_TOO_LARGE' }`를 반환한다. `content-length`로 먼저 판정하고, chunked 요청은 누적 바이트로 판정한다.
    - 응답의 `Location` 재작성: 정적 경로는 같은 upstream origin의 절대 URL만 path로 바꾼다. API 경로는 upstream 경로를 `/app/{app}/api/{api}`로 매핑한다. 다른 origin은 제거한다.

- [ ] **Step 1: 실패하는 테스트 작성** (`proxy.test.mjs`, 실제 upstream http 서버 사용)
- `parses app paths`: 위 예시 전부.
- `rejects encoded traversal in api and static paths` (Review Focus 3): `/app/todos/api/todo/..%2F..%2Fgw`, `/app/todos/%2e%2e/`, `/app/todos/api/todo/a%5Cb`, `/app/todos/api/%2e%2e/x` → `undefined`.
- `static proxy strips credentials`: 요청 헤더 `authorization`, `cookie`, `x-gateway-dev-session`이 upstream에 도달하지 않는다. upstream이 받는 path는 `/app/todos/index.html`이다.
- `api proxy injects bearer only`: upstream이 `authorization === 'Bearer tok'`를 받고 `x-forwarded-*`는 받지 않는다. upstream base path가 있으면(`https://h/base`) `rest`를 그 뒤에 붙인다.
- `enforces body limit`: `maxBodyBytes: 10`, 11바이트 본문(content-length 지정과 chunked 각각) → 413. upstream에는 요청이 없거나 중단된다.
- 기존 `Set-Cookie` 제거, hop-by-hop 제거, 타임아웃 502 테스트는 유지하고 새 시그니처에 맞게 고친다.

- [ ] **Step 2: 실패 확인** — `node --test gateway/src/proxy.test.mjs` FAIL
- [ ] **Step 3: 구현** — 기존 `requestHeaders`/`responseHeaders`/`rewriteLocation`을 재사용·일반화
- [ ] **Step 4: 통과 확인** — `node --test gateway/src/proxy.test.mjs` PASS
- [ ] **Step 5: Commit** — `feat(gateway): split static and api proxying`

---

### Task 4: 서버 라우팅 (`/app`, `/auth`, 홈, 앱 접근)

**Files:**
- Modify: `gateway/src/server.mjs`, `gateway/src/server.test.mjs`, `gateway/src/sessions.mjs`, `sessions.test.mjs`

**Interfaces:**
- Consumes: Task 1 `Registry`·`canAccess`, Task 2 auth, Task 3 `parseAppPath`/`proxyRequest`
- Produces:
  - `createGatewayServer({ config, auth, sessions, devSessions, registry, releaseId, log }) -> http.Server`
  - 내부 helper(다음 작업이 사용, `server.mjs`에서 export): `resolveCaller(req) -> { kind: 'cookie', session } | { kind: 'dev', dev, session } | undefined`
  - 세션 객체에 `loginAt: number`(로그인 완료 시각)를 저장한다. `sessions.create` 결과에 포함한다.
  - `sessions.listByUser(oid)`는 이번에 필요 없다. 만들지 않는다.
- 오류 코드: 미로그인 → 탐색 302 `/auth/login?returnTo=…`, 그 외 401 `{ code:'AUTH_REQUIRED', loginUrl }`. 알 수 없거나 비활성 앱 → 404 `NOT_FOUND`. 접근 거부 → 403 `APP_FORBIDDEN`. 미선언 API → 403 `API_NOT_ALLOWED`. 카탈로그에 없는 API → 404. `staticUpstream` null → 503 `APP_NOT_DEPLOYED`. 레지스트리 장애(캐시 없음) → 503 `REGISTRY_UNAVAILABLE`. 동의 누락 → 403 `CONSENT_REQUIRED`. 비대화형 실패: `session.loginAt` 2분 이내 → 403 `AUTH_INTERACTION_REQUIRED`, 그 외 → 세션을 파기하지 않고 401 `AUTH_REQUIRED` + `loginUrl`(탐색이면 302).

- [ ] **Step 1: 실패하는 테스트 작성** (`server.test.mjs` 재작성. fake auth와 fake registry는 Task 1의 `createRegistry` + 메모리 store, 실제 upstream 서버 2개(static, api) 사용)
- `unauthenticated unknown app looks like known app` (Review Focus 1): 미로그인 `/app/nope/`와 `/app/todos/`가 같은 302 Location 형식을 반환하고, JSON 요청은 둘 다 401.
- `static request has no authorization and keeps prefix`: 로그인 후 `/app/todos/` → static upstream이 받는 경로는 `/app/todos/`이고 `authorization`은 `undefined`이다.
- `api request gets catalog token`: `/app/todos/api/todo/api/todos?x=1` → api upstream이 받는 경로는 `/api/todos?x=1`이다. `acquireToken`은 `scopes`에 todo API 카탈로그 값을 받는다.
- `undeclared api and other app are rejected`: 앱 `apis`에 없는 `pgapi` → 403 `API_NOT_ALLOWED`이고 upstream 호출이 0이다.
- `disabled app is 404 and members-only app is 403 for non-member`.
- `app added to registry works without restart`: 서버가 떠 있는 동안 `registry.putApp` → 다음 요청 200.
- `consent required keeps session`: `tokenError='CONSENT_REQUIRED'` → 403. 같은 쿠키로 `/auth/me`를 호출하면 200이다.
- `interaction required right after login is 403 not loop`: `loginAt` 직후 `AUTH_REQUIRED` → 403 `AUTH_INTERACTION_REQUIRED`. `now`를 2분 이상 진행하면 401 + `loginUrl`.
- `non-safe cookie request needs same origin`: 기존 Origin 검사 테스트를 유지하고 API 경로에 적용한다.
- `auth/me returns roles`: `{ name, username, roles }`, 이름은 escape가 필요 없는 JSON.
- `home lists only accessible enabled apps and admin link for admins`: 이름 HTML escape(기존 XSS 테스트 유지).
- 기존 `/auth/login` binding cookie, callback, logout 테스트를 유지하되 `routeName`/`loginRoute` 관련 기대값은 제거한다.

- [ ] **Step 2: 실패 확인** — `npm --prefix gateway test` FAIL
- [ ] **Step 3: 구현** — 순서: 경로 파싱 → 호출자 확인(없으면 로그인 응답, 레지스트리 조회 전) → 레지스트리 조회 → 접근 검사 → 프록시. API 경로 `maxBodyBytes: 1_048_576`. 정적 경로 `forwarded` 전달. 개발 세션 처리(`kind: 'dev'`)는 Task 6에서 추가하고, 지금은 `x-gateway-dev-session` 헤더가 있으면 401 `DEV_SESSION_INVALID`.
- [ ] **Step 4: 통과 확인** — `npm --prefix gateway test` 전체 PASS, `npm --prefix gateway run lint` PASS
- [ ] **Step 5: Commit** — `feat(gateway): route apps through registry with per-api tokens`

---

### Task 5: 관리 API와 관리 화면

**Files:**
- Create: `gateway/src/admin.mjs`, `gateway/src/admin-page.mjs`, `gateway/public/admin.js`, `gateway/src/admin.test.mjs`
- Modify: `gateway/src/server.mjs`(`/gw/*` 위임), `gateway/Dockerfile`(`public/` 복사)

**Interfaces:**
- Consumes: Registry, `isAdmin`, `resolveCaller`
- Produces: `handleAdmin(req, res, pathname, { caller, registry, devSessions, config, log }) -> Promise<void>`
  - `GET /gw/admin` → HTML(CSP `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'`), `GET /gw/admin.js` → `public/admin.js`
  - `GET /gw/api/apps`, `GET|PUT|DELETE /gw/api/apps/{app}`, 같은 형태 `/gw/api/apis[/{name}]`
  - `PUT` 본문 이름과 경로 이름이 다르면 400 `NAME_MISMATCH`. 검증 실패 → 400 `{ code, field }`. `POST` 없음(PUT = upsert)
  - `GET|DELETE /gw/api/apps/{app}/dev-sessions` → `[{ username, createdAt, expiresAt }]` / 204
  - 비관리자 403 `ADMIN_REQUIRED`, 미로그인 401, 개발 세션 헤더 403 `DEV_SESSION_NOT_ALLOWED`, 비안전 메서드 Origin 불일치 403, 본문 64KB 초과 413, JSON 아님 415
  - 응답의 URL 필드는 문자열(`href`)
  - 감사 로그: `log(JSON.stringify({ audit: 'registry', actor: username, action: 'put-app'|'delete-app'|'put-api'|'delete-api'|'revoke-dev-sessions', target }))`
  - 앱 PUT 또는 DELETE 후 해당 앱의 개발 세션 중 `canDevelop`을 만족하지 않는 세션을 즉시 폐기한다(Task 6의 `devSessions.revokeWhere`). Task 6 전에는 no-op로 둔다.

- [ ] **Step 1: 실패하는 테스트 작성** (`admin.test.mjs`)
- `non admin gets 403 and dev header gets 403`
- `put then get app round trips`: PUT 후 GET 결과의 `staticUpstream`이 문자열이다. 이어서 `/app/{app}/` 프록시가 재시작 없이 동작한다(Task 4 서버 사용).
- `rejects reserved name and bad upstream with field`
- `cross origin put is rejected`
- `audit log has actor and no secrets`: 로그 문자열에 세션 쿠키 값, `Bearer`, client secret이 없다.
- `admin page sets csp and contains no inline script`: 응답 HTML에 `<script>` 인라인 본문이 없고 `src="/gw/admin.js"`만 있다.

- [ ] **Step 2: 실패 확인** — FAIL
- [ ] **Step 3: 구현** — 관리 화면은 앱 목록 표(이름, 표시 이름, 활성, 접근, API, upstream), 편집 폼(JSON textarea 허용), API 카탈로그 표, 앱별 개발 세션 목록과 전체 취소 버튼. `admin.js`는 `fetch('/gw/api/...')`와 DOM `textContent`만 사용한다.
- [ ] **Step 4: 통과 확인** — `npm --prefix gateway test`, `npm --prefix gateway run lint` PASS
- [ ] **Step 5: Commit** — `feat(gateway): add registry admin api and page`

---

### Task 6: 개발 페어링 (Gateway 측)

**Files:**
- Create: `gateway/src/dev-sessions.mjs`, `dev-sessions.test.mjs`, `gateway/src/pairing.mjs`, `pairing.test.mjs`
- Modify: `gateway/src/server.mjs`(`/dev/*`, 개발 세션 호출자, `/auth/me`, 로그아웃 시 개발 세션 폐기), `gateway/src/admin.mjs`(revoke 연결), `gateway/src/sessions.mjs`(destroy 시 콜백)

**Interfaces:**
- Produces:
  - `createDevSessionStore({ now = Date.now, idleMs = 7_200_000, absoluteMs = 43_200_000, codeMs = 60_000 }) -> DevSessions`
  - `DevSessions = { issueCode({ sessionId, app, user, challenge }) -> code, redeem(code, verifier) -> { credential, app, expiresAt } | undefined, get(credential) -> { sessionId, app, user, createdAt, expiresAt } | undefined, list(app) -> Array<{ username, createdAt, expiresAt }>, revokeApp(app), revokeSession(sessionId), revokeWhere(app, predicate(user) -> boolean /* true면 폐기 */), sweep() }`
  - code와 credential은 `randomBytes(32).toString('base64url')`. verifier 검증은 `base64url(sha256(verifier)) === challenge`이고, 비교는 timing-safe로 한다.
  - `handlePairing(req, res, pathname, query, { caller, registry, devSessions, config, log })`
    - `GET /dev/pair?app&port&challenge&state`: 쿠키 세션이 없으면 로그인 302(returnTo는 현재 URL). 앱이 없거나 비활성이면 404. `canDevelop`이 false면 403 HTML. port ∉ `devPorts` → 400. `challenge`가 `/^[A-Za-z0-9_-]{43}$/`가 아니거나 `state`가 `/^[A-Za-z0-9_-]{16,128}$/`가 아니면 400. 통과하면 확인 HTML(앱 이름, 사용자, `localhost:{port}`, POST form, CSP `form-action 'self' http://localhost:*`)을 반환한다.
    - `POST /dev/pair`(form, Origin 동일 필수): 같은 검증 → `302 http://localhost:{port}/__gw/callback?code=…&state=…`
    - `POST /dev/token`(JSON `{ code, verifier }`, 쿠키 불필요): 성공 200 `{ credential, app, expiresAt }`. 실패는 모두 400 `{ code: 'PAIRING_FAILED' }`(원인 구분 없음, 로그에는 원인만)
  - server: `x-gateway-dev-session` 헤더가 있으면 `devSessions.get`과 부모 세션 `sessions.get(sessionId)`을 확인한다. 둘 중 하나라도 없으면 401 `DEV_SESSION_INVALID`. 해당 앱의 `kind:'api'` 경로와 `GET /auth/me`만 허용하고, 정적·관리·다른 앱은 403 `DEV_SESSION_NOT_ALLOWED`. 매 요청 `canDevelop(app, user)`가 false면 폐기 후 401. API upstream은 `devUpstream ?? upstream`. 개발 세션은 Origin 검사를 생략한다. 개발 세션에서 token 오류 `AUTH_REQUIRED`는 401 `DEV_SESSION_INVALID`로 응답한다.
  - 로그아웃(`/auth/logout`)과 세션 만료 시 `devSessions.revokeSession(sessionId)`를 호출한다.

- [ ] **Step 1: 실패하는 테스트 작성**

`dev-sessions.test.mjs`:
- `code is single use and expires after 60s`
- `token exchange rejects wrong verifier and replay` (Review Focus 4): 틀린 verifier → undefined, 이후 올바른 verifier도 undefined(시도 1회로 code 소멸)
- `idle and absolute expiry`: 2h 유휴 후 무효, 활동 지속해도 12h 후 무효
- `revokeWhere removes only matching users`

`pairing.test.mjs`(서버 통합):
- `pair requires login, membership and allowed port`: 비멤버 403, 포트 5180 400, 미로그인 302
- `post pair redirects to localhost callback with state`: Location `http://localhost:5173/__gw/callback?code=...&state=<same>`
- `cross origin post pair is rejected`
- `dev credential calls api and auth me only`: `/app/todos/api/todo/x` 200(upstream이 Bearer 수신, 쿠키·dev 헤더 미수신), `/auth/me` 200, `/app/todos/`(정적) 403, `/gw/api/apps` 403, `/app/dashboard/api/pgapi/x` 403
- `dev session uses devUpstream when set`
- `member removal invalidates dev session immediately` (Review Focus 5): 관리 API로 members에서 제거 → 다음 API 요청 401 `DEV_SESSION_INVALID`(시간 진행 없음)
- `disabling app and parent logout invalidate dev session`
- `errors never echo credential`: 실패 응답 본문과 로그에 credential·code 값이 없다.

- [ ] **Step 2: 실패 확인** — FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 통과 확인** — `npm --prefix gateway test`, lint PASS
- [ ] **Step 5: Commit** — `feat(gateway): add local dev pairing`

---

### Task 7: Gateway 실행 연결, seed, smoke, 문서

**Files:**
- Modify: `gateway/index.mjs`, `gateway/Dockerfile`, `gateway/smoke.mjs`, `smoke.test.mjs`, `gateway/README.md`
- Create: `gateway/scripts/seed-registry.mjs`, `gateway/registry.sample.json`

**Interfaces:**
- Consumes: 모든 Gateway 모듈
- Produces:
  - `index.mjs`: `config.registry.store === 'table'`이면 `createTableStore({ endpoint, credential: new DefaultAzureCredential() })`, 아니면 `createFileStore(resolve(config.registry.file))`. 1분 sweeper가 sessions와 devSessions를 함께 정리한다. 시작 시 레지스트리 첫 로드를 시도하되 실패해도 기동한다.
  - `/healthz` → `{ status: 'ok', release, registry: 'ok'|'unavailable' }`
  - `node gateway/scripts/seed-registry.mjs <file.json>`: `{ apps: [], apis: [] }`를 검증한 뒤 upsert한다(`REGISTRY_STORE`/`REGISTRY_TABLE_ENDPOINT`/`REGISTRY_FILE`/`GATEWAY_STATIC_UPSTREAM_SUFFIX`를 env에서 읽음). 출력은 이름 목록만.
  - `smoke(origin, configured, releaseId, app = 'todos')`: 기존 검사 + `/gw/admin` 미로그인 302.
  - `registry.sample.json`: 스펙 7.1의 `dashboard`(apis `pgapi`), `todos`(apis `todo`) 앱과 `pgapi`, `todo` API 자리표시자. 로컬용 `staticUpstream`은 `null`.

- [ ] **Step 1: 실패하는 테스트 작성** — `smoke.test.mjs`를 기본 app `todos`와 `/gw/admin` 검사에 맞게 수정한다. `healthz reports registry status`(server.test.mjs)는 store 실패 시 `registry: 'unavailable'`과 200.
- [ ] **Step 2: 실패 확인** — FAIL
- [ ] **Step 3: 구현** — README에 설정 표, 로컬 실행(`REGISTRY_STORE=file`), 관리 화면, 페어링 개요, MVP 제약(단일 replica, 재배포 시 재로그인·재페어링)을 반영한다.
- [ ] **Step 4: 검증**

Run: `npm --prefix gateway test; npm --prefix gateway run lint; docker build -t gw-local gateway`
Expected: PASS, 이미지 빌드 성공. 로컬 기동: `REGISTRY_STORE=file REGISTRY_FILE=registry.sample.json` 등 env로 `node gateway/index.mjs --dev` → `curl http://127.0.0.1:8080/healthz`가 `registry: ok`

- [ ] **Step 5: Commit** — `feat(gateway): wire registry store, seed script and smoke`

---

### Task 8: `packages/gateway-dev` Vite plugin

**Files:**
- Create: `packages/gateway-dev/package.json`(name `@azure-pgapi/gateway-dev`, type module, peer `vite >=8`, test `node --test`), `index.mjs`, `src/pairing.mjs`, `src/proxy.mjs`, `src/pairing.test.mjs`, `src/plugin.test.mjs`, `README.md`

**Interfaces:**
- Produces:
  - `gatewayDev({ gateway: string, app: string }) -> VitePlugin`
    - `config()`: `base: '/app/{app}/'`. serve 모드에서는 `server.host: 'localhost'`, `server.strictPort: true`도 설정한다. serve 모드에서 `gateway`가 없거나 https가 아니면 throw한다(loopback http 허용).
    - `configureServer(server)`: 아래 미들웨어를 Vite 앞단에 등록한다. 포트는 `server.config.server.port`.
  - `createPairing({ gateway: URL, app, port, fetchImpl = fetch }) -> { credential(): string|undefined, start(returnTo) -> string /* gateway pair URL */, complete(query) -> Promise<string /* returnTo */>, clear() }`
    - `start`는 verifier(32바이트 base64url), challenge(S256), state를 만들고 state → { verifier, returnTo }를 메모리에 둔다(최대 10개, 10분).
    - `complete`는 state를 검증하고 `POST {gateway}/dev/token`를 호출해 credential을 저장한다.
  - 미들웨어 동작:
    - `GET /__gw/callback` → `complete` 성공 시 302 returnTo, 실패 시 400 텍스트 `페어링 실패`.
    - `GET /auth/login?returnTo=…` 또는 `GET /__gw/pair?returnTo=…` → 302 `start(returnTo)` (returnTo는 `/app/{app}/`로 시작하지 않으면 `/app/{app}/`)
    - `POST /auth/logout` → `clear()` 후 303 `/app/{app}/`
    - `/app/{app}/api/*`, `GET /auth/me` → credential이 없으면 401 `{ code:'AUTH_REQUIRED', loginUrl:'/__gw/pair?returnTo=<referer path or /app/{app}/>' }`. 있으면 Gateway로 프록시하면서 `x-gateway-dev-session`을 추가하고 `cookie`, `authorization`, `origin`, `referer`, `host`를 제거한다. Gateway가 401 `DEV_SESSION_INVALID`를 반환하면 `clear()` 후 같은 401 `AUTH_REQUIRED` 응답을 보낸다.
    - HTML 탐색 요청(`/app/{app}/` 이하, `accept`에 `text/html`)에 credential이 없으면 302 `start(req.url)`.
  - 페어링 시작과 완료 때 콘솔에 한 줄씩 출력한다. credential 값은 출력하지 않는다.

- [ ] **Step 1: 실패하는 테스트 작성** (fake Gateway http 서버 + 미들웨어를 `node:http`로 직접 구동)
- `start builds pair url with s256 challenge`: URL의 `app`, `port`, `challenge`가 `base64url(sha256(verifier))`와 같다.
- `complete rejects unknown state`
- `api proxy adds dev header and strips cookies`: fake gateway가 받은 헤더에 `x-gateway-dev-session`이 있고 `cookie`는 없다. 브라우저 응답 헤더와 본문에 credential이 없다.
- `unpaired api returns auth required with local loginUrl`
- `dev session invalid clears credential`
- `logout clears credential`
- `html navigation without credential redirects to gateway`

- [ ] **Step 2: 실패 확인** — `npm --prefix packages/gateway-dev test` FAIL
- [ ] **Step 3: 구현** — 프록시는 `node:http`/`node:https` 스트리밍(Gateway `proxy.mjs`와 같은 hop-by-hop 규칙).
- [ ] **Step 4: 통과 확인** — PASS
- [ ] **Step 5: Commit** — `feat: add gateway-dev vite plugin for local pairing`

---

### Task 9: Dashboard 마이그레이션

**Files:**
- Delete: `apps/dashboard/server/` 전체
- Modify: `apps/dashboard/package.json`, `vite.config.ts`, `Dockerfile`, `.env.example`, `README.md`, `src/session.ts`, `src/session.test.mjs`, `src/dashboard-api.ts`, `src/dashboard-api.test.mjs`, `src/App.tsx`(로그아웃 URL)
- Create: `apps/dashboard/nginx.conf`

**Interfaces:**
- Consumes: Task 8 `gatewayDev`
- Produces (Dashboard와 Todos 공통 정적 호스팅 규약):
  - nginx: `nginxinc/nginx-unprivileged` 계열, 포트 8080. `dist`를 `/usr/share/nginx/html/app/<app>/`에 복사한다. `GET /healthz` 200. 경로 탐색은 `try_files $uri $uri.html $uri/index.html /app/<app>/index.html`이다. `index.html`은 `Cache-Control: no-store`, `assets/`는 1년 immutable. 헤더는 `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`이다.
- 변경:
  - `package.json`: `@azure-pgapi/gateway-dev`를 `file:../../packages/gateway-dev`로 추가한다. scripts는 `dev: vite`, `build: tsc -b && vite build`, `test`(server 테스트 제거), `preview: vite preview`. `start`는 삭제한다.
  - `vite.config.ts`: `loadEnv(mode, process.cwd(), 'GATEWAY_')`에서 `GATEWAY_URL`을 읽어 `gatewayDev({ gateway, app: 'dashboard' })`를 등록한다. `envDir: false`는 유지하고 `loadEnv` 결과는 config 안에서만 쓴다.
  - `session.ts`: `GET /auth/me`. 401이면 `{}`를 반환한다. `logoutUrl`은 항상 `'/auth/logout'`이다. `login()`은 마지막 401 응답의 `loginUrl`이 있으면 그 값으로, 없으면 `/auth/login?returnTo=…`로 이동한다.
  - `dashboard-api.ts`: `api/pgapi/api/rows`. 401이면 `loginUrl`로 이동한다(기존 onAuthRequired 흐름 유지). 403 `CONSENT_REQUIRED`, `AUTH_INTERACTION_REQUIRED`는 사용자 메시지로 표시한다.
  - `.env.example`: `GATEWAY_URL=https://<gateway-fqdn>`

- [ ] **Step 1: 실패하는 테스트 작성** — `session.test.mjs`: `/auth/me` 호출 경로, `logoutUrl === '/auth/logout'`, 401 body `loginUrl` 사용. `dashboard-api.test.mjs`: 요청 경로 `api/pgapi/api/rows`, 403 `CONSENT_REQUIRED` 메시지.
- [ ] **Step 2: 실패 확인** — `npm --prefix apps/dashboard test` FAIL
- [ ] **Step 3: 구현** — `npm --prefix apps/dashboard install`로 lock을 갱신한다.
- [ ] **Step 4: 검증**

Run: `npm --prefix apps/dashboard test; npm --prefix apps/dashboard run lint; npm --prefix apps/dashboard run build; docker build -t dash-local apps/dashboard`
Expected: PASS, `dist/index.html`의 asset 경로가 `/app/dashboard/assets/…`로 시작. `docker run -p 18080:8080 dash-local` 후 `/app/dashboard/`, `/app/dashboard/anything`(SPA fallback), `/healthz`가 200.

- [ ] **Step 5: Commit** — `refactor(dashboard): serve as static spa behind gateway`

---

### Task 10: Todos 마이그레이션 (Vite multi-page)

**Files:**
- Delete: `apps/todos/src/server.js`, `src/dev-token.js`, 관련 테스트(`apps/todos/test/` 중 server·dev-token)
- Rename: `src/todos.html` → `index.html`(루트), `src/index.html` → `test.html`(루트), `src/guide.html` → `guide.html`(루트). 스크립트 참조는 `/src/todos.js` 같은 Vite 모듈 경로로 바꾼다.
- Modify: `apps/todos/package.json`, `src/todo-api.js`, `src/session.js`, `src/account-menu.js`, 남은 테스트, `Dockerfile`, `.env.example`, `README.md`
- Create: `apps/todos/vite.config.mjs`, `apps/todos/nginx.conf`(Task 9 규약)

**Interfaces:**
- Consumes: Task 8 `gatewayDev`, Task 9 nginx 규약
- 변경:
  - `todo-api.js`: `collection = 'api/todo/api/todos'`
  - `session.js`: `getSession`이 `GET /auth/me`를 사용한다. 401 처리: body `code === 'AUTH_REQUIRED'`이면 `body.loginUrl ?? '/auth/login?returnTo=…'`로 이동한다. 그 밖의 401(API가 token 거부)은 기존 5분 재시도 guard를 적용한다. `DEV_TOKEN_REJECTED` 분기는 삭제한다.
  - `account-menu.js`: 로그아웃 form `action='/auth/logout'` 고정
  - 페이지 간 링크: `./`, `test.html`, `guide.html`
  - `vite.config.mjs`: `build.rollupOptions.input`에 세 HTML. `gatewayDev({ gateway: env.GATEWAY_URL, app: 'todos' })`
  - `package.json` scripts: `dev: vite`, `build: vite build`, `test: node --test`. devDependencies: `vite`, `@azure-pgapi/gateway-dev`(file:). `esbuild`는 제거한다.

- [ ] **Step 1: 실패하는 테스트 작성** — 남은 단위 테스트(`apps/todos/test/`)를 고친다: `collection` 값, session 401 분기(`AUTH_REQUIRED` → loginUrl 이동, 그 외 → guard).
- [ ] **Step 2: 실패 확인** — `npm --prefix apps/todos test` FAIL
- [ ] **Step 3: 구현** — `npm --prefix apps/todos install`
- [ ] **Step 4: 검증**

Run: `npm --prefix apps/todos test; npm --prefix apps/todos run build; docker build -t todos-local apps/todos`
Expected: PASS. `dist/`에 `index.html`, `test.html`, `guide.html`이 있다. 컨테이너에서 `/app/todos/`, `/app/todos/test`, `/app/todos/guide`, `/healthz`가 200이다.

- [ ] **Step 5: Commit** — `refactor(todos): migrate to vite static spa with gateway pairing`

---

### Task 11: 인프라, CD, CI, 문서

**Files:**
- Create: `infra/registry.bicep`
- Delete: `infra/gateway-routes.json`
- Modify: `infra/gateway.bicep`, `infra/app.bicep`, `infra/identity.bicep`, `infra/acr-pull-role.bicep`(필요 시), `infra/release.mjs`, `infra/release.test.mjs`, `infra/smoke.mjs`(필요 시 제거), `infra/README.md`, `.github/workflows/ci.yml`, `.github/workflows/deploy.yml`, `manual/client-app-gateway-token-guide.md`, 루트 `.env.example`(있다면)

**Interfaces:**
- Produces:
  - `registry.bicep` params: `prefix`, `location`, `gatewayPrincipalId`. Storage `${take(replace(prefix,'-',''),18)}reg`(소문자, 24자 이내), `allowSharedKeyAccess: false`, `allowBlobPublicAccess: false`, `minimumTlsVersion: 'TLS1_2'`, `publicNetworkAccess: 'Enabled'`. 테이블 `apps`, `apis`. 역할 `Storage Table Data Contributor`(`0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3`)를 gateway principal에 부여한다. output `tableEndpoint`.
  - `gateway.bicep`: `GATEWAY_ROUTES`를 제거한다. params에 `registryTableEndpoint`, `gatewayIdentityClientId`, `staticUpstreamSuffix`를 추가하고, env에 `REGISTRY_STORE=table`, `REGISTRY_TABLE_ENDPOINT`, `AZURE_CLIENT_ID`, `GATEWAY_STATIC_UPSTREAM_SUFFIX`(`.internal.${environment.properties.defaultDomain}`를 기본값으로 계산해도 됨)를 넣는다. replica는 min=max=1을 유지한다.
  - `gateway-identity.bicep` output에 `gatewayClientId`, `gatewayPrincipalId`를 추가한다(없으면).
  - `app.bicep`: `apiHost`, `externalIngress` params와 env를 제거한다. ingress는 `external: false`, `targetPort: 8080`, readiness는 `/healthz:8080`, 리소스는 cpu 0.25 / 0.5Gi, replica 1~2.
  - `identity.bicep`: `appName` → `appNames array`. ABAC 모드에서 각 저장소에 pull 권한을 부여한다(module loop).
  - `release.mjs` `selectTarget(env)`: `gateway` → `GATEWAY_APP_NAME`. `dashboard` → `DASHBOARD_APP_NAME`. `todos` → `TODOS_APP_NAME`. 정적 앱의 HTTP smoke는 internal이므로 `skipSmoke`를 쓴다. 그 밖의 target이면 `RELEASE_TARGET must be gateway, dashboard or todos.` throw. `ACA_APP_NAME`과 `DASHBOARD_HTTP_SMOKE`는 제거한다.
  - `deploy.yml`: options `gateway`, `dashboard`, `todos`. context는 `gateway`, `apps/dashboard`, `apps/todos`. env에 `DASHBOARD_APP_NAME`, `TODOS_APP_NAME`.
  - `ci.yml`: `packages/gateway-dev`와 `apps/todos`의 ci·test, dashboard·todos 빌드를 추가한다. 이미지 smoke는 nginx 컨테이너(포트 8080)에서 `/healthz`와 `/app/<app>/` 200이다. Gateway 컨테이너는 `REGISTRY_STORE=file`과 `REGISTRY_FILE=registry.sample.json`(이미지에 포함)으로 띄운 뒤 `node gateway/smoke.mjs "$origin" --configured local`. cache-dependency-path에 새 lock 파일들을 추가한다.

- [ ] **Step 1: 실패하는 테스트 작성** — `release.test.mjs`: `selectTarget` 3개 target과 오류 메시지
- [ ] **Step 2: 실패 확인** — `node --test infra/release.test.mjs` FAIL
- [ ] **Step 3: 구현** — `infra/README.md`를 다시 쓴다. 대상: 현재 Azure 상태, `registry.bicep` 배포, Gateway 배포(새 env), 정적 앱 `dashboard`/`todos` 배포, Entra 작업(redirect URI 추가, `Gateway.Admin` 역할 정의·할당), seed, "새 앱 추가 = 앱 배포 + 관리 화면 등록(재배포 없음)", GitHub 변수 변경. `manual/client-app-gateway-token-guide.md`는 스펙 7.4 Client 계약과 로컬 페어링 사용법으로 갱신한다.
- [ ] **Step 4: 검증**

Run: `node --test infra/release.test.mjs; foreach ($f in Get-ChildItem infra\*.bicep) { az bicep build --file $f.FullName --stdout > $null }`
Expected: 테스트 PASS, 모든 Bicep 컴파일 성공

- [ ] **Step 5: Commit** — `feat(infra): registry storage, static app hosting and release targets`

---

### Task 12: Azure 배포와 최종 검증 (사용자와 함께)

**Files:** 없음(필요 시 `infra/README.md` 보정)

이 작업은 Azure 리소스를 생성하고 Entra를 변경하므로 **각 `az deployment group create` 전에 what-if 결과를 사용자에게 보여 주고 승인을 받는다.** Entra 포털 작업은 사용자가 수행한다.

- [ ] **Step 1: 사전 준비(사용자)** — Gateway 앱 등록: redirect URI `https://<GATEWAY_APP_NAME>.<defaultDomain>/auth/callback`를 추가한다. 앱 역할 `Gateway.Admin`(허용 멤버 유형: Users/Groups)을 만들어 본인에게 할당한다. pgapi와 Todo API delegated permission의 관리자 동의를 확인한다. root `.env`에 `GATEWAY_APP_NAME`, `DASHBOARD_APP_NAME=dashboard`, `TODOS_APP_NAME=todos`를 추가한다.
- [ ] **Step 2: 이미지 게시** — `infra/README.md` 2장 `Publish-AcaImage`로 `gateway`, `dashboard`, `todos` 이미지를 게시한다.
- [ ] **Step 3: identity, Key Vault, registry, Gateway 배포** — README 순서대로 what-if, 승인, create. 출력 FQDN이 redirect URI와 일치하는지 확인한다.
- [ ] **Step 4: 정적 앱 배포와 seed** — `app.bicep`으로 `dashboard`, `todos`(internal)를 배포한다. internal FQDN을 넣은 seed JSON(실제 pgapi와 todo API host, scope)으로 `node gateway/scripts/seed-registry.mjs`를 실행한다.
- [ ] **Step 5: 운영 경로 검증**
  - `node gateway/smoke.mjs https://<gateway-fqdn>` PASS
  - 브라우저: `/` 앱 목록 → `/app/dashboard/` 조회 → `/app/todos/` Todo 생성, 수정, 삭제 → 로그아웃 → 재접근 시 로그인
- [ ] **Step 6: 재시작 없는 관리 검증** — `/gw/admin`에서 todos `enabled=false` → 30초 안에(같은 인스턴스는 즉시) `/app/todos/` 404 → 다시 활성화. 새 테스트 앱 레코드를 추가하고(`staticUpstream`=todos FQDN 재사용, 이름 `todos-copy`) `/app/todos-copy/`가 열리는지 확인한 뒤 삭제한다. 이 과정에서 Gateway revision 재시작이 없었는지 `az containerapp revision list`로 확인한다.
- [ ] **Step 7: 로컬 페어링 검증** — `apps/todos/.env`에 `GATEWAY_URL=https://<gateway-fqdn>`을 넣고 `npm --prefix apps/todos run dev` → `http://localhost:5173/app/todos/` → Gateway 확인 화면 → 복귀 → Todo CRUD → 소스 수정 시 HMR 반영. 이어서 관리 화면에서 본인을 members에서 빼고, 관리자 역할도 없는 상태라면 API가 거부되는지 확인한 뒤 원복한다. 관리자는 예외라서 이 확인은 개발 세션 전체 취소 버튼으로 대체한다.
- [ ] **Step 8: 결과 기록과 마무리** — 검증 결과를 사용자에게 보고한다. 이후 merge·CD 활성화는 superpowers:finishing-a-development-branch로 진행한다.
