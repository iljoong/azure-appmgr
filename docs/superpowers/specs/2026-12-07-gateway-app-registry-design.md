# Gateway 앱 레지스트리·로컬 개발 페어링 설계

> **보관용 · 레지스트리·페어링 MVP 명세.** 아래 `현재`와 Azure 검증 항목은 2026-12-07 당시 기준이다.
> [후속 개발자 앱 설계](2026-12-08-gateway-developer-apps-design.md)에서 `dev`/`live` 단계,
> `Gateway.Developer`, `If-Match` 및 승격을 추가했다.
> 현재 계약은 [구현 현황](../../research/single-gateway-bff-local-dev-design.md#구현-현황)을 참고한다.

근거 리서치: [단일 Cloud Gateway 기반 BFF와 독립 Client 앱 개발·배포 설계](../../research/single-gateway-bff-local-dev-design.md)
(이하 "리서치"). 이 문서는 리서치 중 **당시 MVP로 구현할 범위**를 정한다.

## 1. 의도와 배경

현재 구성은 Gateway(BFF, external) 1개 뒤에 `dashboard1`(Dashboard), `todos` 앱이 internal로 붙어 있다.
앱 목록은 `GATEWAY_ROUTES` 환경 변수(`infra/gateway-routes.json`)에 고정되어 있어서, 앱을 추가하거나
바꾸려면 Bicep을 다시 적용하고 Gateway revision을 재시작해야 한다. 재시작하면 메모리 세션이 사라져
모든 사용자가 다시 로그인해야 한다.

사용자 요구(사용자 발언 기준):

- "현재와 동일한 구성이지만, gateway 앱 재시작 없이 새로운 앱을 손쉽게 추가할 수 있고 관리할 수 있도록 구현"
- "최종적으로 gateway와 apps는 Azure로 배포해서 최종 검증"
- "todos 앱은 local 환경에서도 테스트할 예정"
- 순서: Gateway를 먼저 새로 개발한 뒤 `apps/dashboard`, `apps/todos`를 새 Gateway에 맞게 마이그레이션

## 2. 목표

1. **동적 앱 레지스트리:** 앱과 API를 Gateway 재시작 없이 추가, 수정, 비활성화한다. 변경 후 최대
   캐시 TTL(기본 30초) 안에 모든 요청에 반영된다.
2. **관리 수단:** 관리자 역할 사용자가 Gateway 웹 화면(`/gw/admin`)과 관리 API(`/gw/api/*`)로 앱, API
   카탈로그, 앱 멤버를 관리한다.
3. **라우팅 분리:** `/app/{app}/api/{api}/...`는 카탈로그 API로 보내며 Bearer token을 주입한다.
   그 밖의 `/app/{app}/...`는 앱의 정적 upstream으로 보내며 token을 주입하지 않는다.
4. **정적 SPA 전환:** Dashboard와 Todos는 자체 Node 서버(API relay, Azure CLI dev token)를 없애고
   nginx 정적 컨테이너가 된다. 앱은 상대 경로 `api/{api}/...`로 API를 호출한다.
5. **로컬 개발 페어링(리서치 7장, 방식 B):** 개발자 PC의 dev server(`localhost`)가 **Azure에 배포된
   Gateway**와 페어링한다. `api/*` 요청은 개발 세션 자격증명을 붙여 그 Gateway로 보낸다.
   개발자는 Azure CLI, secret, Entra redirect URI 추가 없이 개발한다. Todos로 이 흐름을 검증한다.
6. **Azure 최종 검증:** Gateway, Dashboard, Todos를 ACA에 배포한다. 운영 경로와 로컬 페어링 경로
   양쪽을 검증한다.

## 3. 비목표 (이번 범위 아님)

- 셀프서비스 등록·승인 workflow, `gw` CLI, `create-gateway-app` 템플릿, 사내 npm 배포
- 앱별 배포 identity·GitHub OIDC 자동 생성(리서치 6.4의 플랫폼 자동화). 기존 CD 방식 유지
- 세션 외부화(Redis), 다중 replica. Gateway는 **단일 replica, 메모리 세션**을 유지한다.
  Gateway 재배포 시 재로그인과 재페어링이 필요하다(기존 MVP 제약 그대로).
- 공통 셸(`/gw/shell.js`) 주입, HTML 응답 변조, Gateway가 앱 응답에 적용하는 CSP
- 앱 수명주기 4단계(`registered`/`preview`/`production`/`suspended`)와 운영 승인 절차
- [iframe + postMessage bridge 검토안](../../research/gateway-common-shell-local-client.md)

## 4. 안티 목표 (실패로 간주)

- access/refresh token, client secret, 세션 ID, 개발 세션 자격증명이 브라우저 JavaScript, 로그, upstream
  응답, Git, 이미지에 노출된다.
- 정적 upstream 요청에 `Authorization` 헤더가 붙는다.
- 앱이 선언하지 않은 API나 다른 앱 경로로 token이 나간다.
- 앱 추가 또는 변경에 Gateway 재시작이나 재배포가 필요하다.
- 같은 앱 빌드가 로컬과 Azure에서 다른 코드 경로로 동작한다(base path와 API 경로가 같아야 함).
- 동의 누락(`interaction_required`)이 반복 로그인 루프를 만든다.
- 비활성화한 앱이나 멤버에서 제외된 사용자의 개발 세션이 계속 동작한다.

## 5. 제약

- 기존 스택 유지: Gateway는 Node.js ESM(`.mjs`), `@azure/msal-node`, `node:http`. 프레임워크를 추가하지 않는다.
- Azure: 기존 ACA environment, ACR, Key Vault, Gateway managed identity(`infra/*.bicep`)를 재사용한다.
- Entra: 단일 Gateway 앱 등록(confidential client). 카탈로그 API의 delegated permission과 관리자 동의는
  플랫폼(=사용자)이 미리 부여한다.
- Windows 개발 PC에서 동작해야 한다. 개발자 PC에는 Azure 권한이 없다고 가정한다.
- 레지스트리 변경에 Entra 작업이 필요하지 않아야 한다(새 API를 카탈로그에 추가할 때는 예외).

## 6. 결정 사항

### 6.1 사용자 결정

| 항목 | 결정 |
|---|---|
| 구성 | 현재와 같은 구성(Gateway 1개 + internal 앱들) |
| 핵심 기능 | Gateway 재시작 없는 앱 추가와 관리 |
| 작업 순서 | Gateway 먼저, 이후 Dashboard·Todos 마이그레이션 |
| 작업 공간 | 새 워크트리 `azure-pgapi-gw-registry`, 브랜치 `copilot/gateway-registry` |
| 검증 | Azure에 배포해 최종 검증, Todos는 로컬 환경에서도 테스트 |

### 6.2 내 판단 (검토 필요)

| 항목 | 결정 | 이유 |
|---|---|---|
| 로컬 테스트 방식 | 리서치 7장 개발 페어링(로컬 dev server → **Azure Gateway**) | 리서치 권장안. 개발자 PC에 Azure 권한과 secret이 필요 없음 |
| Gateway 위치 | 기존 `gateway/`를 같은 폴더에서 다시 작성한다. 새 폴더는 만들지 않는다 | CD, Dockerfile, infra 경로 재사용. 이력은 Git이 보존 |
| 레지스트리 저장소 | **Azure Table Storage**(테이블 `apps`, `apis`). Gateway managed identity에 `Storage Table Data Contributor`. 로컬 Gateway 실행용 **JSON 파일 저장소** 구현을 함께 둔다 | 비용·구성 최소. 저장소 인터페이스 1개에 구현 2개 |
| 캐시 | 메모리 캐시 TTL 30초(`REGISTRY_CACHE_TTL_SECONDS`). 관리 API로 변경하면 같은 인스턴스 캐시를 즉시 무효화 | 단일 replica이므로 즉시 반영. 저장소 직접 수정도 30초 안에 반영 |
| 관리 권한 | Gateway 앱 등록의 앱 역할 `Gateway.Admin`. 로그인 시 ID token `roles` claim을 세션에 저장 | Entra 표준 방식. 별도 사용자 DB 없음 |
| 개발 권한 | 앱 레코드의 `members`(Entra object ID 또는 UPN) 또는 `Gateway.Admin`만 해당 앱에 페어링 가능. `Gateway.Developer` 역할은 이번에 만들지 않음 | 셀프서비스 등록이 비목표라 역할 하나로 충분 |
| 앱 접근 제어 | 앱 레코드 `access`: `"all"`(로그인 사용자 전체, 기본값) 또는 `"members"`(멤버와 관리자만) | 현재 동작(누구나 접근)을 유지하면서 제한 옵션 제공 |
| 앱 상태 | `enabled: true/false`. `false`이면 404와 개발 세션 즉시 무효 | 4단계 수명주기 대신 최소 상태 |
| 로그인 scope | `openid profile offline_access`만 요청. API 호출 때 API별 `acquireTokenSilent` | 리서치 8.2. 현재의 route별 재로그인(`loginRoute`) 로직 제거 |
| `interaction_required` 처리 | 동의 누락(`AADSTS65001`, `consent_required`)이면 세션을 유지하고 `403 CONSENT_REQUIRED`를 반환한다. 그 밖의 경우(refresh token 만료, MFA, Conditional Access)는 `401 AUTH_REQUIRED` + `loginUrl`로 재로그인을 유도한다. 단, 로그인 후 2분 안에 같은 API에서 다시 발생하면 루프를 막기 위해 `403 AUTH_INTERACTION_REQUIRED`를 반환한다. 개발 세션은 재로그인 대신 `401 DEV_SESSION_INVALID`를 반환한다 | 동의 누락만 세션 유지가 맞다. 나머지는 재로그인으로만 해결된다 |
| API scope | 카탈로그의 `scopes`에 기존 설정과 같은 `api://<app-id>/.default`를 사용한다 | 현재 로컬 Gateway 설정이 이미 이 scope로 동작함 |
| `devUpstream` | API 카탈로그 필드로 지원(선택). 개발 세션 요청만 `devUpstream`으로 보냄. 비어 있으면 `upstream` 사용 | 리서치 5.3. 이번 배포에서는 비워 둠(운영 API 사용) |
| 정적 upstream 검증 | `https://*.internal.<ACA defaultDomain>`만 허용(`GATEWAY_STATIC_UPSTREAM_SUFFIX`). 로컬 Gateway 실행에서는 loopback `http`도 허용 | 리서치 8.1 |
| API upstream 검증 | `https` origin(경로 허용, 자격증명·query·fragment 금지). 로컬은 loopback `http` 허용 | 기존 `httpUrl` 규칙 유지 |
| 앱 정적 호스팅 | 공통 nginx 이미지 패턴(`Dockerfile` + `nginx.conf`, 포트 8080, SPA fallback, `/app/{app}/` base로 빌드) | 리서치 9장 |
| Gateway → 정적 upstream 경로 | Gateway는 `/app/{app}` prefix를 **유지**해 그대로 전달하고, nginx가 `/app/{app}/`로 서빙 | 로컬 Vite와 같은 base path. 경로 재작성 버그 제거 |
| 로컬 dev 도구 | 저장소 내 패키지 `packages/gateway-dev`: Vite plugin `gatewayDev({ gateway, app })`. Dashboard와 Todos 모두 Vite로 개발 | 리서치 7장. 사내 npm 배포는 비목표라 `file:` 의존성 사용 |
| Todos 빌드 | esbuild + Node 서버에서 **Vite multi-page**(`todos.html`→`index.html`, 테스트 콘솔, 가이드)로 전환 | 페어링 plugin 하나로 통일 |
| 기존 앱 이름 | 레지스트리 앱 이름은 `dashboard`, `todos`. 기존 `dashboard1` 경로는 유지하지 않음(컷오버) | 단순화. 북마크 영향은 감수 |
| 페어링 callback 포트 | `GATEWAY_DEV_PORTS` 기본 `5173-5179` | 리서치 16장 6항 |
| 개발 세션 TTL | 유휴 2시간, 절대 12시간. 부모 Gateway 세션이 만료·로그아웃되면 함께 무효 | 짧은 TTL |

## 7. 구조

```text
운영/미리보기
브라우저 ─(HttpOnly 세션 쿠키)→ Gateway (external, 1 replica)
                                 ├─ /gw/admin, /gw/api/*      관리 화면·API (Gateway.Admin)
                                 ├─ /dev/pair, /dev/token     개발 페어링
                                 ├─ /app/{app}/api/{api}/...  → 카탈로그 API (Bearer, API scope)
                                 └─ /app/{app}/...            → 앱 staticUpstream (token 없음, prefix 유지)
                                 └─ 레지스트리: Azure Table Storage (TTL 캐시)

로컬 개발
브라우저 → http://localhost:5173/app/todos/  (Vite, HMR)
              ├─ /app/todos/api/*  ─(X-Gateway-Dev-Session)→ Azure Gateway → API
              ├─ /auth/me           ─(X-Gateway-Dev-Session)→ Azure Gateway
              └─ /__gw/callback    페어링 완료 처리 (plugin 내부)
```

### 7.1 데이터 모델

앱 레코드:

```json
{
  "app": "todos",
  "displayName": "할 일",
  "enabled": true,
  "access": "all",
  "members": ["<entra-object-id-or-upn>"],
  "apis": ["todo"],
  "staticUpstream": "https://todos.internal.<defaultDomain>",
  "updatedAt": "2026-12-07T00:00:00Z",
  "updatedBy": "<upn>"
}
```

- `app`: `^[a-z0-9][a-z0-9-]{1,30}$`. 예약어 `auth`, `dev`, `gw`, `api`, `app`, `healthz`는 쓸 수 없다.
- `staticUpstream`: 비어 있으면 정적 요청에 `503 APP_NOT_DEPLOYED`를 반환한다. 이 경우에도 로컬 개발 API 경로는 동작한다.

API 카탈로그 레코드:

```json
{
  "name": "todo",
  "upstream": "https://<todo-api-host>",
  "devUpstream": null,
  "scopes": ["api://<todo-api-app-id>/.default"]
}
```

초기 데이터: `pgapi`(Dashboard, upstream의 `/api/rows` 사용), `todo`(Todos, `/api/todos` 사용).
앱 경로 `/app/dashboard/api/pgapi/api/rows`는 `https://<pgapi>/api/rows`로 전달된다.

### 7.2 Gateway 요청 처리

| 경로 | 인증 | 동작 |
|---|---|---|
| `GET /` | 선택 | 로그인 상태면 접근 가능한 활성 앱 목록. 관리자면 관리 링크 표시 |
| `/auth/login`, `/auth/callback`, `/auth/logout`, `/auth/me` | 기존과 같음 | `/auth/me`는 `{ name, username, roles }`를 반환한다. 개발 세션 헤더로도 호출할 수 있다 |
| `/app/{app}/api/{api}/...` | 쿠키 세션 또는 개발 세션 | 앱 활성·접근 확인 → `{api}`가 앱 `apis`에 있는지 확인 → token 획득 → 카탈로그 upstream으로 프록시. 쿠키 세션의 비안전 메서드는 기존 Origin 검사 적용 |
| `/app/{app}/...` 그 외 | 쿠키 세션 | 앱 활성·접근 확인 → `staticUpstream`으로 prefix를 유지한 채 프록시. `Authorization`과 쿠키 제거. 개발 세션 헤더 요청은 거부 |
| `/gw/admin` | `Gateway.Admin` | 관리 화면(서버 렌더링 HTML + 작은 정적 JS, 인라인 스크립트 없음, CSP) |
| `/gw/api/apps[/{app}]`, `/gw/api/apis[/{name}]` | `Gateway.Admin` | 목록, 조회, 생성(`POST`), 수정(`PUT`), 삭제(`DELETE`). JSON, Origin 검사, 입력 검증 |
| `/gw/api/apps/{app}/dev-sessions` | `Gateway.Admin` | 해당 앱 개발 세션 목록(사용자, 만료 시각)과 전체 취소(`DELETE`) |
| `/dev/pair`, `/dev/token` | 7.3절 | 개발 페어링 |
| `/healthz` | 없음 | 기존과 같음. 저장소 연결 실패는 응답에 포함하지만 상태는 200을 유지한다(앱 목록은 마지막 캐시를 사용) |

- 프록시 응답 처리(hop-by-hop 제거, `Set-Cookie` 제거, `Location` 재작성, 타임아웃)는 현재 `proxy.mjs` 규칙을 따른다.
- API 경로 upstream에는 `X-Forwarded-*`를 보내지 않는다. 경로 탐색(`..`, `\`, 인코딩 우회) 거부 규칙은 현재 `matchRoute` 규칙을 유지한다.
- 레지스트리 조회가 실패하면 마지막 정상 캐시로 계속 서비스한다. 캐시가 없으면 `503 REGISTRY_UNAVAILABLE`을 반환한다.
- 감사 로그: 관리 API로 변경할 때마다 `console` 구조화 로그 1줄(행위자 UPN, 작업, 대상)을 남긴다. 값에 secret은 포함하지 않는다.

### 7.3 개발 페어링

리서치 7장 시퀀스를 따른다.

1. plugin이 PKCE verifier/challenge와 `state`를 만들고 브라우저로
   `https://<gw>/dev/pair?app=todos&port=5173&challenge=...&state=...`를 연다.
2. Gateway는 쿠키 세션을 요구하고(없으면 로그인 후 복귀), 앱 활성과 페어링 권한(멤버 또는 관리자),
   허용 포트를 확인한다. 확인 화면에서 사용자가 승인 버튼(`POST`, Origin 검사)을 누르면
   `http://localhost:{port}/__gw/callback?code=...&state=...`로 302 응답한다. 1회용 code의 만료는 60초다.
3. plugin이 `state`를 검증하고 `POST /dev/token { code, verifier }`를 서버 간 호출한다.
   Gateway는 불투명한 랜덤 자격증명(32바이트)을 발급한다. 자격증명은 부모 쿠키 세션의 MSAL client와
   account를 참조한다.
4. plugin은 자격증명을 프로세스 메모리에만 둔다. `/app/{app}/api/*`와 `/auth/me` 프록시 요청에
   `X-Gateway-Dev-Session` 헤더로 붙인다. 브라우저 쿠키는 Gateway로 보내지 않는다.
5. Gateway가 401 `DEV_SESSION_INVALID`를 반환하면 plugin은 자격증명을 버린다. 다음 페이지 요청에서
   다시 페어링한다.

자격증명 검증 규칙: 발급 앱의 `api/*`와 `/auth/me`에만 유효하다. 앱이 비활성화되거나 사용자가 멤버에서
빠지면(관리자는 예외) 다음 요청부터 거부한다. 관리 API, 정적 경로, 다른 앱에는 쓸 수 없다.

로컬 로그아웃: 앱의 로그아웃 form(`POST /auth/logout`)을 plugin이 가로채 개발 자격증명을 폐기하고 앱 첫 화면으로 이동시킨다.

### 7.4 Client 계약 (Dashboard, Todos 공통)

1. `/app/{app}/` base로 빌드한다(`vite build --base /app/{app}/`, plugin이 설정).
2. API는 `api/{api}/...` 상대 경로로 호출한다.
3. 사용자 표시는 `GET /auth/me`, 로그아웃은 `POST /auth/logout` form을 사용한다.
4. 401 `AUTH_REQUIRED`(응답의 `loginUrl`)를 받으면 최상위 창을 `loginUrl`로 이동한다. 403 `CONSENT_REQUIRED`는 메시지로 표시한다.
5. 앱에는 token, secret, Azure CLI 의존성이 없다.

마이그레이션 영향:

- Dashboard: `server/index.mjs`, `server/dev-token.mjs`와 테스트를 삭제한다. `session.ts`는 `/auth/me`를 사용하고
  `dashboard-api.ts`는 `api/pgapi/api/rows`를 호출한다. nginx Dockerfile로 바꾼다.
- Todos: `server.js`, `dev-token.js`를 삭제한다. `todo-api.js`의 collection을 `api/todo/api/todos`로 바꾼다.
  이전 서버의 입력 검증(UUID 경로, 메서드 허용 목록, 64KB 본문 제한)은 Gateway의 일반 규칙과 Todo API가 맡는다.
  Gateway에는 일반 본문 크기 상한(기본 1MB)을 둔다. Vite multi-page로 바꾸고 nginx Dockerfile을 쓴다.
- `manual/`의 관련 가이드와 앱 README를 새 계약에 맞게 갱신한다.

### 7.5 Gateway 설정 (환경 변수)

| 변수 | 설명 |
|---|---|
| `GATEWAY_PUBLIC_ORIGIN`, `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET` | 기존과 같음 |
| `REGISTRY_STORE` | `table` 또는 `file` |
| `REGISTRY_TABLE_ENDPOINT` | 예: `https://<account>.table.core.windows.net` (`table`일 때) |
| `AZURE_CLIENT_ID` | Table 접근용 user-assigned managed identity client ID(`DefaultAzureCredential`) |
| `REGISTRY_FILE` | `file` 저장소 경로(로컬 Gateway 실행용) |
| `REGISTRY_CACHE_TTL_SECONDS` | 기본 30 |
| `GATEWAY_STATIC_UPSTREAM_SUFFIX` | 예: `.internal.<defaultDomain>` |
| `GATEWAY_DEV_PORTS` | 기본 `5173-5179` |

`GATEWAY_ROUTES`, `GATEWAY_ROUTES_FILE`, `infra/gateway-routes.json`은 삭제한다.

## 8. 인프라와 배포

**당시 Azure 상태(2026-12-07 확인):** 리소스 그룹에는 Todo API(external)와
기존 Dashboard(external, 포트 3000)만 있었다. Gateway는 아직 Azure에 배포되어 있지 않았다.

**배포 방식(내 판단):**

- 브랜치에서 운영자가 수동으로 배포한다(Bicep + `az`, `infra/README.md` 절차). 그다음 merge하고, 이후 릴리스는 CD로 한다.
  Gateway가 새로 생기므로 기존 서비스를 중단할 일이 없다.
- Dashboard와 Todos는 **새 Container App `dashboard`, `todos`**(internal, nginx 8080)로 배포한다.
  기존 Dashboard는 건드리지 않는다. 검증이 끝난 뒤 삭제할지는 사용자가 정한다(이번 범위 아님).
- GitHub 변수 `ACA_APP_NAME`은 target별 이름(`dashboard`, `todos`)으로 대체한다.
- Entra 수동 작업(사용자): Gateway 앱 등록에 `https://<gateway-fqdn>/auth/callback` redirect URI를 추가한다.

- `infra/registry.bicep`(신규): Storage account를 만든다. 공유 키는 끄고, blob 익명 접근은 막고, 최소 TLS는 1.2로 둔다.
  공용 네트워크 접근은 Key Vault처럼 Entra 인증으로 **허용**한다(private endpoint는 비목표). 테이블 `apps`·`apis`를 만들고,
  Gateway managed identity에 `Storage Table Data Contributor`(계정 범위)를 부여한다.
- `infra/gateway.bicep`: `GATEWAY_ROUTES`를 제거하고 7.5절 변수를 추가한다. 단일 replica를 유지한다.
- `infra/app.bicep`: 정적 nginx 앱용으로 일반화한다(`targetPort` 8080, `API_HOST` 등 런타임 env 제거, internal).
  Dashboard와 Todos가 같은 템플릿을 쓴다.
- `infra/release.mjs`, `.github/workflows/deploy.yml`: target에 `dashboard`, `todos`, `gateway`를 둔다.
  `ci.yml`은 새 패키지 테스트를 포함한다.
- 레지스트리 초기 데이터는 `gateway/scripts/seed-registry.mjs`로 넣는다. 이 스크립트는 JSON 입력을 받아 관리 API 대신
  Table에 직접 upsert한다. 운영자의 Azure CLI 자격증명(`DefaultAzureCredential`)을 사용한다.
  이후 변경은 관리 화면이나 관리 API로 한다.
- Entra(사용자 수동 작업, `infra/README.md`에 절차 기술): Gateway 앱 등록에 앱 역할 `Gateway.Admin`을 정의하고
  본인에게 할당한다. pgapi와 Todo API의 delegated permission과 관리자 동의를 확인한다.
- `infra/README.md`의 "새 앱 추가" 절차를 바꾼다: 앱 ACA 배포 → 관리 화면에서 앱 등록(또는 `staticUpstream` 입력). Gateway 재배포는 없다.

## 9. 테스트와 최종 검증

**단위·통합 테스트**(`node --test`, 기존 스타일): 리서치 13장 중 범위에 해당하는 항목:

- 정적 요청에 `Authorization` 없음, prefix 유지. API 요청에 해당 API scope token만 있음
- 미선언 API, 다른 앱 prefix, 비활성 앱, `access: members` 비멤버 거부
- 레지스트리 변경이 TTL 또는 관리 API 무효화 후 재시작 없이 반영. 저장소 장애 시 마지막 캐시 사용
- 관리 API: 비관리자 403, Origin 검사, 이름·예약어·URL 검증, 감사 로그에 secret 없음
- 페어링: 비멤버, 비허용 포트, 재사용 code, 틀린 verifier, 만료 code 거부. 개발 자격증명으로 관리 API,
  정적 경로, 다른 앱 거부. 멤버 제외나 앱 비활성화 후 즉시 무효. 부모 세션 로그아웃 시 무효
- `interaction_required`이면 세션 유지 + `403 CONSENT_REQUIRED`
- plugin: 자격증명이 브라우저 응답에 노출되지 않음, `state` 불일치 거부, 401 수신 시 재페어링

**Azure 최종 검증**(사용자 실행 또는 함께 실행):

1. Gateway, Dashboard, Todos를 배포하고 seed한다. `/healthz`와 smoke를 확인한다.
2. 브라우저에서 `/app/dashboard/`와 `/app/todos/`에 로그인하고, 조회, Todo CRUD, 로그아웃을 확인한다.
3. Gateway를 재시작하지 않고 관리 화면에서 앱을 추가하거나 비활성화하고 30초 안에 반영되는지 확인한다.
   예: Todos 비활성화 후 404, 다시 활성화.
4. 로컬 PC에서 `npm --prefix apps/todos run dev`로 Azure Gateway와 페어링한 뒤
   `http://localhost:5173/app/todos/`에서 Todo CRUD와 HMR을 확인한다. 이어서 멤버 제거 후 거부되는지 확인한다.

## 10. 구현 단계 (계획 수립 시 세분화)

1. Gateway: 설정, 레지스트리(저장소 인터페이스, file/table, 캐시), 라우팅 분리, API별 token, 역할 claim
2. Gateway: 관리 API와 관리 화면
3. Gateway: 개발 페어링(`/dev/*`, 개발 세션)
4. `packages/gateway-dev` Vite plugin
5. Dashboard 마이그레이션(정적 SPA + nginx + plugin)
6. Todos 마이그레이션(Vite multi-page + nginx + plugin)
7. 인프라, CD, 문서 갱신
8. Azure 배포와 최종 검증

## 11. 빌더에게 맡기는 것

- 모듈 분할과 파일 이름(`gateway/src/*`), 관리 화면의 구체적인 UI
- Table Storage 엔터티 스키마 세부(배열은 JSON 문자열 컬럼 등)와 SDK 사용(`@azure/data-tables`, `@azure/identity`)
- nginx 설정 세부(캐시 헤더, 보안 헤더)
- plugin 내부의 프록시 구현(Vite `server.proxy` 또는 미들웨어)
