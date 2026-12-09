# Gateway 개발자 페이지·개발 앱 등록 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `Gateway.Developer` 사용자가 개발자 페이지(`/gw/dev`)에서 개발 앱을 만들고, 관리자가 "앱(개발)" 탭에서 편집·등록(운영 전환)한다. 생성은 원자적이고 수정은 ETag로 충돌을 막는다.

**Architecture:** 앱 레코드에 `stage: 'dev' | 'live'`를 추가하고 접근 규칙을 `registry.mjs` 순수 함수로 확장한다. 저장소에 원자적 `create*`와 ETag 조건부 `update*`/`delete*`를 추가하고 레지스트리가 레코드별 `etag`를 캐시한다. 개발자 API는 새 핸들러 `developer.mjs`(쿠키 세션), promote는 `admin.mjs`에 추가한다. 화면은 기존 `admin.js`를 모드별로 재사용한다.

**Tech Stack:** Node.js ≥22.18 ESM, `node:test`, `@azure/data-tables`, 서버 렌더링 HTML + `gateway/public/*.js`(인라인 스크립트 없음, CSP). 새 의존성 없음.

**Spec:** `docs/superpowers/specs/2026-12-08-gateway-developer-apps-design.md`

## Global Constraints

- 역할 값: `Gateway.Admin`, `Gateway.Developer`. `stage` 값: `'dev'`, `'live'`(누락 시 `'live'`).
- 개발자가 만든/수정한 앱은 서버가 `stage: 'dev'`, `enabled: true`, `access: 'members'`로 강제.
- 앱 ID·API 이름은 생성 후 불변(본문 이름 불일치 400 `NAME_MISMATCH`, 기존 동작).
- 모든 `/gw/*`는 쿠키 세션 + 상태 변경 시 같은 출처 검사(기존 `handleGw`). Bearer·REST 등록 없음.
- 새 오류 코드: `DEVELOPER_REQUIRED`(403), `APP_EXISTS`·`API_EXISTS`(409), `ALREADY_LIVE`(409), `MEMBER_REQUIRED`(400), `PRECONDITION_REQUIRED`(428), `RECORD_MODIFIED`(412).
- `etag`는 응답 JSON 필드와 `ETag` 헤더로만 노출하고 저장 데이터(`data` JSON)에는 넣지 않는다.
- 감사 로그 형식 유지 `{ audit: 'registry', actor, action, target }`. 새 action: `create-dev-app`, `put-dev-app`, `delete-dev-app`, `promote-app`.
- UI 문구 한국어. 인라인 스크립트·스타일 금지.
- 검증 명령: `npm test --prefix gateway; npm run lint --prefix gateway`.

## Review Focus

1. **오래된 화면에서 저장:** 다른 탭에서 먼저 저장한 뒤 옛 `etag`로 PUT → 412 `RECORD_MODIFIED`, 저장 데이터 불변, 화면은 최신 레코드로 갱신. (Task 2·3·5)
2. **이름 충돌:** 개발자가 운영 앱 이름으로 POST, 또는 두 POST 동시 → 하나만 성공, 나머지 409, 기존 레코드 불변. (Task 2·4)
3. **관리자 PUT이 stage 유지:** 개발 앱을 관리자 PUT(`stage:'live'` 포함)으로 편집해도 `'dev'` 유지. (Task 3)
4. **남의 개발 앱:** 다른 개발자의 앱 GET/PUT/DELETE → 404, 존재 여부 노출 없음. (Task 4)
5. **개발 앱 노출:** `access: 'all'`이 저장된 개발 앱도 비멤버에게 홈 미표시·`/app/{app}/` 403. (Task 1)

---

### Task 1: `stage` 필드와 접근 규칙

**Files:**
- Modify: `gateway/src/registry/validate.mjs` (`validateApp`), `gateway/src/registry/registry.mjs`, `gateway/src/server.mjs` (`homeApps`)
- Test: `gateway/src/registry/validate.test.mjs`, `gateway/src/registry/registry.test.mjs`, `gateway/src/server.test.mjs`

**Interfaces:**
- Produces: `validateApp` 결과에 `stage`. `registry.mjs` export `isDeveloper(user): boolean`, `canManageDevApp(app, user): boolean`. `canAccess`는 dev 앱에 `canDevelop`만 허용.

- [ ] **Step 1: 실패하는 테스트 작성**

```js
// validate.test.mjs
test('stage defaults to live and rejects unknown values', () => {
  assert.equal(validateApp({ app: 'abc' }).stage, 'live')
  assert.equal(validateApp({ app: 'abc', stage: 'dev' }).stage, 'dev')
  assert.throws(() => validateApp({ app: 'abc', stage: 'prod' }), { code: 'INVALID_APP', field: 'stage' })
})
// registry.test.mjs
test('developer rules', () => {
  const dev = { oid: 'o2', username: 'd@example.com', roles: ['Gateway.Developer'] }
  const other = { oid: 'o3', username: 'x@example.com', roles: ['Gateway.Developer'] }
  const admin = { oid: 'o1', username: 'a@example.com', roles: ['Gateway.Admin'] }
  const app = validateApp({ app: 'abc', stage: 'dev', access: 'all', members: ['D@example.com'] })
  assert.equal(isDeveloper(dev), true); assert.equal(isDeveloper(admin), true); assert.equal(isDeveloper({ roles: [] }), false)
  assert.equal(canManageDevApp(app, dev), true); assert.equal(canManageDevApp(app, other), false); assert.equal(canManageDevApp(app, admin), true)
  assert.equal(canManageDevApp({ ...app, stage: 'live' }, dev), false)
  assert.equal(canManageDevApp(app, { ...dev, roles: [] }), false)
  assert.equal(canAccess(app, other), false)
  assert.equal(canAccess(app, dev), true)
})
```
  - `server.test.mjs` `home hides dev apps`: 개발 앱 멤버로 `GET /` → 본문에 `/app/abc/` 없음. 비멤버 `GET /app/abc/` → 403 `APP_FORBIDDEN`.

- [ ] **Step 2: 실패 확인** — `npm test --prefix gateway` · Expected: 새 테스트 FAIL.
- [ ] **Step 3: 구현**
  - `validateApp`: `stage = input.stage ?? 'live'`, 그 외 값 `fail('INVALID_APP','stage', ...)`, 반환에 추가.
  - `registry.mjs`: `isDeveloper = user => isAdmin(user) || Boolean(user?.roles?.includes('Gateway.Developer'))`; `canManageDevApp = (app, user) => app.stage === 'dev' && (isAdmin(user) || (isDeveloper(user) && isMember(app, user)))`; `canAccess`에서 enabled 검사 뒤 `if (app.stage === 'dev') return canDevelop(app, user)`.
  - `homeApps`: `app.stage === 'live' && canAccess(...)`.
- [ ] **Step 4: 통과 확인** — `npm test --prefix gateway; npm run lint --prefix gateway` · PASS.
- [ ] **Step 5: Commit** — `git commit -am "feat(gateway): add app stage and developer access rules"`

---

### Task 2: 저장소 원자적 생성과 ETag 조건부 쓰기

**Files:**
- Modify: `gateway/src/registry/table-store.mjs`, `gateway/src/registry/file-store.mjs`, `gateway/src/registry/registry.mjs`
- Test: `gateway/src/registry/table-store.test.mjs`, `gateway/src/registry/file-store.test.mjs`, `gateway/src/registry/registry.test.mjs`
- Modify(호환): `gateway/src/admin.test.mjs` 등 인메모리 store 스텁 — 새 메서드 추가

**Interfaces:**
- Produces (저장소, `kind`는 `App`/`Api`):
  - `list{Apps,Apis}(): Promise<Array<object & { etag: string }>>`
  - `create{App,Api}(obj): Promise<string /*etag*/>` — 이미 있으면 `{ code: 'APP_EXISTS' | 'API_EXISTS' }` throw
  - `update{App,Api}(obj, etag): Promise<string>` — 없거나 불일치면 `{ code: 'RECORD_MODIFIED' }` throw
  - `delete{App,Api}(name, etag?): Promise<void>` — `etag`가 있고 불일치·없음이면 `RECORD_MODIFIED`
  - 기존 `put{App,Api}`(무조건 upsert)는 `gateway/scripts/seed-registry.mjs` 재실행용으로 유지하고 새 etag를 반환하게 한다. 관리·개발자 API는 사용하지 않는다.
- Produces (레지스트리): 캐시 레코드에 `etag` 필드. `createApp(input, actor)`, `updateApp(input, actor, etag)`, `deleteApp(name, etag)`, `createApi(input)`, `updateApi(input, etag)`, `deleteApi(name, etag)` → 레코드(삭제는 void). 기존 `putApp`/`putApi`(시드용)도 캐시에 새 etag 반영. `serializeApp`/`serializeApi`는 `etag` 포함, 저장소로 보낼 때는 `etag` 제외(`toStored(record)` 헬퍼).

- [ ] **Step 1: 실패하는 테스트 작성**
  - `table createApp conflict`: 가짜 client `createEntity`가 `{ statusCode: 409 }` reject → `APP_EXISTS`. 성공 시 `{ etag: 'e1' }` 반환 → `'e1'`.
  - `table updateApp conditional`: `updateEntity(entity, 'Replace', { etag: 'e1' })`로 호출됨을 단언, `{ statusCode: 412 }`/`404` → `RECORD_MODIFIED`.
  - `table deleteApp conditional`: `deleteEntity('v1','abc',{ etag:'e1' })`, 412 → `RECORD_MODIFIED`; etag 없이 404 → 무시(기존 동작).
  - `table list carries etag`: `listEntities`가 `{ rowKey, data, etag:'e1' }` → 결과 객체 `etag === 'e1'`.
  - `file etag round-trip` (임시 디렉터리): `createApp` → etag 반환, `listApps()[0].etag`와 같음; 같은 앱 `createApp` → `APP_EXISTS`; 옛 etag로 `updateApp` 두 번째 호출 → `RECORD_MODIFIED`; 파일 JSON에 `etag` 키 없음.
  - `file concurrent create`: `Promise.allSettled([createApp(a), createApp(a2)])` → fulfilled 1, `APP_EXISTS` 1.
  - `registry update keeps cache etag`: `updateApp` 후 `getApp().etag`가 저장소가 돌려준 새 값; 저장소 `RECORD_MODIFIED` → 그대로 throw, 캐시 불변.

- [ ] **Step 2: 실패 확인** — `npm test --prefix gateway` · FAIL.
- [ ] **Step 3: 구현**
  - Table: `create` = `client.createEntity({ partitionKey, rowKey, data })` → `res.etag`; `update` = `client.updateEntity(entity, 'Replace', { etag })` → `res.etag`; `remove(name, etag)` = `deleteEntity(pk, name, etag ? { etag } : undefined)`. 상태 409/412/404 매핑.
  - File: 기존 `update` 큐 안에서 읽기→검사→쓰기. etag = `'"' + sha256(JSON.stringify(record)).slice(0,16) + '"'`(저장 객체 기준). `listApps`는 각 항목에 계산한 etag를 붙여 반환.
  - Registry `parseAll`: `record.etag = raw.etag`(validate 후 부착). `mutate` 패턴 유지, 저장소가 돌려준 etag를 레코드에 넣어 캐시에 반영.
- [ ] **Step 4: 통과 확인** — `npm test --prefix gateway; npm run lint --prefix gateway` · PASS(기존 admin/server 테스트 포함 — 스텁 갱신).
- [ ] **Step 5: Commit** — `git commit -am "feat(gateway): atomic registry create and etag-guarded writes"`

---

### Task 3: 관리자 API — If-Match, stage 보존, promote

**Files:**
- Create: `gateway/src/http.mjs` (`admin.mjs`의 `send`, `json`, `fail`, `readJson` 이동 + `methodNotAllowed(res, allow)`, `handleError(res, error)`, `ifMatch(req): string | undefined`)
- Modify: `gateway/src/admin.mjs`
- Test: `gateway/src/admin.test.mjs`, `gateway/src/pairing.test.mjs`

**Interfaces:**
- Consumes: Task 2 레지스트리 메서드.
- Produces: `http.mjs` 위 함수들. `handleError`는 `expose`→그대로, `INVALID_APP/API`→400(+field), `APP_EXISTS/API_EXISTS`→409, `RECORD_MODIFIED`→412, `REGISTRY_UNAVAILABLE`→503, 그 외 500. 단건 GET·PUT·promote 응답에 `ETag` 헤더.

- [ ] **Step 1: 실패하는 테스트 작성** (`admin.test.mjs` 기존 `setup`/`call`)
  - `GET single returns ETag`: `GET /gw/api/apps/alpha` → `ETag` 헤더 = 본문 `etag`; 목록 항목에도 `etag`.
  - `PUT existing requires If-Match`: 없음 → 428 `PRECONDITION_REQUIRED`; 옛 값 → 412 `RECORD_MODIFIED`(데이터 불변); 현재 값 → 200, 새 `ETag` ≠ 이전.
  - `PUT new record creates`: 없는 `gamma` PUT(If-Match 없음) → 200, `stage==='live'`; 동시에 두 번 → 하나 409 `APP_EXISTS`.
  - `PUT new record with If-Match` → 412.
  - `admin PUT keeps dev stage`: 개발 앱 `beta`에 `{ displayName:'B', stage:'live' }` + 올바른 If-Match → `stage === 'dev'`.
  - `DELETE requires If-Match`: 없음 428, 옛 값 412, 현재 값 204. APIs도 PUT/DELETE 동일 규칙(한 케이스씩).
  - `promote`: `POST /gw/api/apps/beta/promote` `{ access:'all' }` + If-Match → 200, `stage==='live'`, `access==='all'`, `enabled===true`, 로그 `promote-app`. 운영 앱 → 409 `ALREADY_LIVE`; 없는 앱 → 404; 개발자 쿠키 → 403 `ADMIN_REQUIRED`; `GET` → 405 `Allow: POST`; `{ access:'x' }` → 400 `INVALID_APP`/`access`; If-Match 없음 → 428.
  - `promote keeps developer pairing` (`pairing.test.mjs`): 멤버 개발자가 있는 개발 앱 promote 후에도 `/dev/pair` 승인 200, 기존 개발 세션 유지.

- [ ] **Step 2: 실패 확인** — `npm test --prefix gateway` · FAIL.
- [ ] **Step 3: 구현**
  - `apiPattern` → `/^\/gw\/api\/(apps|apis)(?:\/([^/]+))?(\/dev-sessions|\/promote)?$/`.
  - PUT: `existing = await registry.get*(name)`; `etag = ifMatch(req)`. existing 없음: `etag`면 412, 아니면 `create*`. existing 있음: `etag` 없으면 428, 있으면 `update*(…, etag)`. 앱은 `stage: existing?.stage ?? 'live'`로 덮어씀.
  - DELETE: `etag` 없으면 428, `delete*(name, etag)`.
  - promote: POST만, existing 없음 404, `live`면 409, If-Match 필수. `updateApp({ ...toInput(existing), stage:'live', access: body.access, members: body.members ?? existing.members, enabled: body.enabled ?? true }, actor, etag)`. 이후 `devSessions.revokeWhere(name, u => !canDevelop(record, u))`.
- [ ] **Step 4: 통과 확인** — `npm test --prefix gateway; npm run lint --prefix gateway` · PASS.
- [ ] **Step 5: Commit** — `git commit -am "feat(gateway): if-match on admin writes, preserve stage, add promote"`

---

### Task 4: 개발자 API (`/gw/api/dev/*`)

**Files:**
- Create: `gateway/src/developer.mjs`, `gateway/src/developer.test.mjs`
- Modify: `gateway/src/server.mjs` (`handleGw` 분기)

**Interfaces:**
- Consumes: Task 1 `isDeveloper`, `canManageDevApp`, `canDevelop`, `isMember`; Task 2 레지스트리; Task 3 `http.mjs`.
- Produces: `handleDeveloper(req, res, pathname, { caller, registry, devSessions, log })`. `handleGw`는 `/gw/dev`, `/gw/dev.js`, `/gw/api/dev/*`를 `handleDeveloper`로, 나머지를 `handleAdmin`으로 보낸다(인증·Origin 검사는 기존 그대로 앞단).

- [ ] **Step 1: 실패하는 테스트 작성** (`admin.test.mjs`의 setup 패턴, 쿠키 `cookieFor(roles, user?)`로 사용자별 세션)
  - `non developer gets 403`: 역할 없음 `GET /gw/api/dev/apps` → 403 `DEVELOPER_REQUIRED`.
  - `developer creates dev app`: POST `{ app:'beta', displayName:'B', access:'all', enabled:false, stage:'live' }` → 201, `stage==='dev'`, `access==='members'`, `enabled===true`, `members`에 `ann@example.io`, `etag` 있음, 로그 `create-dev-app`.
  - `name collision`: 운영 `alpha` 존재 → POST `alpha` → 409 `APP_EXISTS`, `alpha` 불변. 예약어 `gw` → 400 `INVALID_APP`.
  - `list scope`: 개발자 A·B 각자 생성 → A 목록은 A 앱만, 관리자는 둘 다, 운영 앱은 어느 목록에도 없음.
  - `other developer's app is 404`: B가 A 앱 GET/PUT/DELETE → 404; A가 운영 앱 PUT → 404.
  - `developer PUT`: If-Match 없음 428, 옛 값 412, 현재 값 200(`access` 등 강제 필드 유지), 로그 `put-dev-app`.
  - `self removal`: A가 `members: []` PUT → 400 `MEMBER_REQUIRED`; 관리자가 같은 PUT → 200.
  - `promoted app leaves developer`: 관리자 promote 후 A의 `GET /gw/api/dev/apps/beta` → 404, 목록에서 빠짐.
  - `delete`: If-Match로 DELETE → 204, `devSessions.revokeApp('beta')` 호출, 로그 `delete-dev-app`.
  - `apis list`: `GET /gw/api/dev/apis` → `[{ name:'pgapi' }]`(upstream·scopes 없음).
  - `cross origin`: 다른 Origin POST → 403 `ORIGIN_NOT_ALLOWED`.

- [ ] **Step 2: 실패 확인** — `npm test --prefix gateway` · FAIL.
- [ ] **Step 3: 구현** — 경로 `/^\/gw\/api\/dev\/(apps|apis)(?:\/([^/]+))?$/`.
  - POST apps: 본문 `members`에 호출자 UPN(없으면 oid)이 없으면 추가 → `{ ...body, stage:'dev', enabled:true, access:'members' }`로 `registry.createApp`. 201 + `ETag`.
  - `{app}`: `app = await registry.getApp(name)`; `!app || !canManageDevApp(app, user)` → 404. PUT은 강제 필드 적용, 저장 전 `isAdmin(user) || isMember({ members }, user)` 아니면 400 `MEMBER_REQUIRED`, `updateApp(…, etag)`, 이후 `revokeWhere(name, u => !canDevelop(record, u))`. DELETE는 `deleteApp(name, etag)` 후 `revokeApp`.
  - 오류는 `handleError`.
- [ ] **Step 4: 통과 확인** — `npm test --prefix gateway; npm run lint --prefix gateway` · PASS.
- [ ] **Step 5: Commit** — `git commit -am "feat(gateway): add developer app API"`

---

### Task 5: 개발자 페이지, 관리자 "앱(개발)" 탭, ETag 처리 UI

**Files:**
- Create: `gateway/src/developer-page.mjs`
- Modify: `gateway/src/admin-page.mjs`, `gateway/src/ui.mjs`, `gateway/src/developer.mjs`(페이지·스크립트 서빙), `gateway/public/admin.js`, `gateway/public/gateway.css`
- Test: `gateway/src/developer.test.mjs`, `gateway/src/server.test.mjs`

**Interfaces:**
- Consumes: Task 3 promote·If-Match, Task 4 `/gw/api/dev/*`.
- Produces: `developerPage(user): string`. `uiPage({ title, user, page: 'admin' | 'developer' | undefined, body })` — `<body data-mode>` 출력, `page`에 따라 `/gw/admin.js` 또는 `/gw/dev.js` 로드(같은 `public/admin.js` 파일).

- [ ] **Step 1: 실패하는 테스트 작성**
  - `developer page`: 개발자 `GET /gw/dev` → 200, CSP 헤더, `data-mode="developer"`, `id="apps"` 있음, `apis-tab`·`name="access"`·`name="enabled"`·`dev-sessions` 없음. 역할 없음 → 403. `GET /gw/dev.js` → 200 `text/javascript`.
  - `admin page has dev tab`: 관리자 `GET /gw/admin` → `id="dev-apps-tab"`, `앱(개발)`, `id="promote-dialog"`, `data-mode="admin"`.
  - `header links`: 개발자 홈 → `href="/gw/dev"` 있음·`href="/gw/admin"` 없음; 관리자 → 둘 다; 일반 사용자 → 둘 다 없음.

- [ ] **Step 2: 실패 확인** — `npm test --prefix gateway` · FAIL.
- [ ] **Step 3: 구현**
  - `ui.mjs`: `isDeveloper`면 "개발자" 링크(현재 페이지면 `aria-current="page"`).
  - `admin-page.mjs`: 탭 `apps-tab`(앱) · `dev-apps-tab`(앱(개발), 테이블 `dev-apps`, 열은 `apps`와 같음) · `apis-tab`. `<dialog id="promote-dialog">`: 제목 "앱 등록", 안내 "등록하면 운영 앱으로 전환되어 선택한 사용자가 접근할 수 있습니다.", `access` select, 버튼 "등록"/"취소".
  - `developer-page.mjs`: 제목 "개발 중인 앱", 설명 "개발 중인 앱을 추가하고 관리합니다. 관리자가 등록하면 운영 앱으로 전환됩니다.", "앱 추가" 버튼, `apps` 표, 편집 폼(`enabled`·`access`·개발 세션 없음).
  - `admin.js`:
    - `mode = document.body.dataset.mode`. developer: 목록 `dev/apps`, API 선택지 `dev/apis`, 생성 `POST dev/apps`, 수정·삭제 `dev/apps/{app}`. admin: 기존 경로, `records.apps`를 `stage`로 `apps`/`dev-apps` 표에 나눠 표시, `dev-apps` 행에 "등록" 버튼.
    - `call()`에 `etag` 인자 → `If-Match` 헤더. 편집·삭제·등록 시 해당 레코드 `etag` 전송, 응답 레코드로 교체(새 `etag`).
    - 412: 메시지 "다른 사용자가 먼저 변경했습니다. 최신 내용을 불러왔습니다." → 단건 GET으로 레코드 갱신 후 폼 다시 채움(dirty 해제). 409: "이미 사용 중인 앱 ID입니다."
    - promote 성공: 레코드를 `apps` 표로 이동, 메시지 "{표시 이름} 앱을 등록했습니다."
    - developer 모드 `formRecord`는 `enabled`/`access` 생략.
  - `developer.mjs`: `/gw/dev`(HTML, 기존 `pageCsp`), `/gw/dev.js` GET/HEAD.
- [ ] **Step 4: 통과 확인** — `npm test --prefix gateway; npm run lint --prefix gateway` · PASS.
- [ ] **Step 5: 수동 확인** — `npm run dev --prefix gateway`(file store): 개발자 계정 앱 추가 → 관리자 `앱(개발)` 탭 표시 → 두 브라우저 탭에서 같은 앱 편집, 두 번째 저장 시 충돌 메시지·최신 값 표시 → 등록(모든 사용자) → `앱` 탭 이동, 홈 표시, 개발자 페이지에서 사라짐, 개발자 로컬 페어링 유지.
- [ ] **Step 6: Commit** — `git add gateway && git commit -m "feat(gateway): developer page, admin dev-apps tab, etag-aware editor"`

---

### Task 6: Entra·운영 문서

**Files:**
- Modify: `gateway/README.md`(경로 표, 역할, 같은 출처 경고에 개발 앱 추가), `infra/README.md` 4장, `manual/app-deployment-guide.md` 4.1, `manual/registry-app-api-registration-guide.md`(개발 앱·등록 흐름, `If-Match`/412/428, 앱 ID 불변), `manual/local-dev-pairing-guide.md`(개발 권한, 등록 후 페어링)

- [ ] **Step 1: 문서화** — 앱 역할 `Gateway.Developer`(허용 멤버 Users/Groups) 추가 절차(기존 `appRoles`와 **병합**, `--app-roles`는 전체 교체), 할당 후 재로그인. 관리 API 표에 `/gw/api/dev/*`, promote, `ETag`/`If-Match` 규칙, 새 오류 코드 추가.
- [ ] **Step 2: 검증** — `npm test --prefix gateway; npm run lint --prefix gateway` · PASS(문서 변경만이면 생략 가능).
- [ ] **Step 3: Commit** — `git commit -am "docs: developer role, dev apps, and etag concurrency"`
