# BFF 게이트웨이 설계

> **보관용 · 대체됨.** 초기 BFF 설계다. 대시보드 Node 중계·정적 라우트 JSON·로컬 L1/L2는 당시 기준이다.
> 후속 [레지스트리·페어링 설계](2026-12-07-gateway-app-registry-design.md)에서 정적 앱과 카탈로그 API의 경로를 분리했다.
> 현재 경로·인증·앱 구성은 [구현 현황](../../research/single-gateway-bff-local-dev-design.md#구현-현황)을 참고한다.

## 배경과 목적

현재 대시보드는 단일 ACA 앱(external ingress)이다. Node 서버(`server/index.mjs`)가 SPA 정적 파일, 공개 SPA 설정(`/auth/config`), `POST /api/rows` 중계를 제공하고, 브라우저의 `@azure/msal-browser`가 PKCE로 로그인해 액세스 토큰을 `sessionStorage`에 보관한다.

앞으로 이런 사용자 앱(대시보드류)이 여러 개의 ACA로 늘어난다. 앱마다 Entra 로그인·토큰 처리·외부 노출을 반복하지 않도록 **BFF(Backend for Frontend) 패턴의 게이트웨이**를 둔다.

- 게이트웨이: 유일한 external ingress 앱. Entra 로그인, 서버 측 세션, 경로별 토큰 취득, `/app/{name}/*` 리버스 프록시.
- 사용자 앱(예: `dashboard1`): internal ingress. 로그인 코드 없이 요청에 들어온 `Authorization` 헤더만 사용.
- 접근 URL: `https://<gateway-fqdn>/app/dashboard1/`

## 목표

1. 브라우저에는 토큰이 없고 HttpOnly 세션 쿠키만 존재한다.
2. 새 앱 추가 = 앱 ACA 배포 + 게이트웨이 라우트 JSON에 한 항목 추가. 게이트웨이 코드 변경 없음.
3. 같은 앱 이미지·코드가 로컬과 ACA에서 **코드 수정 없이** 동작한다(환경변수만 다름).
4. 로컬에서도 앱은 운영과 같은 방식(들어온 Bearer 토큰)으로 사용자 권한의 액세스 토큰을 받아 API를 호출한다.

## 비목표 (이번 범위 아님)

- 다중 인스턴스 게이트웨이, 공유 세션 저장소(Redis 등). MVP는 단일 인스턴스.
- 앱별 접근 제어. 처음에는 로그인한 사용자 누구나 모든 앱에 접근하고 데이터 권한은 백엔드 API가 판정한다.
- 게이트웨이 Admin 페이지(Entra App Role 관리).
- 커스텀 도메인·인증서. ACA 기본 FQDN을 사용한다.
- 기존 대시보드 URL 병행 운영. 컷오버 방식으로 전환한다.
- Microsoft 계정 전역 로그아웃 보장(로그아웃 시 Entra 로그아웃 엔드포인트로 이동은 하지만 SSO 상태는 Entra 정책에 따름).

## 실패로 간주하는 것 (안티 목표)

- 액세스/리프레시 토큰이나 client secret이 브라우저, 로그, 앱으로 가는 응답, 이미지, Git에 노출됨.
- 게이트웨이 세션 쿠키가 업스트림 앱으로 전달됨.
- 앱이 로컬과 ACA에서 서로 다른 코드 경로(빌드 플래그로 갈라지는 분기 등)를 가짐. 단, 아래 L2 개발 전용 토큰 주입은 운영에서 비활성화가 강제되는 예외다.
- 사용자 앱이 external ingress로 남아 게이트웨이를 우회해 접근 가능함.

## 결정사항 (사용자 결정)

| 항목 | 결정 |
|---|---|
| 인증 모델 | 정석 BFF. 게이트웨이가 Confidential Client로 Auth Code 로그인, 토큰은 서버에만 보관 |
| 게이트웨이 기술 | Node.js (기존 서버 스타일 재사용, `@azure/msal-node`) |
| 세션 저장소 | MVP: 메모리, 단일 인스턴스. 주의사항과 확장 시 수정사항을 문서화 |
| 신원 전달 | 옵션 A. 게이트웨이가 라우트별 scope로 토큰을 받아 `Authorization: Bearer`로 앱에 주입, 앱이 API로 중계 |
| 로컬 개발 | 둘 다 지원. 기본 L1(로컬 게이트웨이 + 앱), 단독 UI 개발은 L2(앱 dev 전용 토큰 주입) |
| 경로 접두사 | 게이트웨이가 `/app/{name}` 접두사를 제거하고 `X-Forwarded-Prefix` 추가 |
| 자격 증명 | Client secret. 로컬은 `.env`, ACA는 Key Vault 참조 secret |
| Entra 앱 등록 | 게이트웨이용 신규 앱 등록(Web 플랫폼) |
| 앱별 권한 | 처음은 전체 허용. 향후 Entra App Role + 게이트웨이 Admin 페이지 |
| 라우트 설정 | 저장소의 `infra/gateway-routes.json`이 원본. 운영자가 Bicep으로 `GATEWAY_ROUTES` 환경변수에 적용(CD 권한 확대 없음) |
| 저장소 구조 | 모노레포. 이 저장소에 `gateway/` 추가 |
| 배포 트리거 | 기존처럼 수동 실행 + `production` 승인 유지, 워크플로 입력으로 대상 앱(`gateway`/`dashboard1`) 선택 |
| pgapi API | API 앱 등록은 우리가 수정 가능. API는 클라이언트 앱 제한 없이 scope만 검사 → 게이트웨이 토큰 수용. L2용 Azure CLI 사전 승인도 추가 가능 |
| Key Vault | 신규 생성(RBAC 모드, 공용 네트워크). Bicep으로 관리 |
| 도메인 | ACA 기본 FQDN. 커스텀 도메인은 추후 |
| 전환 | 컷오버(기존 external URL 폐기 후 internal 전환) |

## 아키텍처

```
Browser ──HTTPS + __Host-session cookie──▶ Gateway ACA (external, replica 1)
                                             │  /auth/login, /auth/callback, /auth/logout
                                             │  /app/{name}/*  ── acquireTokenSilent(route.scopes)
                                             ▼
                              Authorization: Bearer <user token, aud=API>
                              X-Forwarded-Prefix: /app/{name}
                                             ▼
                              dashboard1 ACA (internal ingress)
                                             │  POST api/rows → Bearer 그대로 중계
                                             ▼
                                   pgapi API (토큰 검증·권한 판정)
```

### 경로별 scope 토큰

라우트 JSON 예:

```json
[
  { "name": "dashboard1",
    "upstream": "https://dashboard1.internal.<env-default-domain>",
    "scopes": ["api://<pgapi-app-id>/.default"] }
]
```

사용자는 게이트웨이에서 한 번 로그인하고, 게이트웨이는 세션별 MSAL 캐시(리프레시 토큰 포함)를 서버 메모리에 보관한다. `/app/dashboard1/*` 요청마다 그 라우트의 `scopes`로 `acquireTokenSilent`를 호출해 해당 API용 토큰(MSAL 캐시가 만료 전까지 재사용)을 주입한다. 앱마다 다른 API를 사용해도 같은 리프레시 토큰으로 각 리소스 토큰을 받는다. 그러려면 게이트웨이 앱 등록에 라우트에 등장하는 모든 API의 delegated 권한과 동의가 있어야 한다. 로그인 시에는 `openid profile offline_access`와 첫 라우트(또는 설정된 기본) scope를 요청한다.

## 게이트웨이 동작

### 엔드포인트

| 경로 | 동작 |
|---|---|
| `GET /` | 등록된 앱 목록(링크) 페이지. 미로그인이면 로그인 링크 |
| `GET /auth/login?returnTo=` | Auth Code + PKCE 요청 시작. `returnTo`는 같은 출처의 상대 경로만 허용(오픈 리디렉트 방지) |
| `GET /auth/callback` | state/PKCE 검증, `acquireTokenByCode`, 세션 생성(세션 ID 재발급), `returnTo`로 302 |
| `GET/POST /auth/logout` | 세션 폐기 후 Entra 로그아웃(`post_logout_redirect_uri` = 게이트웨이 `/`)으로 이동. 상태 변경이므로 POST + 출처 검사 권장 |
| `GET /auth/me` | `{ name, username }` 또는 401. 게이트웨이 자체 UI용 |
| `GET /healthz` | 인증 없이 200. readiness probe용 |
| `/app/{name}` | `/app/{name}/`로 301(상대 경로 해석을 위해) |
| `/app/{name}/*` | 인증 필요. 프록시(아래) |
| 그 외 | 404 |

### 프록시 규칙

- 미인증: 탐색 요청(`Sec-Fetch-Mode: navigate` 또는 `Accept`에 `text/html`)은 `/auth/login?returnTo=<원래 경로>`로 302, 그 외는 401 JSON `{ code: 'AUTH_REQUIRED', loginUrl }`.
- `acquireTokenSilent`가 interaction 필요로 실패하면 세션을 폐기하고 위와 같이 처리한다.
- 업스트림 요청: 접두사 제거한 경로+쿼리, 메서드·본문 스트리밍, 요청 헤더 중 `Cookie`, `Authorization`, 홉별 헤더 제거 후 `Authorization: Bearer <token>`, `X-Forwarded-Prefix`, `X-Forwarded-Host`, `X-Forwarded-Proto`를 설정한다.
- 응답: 상태·본문 스트리밍. 업스트림의 `Set-Cookie`는 제거(MVP에서 앱 쿠키 불필요). 업스트림의 절대 `Location`은 그대로 두지 않고 접두사 기준으로 재작성하거나 제거한다.
- 상태 변경 메서드(POST 등): `Origin`(없으면 `Sec-Fetch-Site`)이 게이트웨이 출처와 같아야 함. CSRF 방어는 게이트웨이가 담당한다.
- 타임아웃(기존과 동일하게 30초 수준), 업스트림 연결 실패 시 502 JSON.
- 업스트림 URL 검증: HTTPS만 허용, loopback은 HTTP 허용(기존 `API_HOST` 검증 규칙과 동일).

### 세션

- 쿠키: 운영 `__Host-gw` (Secure, HttpOnly, SameSite=Lax, Path=/), 로컬 HTTP는 `gw`(Secure 없이). 값은 무작위 세션 ID만.
- 저장: 프로세스 메모리 `Map`. 유휴 만료(예: 8시간)와 절대 만료를 두고 주기적으로 정리한다.
- 로그인 진행 상태(state, PKCE verifier, nonce, returnTo)는 별도 단기(10분) 저장 항목.

### 설정 (환경변수)

| 변수 | 설명 |
|---|---|
| `GATEWAY_PUBLIC_ORIGIN` | 예: `https://gw.<domain>` 또는 `http://localhost:8080`. 리디렉션 URI = `${origin}/auth/callback` |
| `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET` | 게이트웨이 앱 등록 |
| `GATEWAY_ROUTES` | 라우트 JSON 문자열. 대안으로 `GATEWAY_ROUTES_FILE` 경로 |
| `HOST`, `PORT` | 기본 로컬 `127.0.0.1:8080`, 컨테이너 `0.0.0.0:3000` |

시작 시 설정을 검증하고 실패하면 비밀 값 없이 원인만 출력하고 종료한다. 라우트 `name`은 `^[a-z0-9][a-z0-9-]*$`.

## 사용자 앱(dashboard1) 변경

앱 계약: **요청마다 `Authorization` 헤더가 들어온다. 로그인은 앱 책임이 아니다.**

- 제거: `@azure/msal-browser`, `src/auth.ts`의 MSAL 로직, 서버의 `/auth/config`, `/auth/callback` 처리, `server/spa-config.mjs`, `ENTRA_*` 앱 환경변수.
- 브라우저: `fetch('api/rows')`(상대 경로, Authorization 없음). 401 수신 시 현재 경로를 `returnTo`로 하여 게이트웨이 로그인으로 이동.
- 서버 `api/rows`: 들어온 Bearer를 `API_HOST`로 중계(기존 로직 유지). 출처 검사는 `X-Forwarded-Host`가 있으면 그 값과 비교하도록 바꾸거나 게이트웨이로 이관한다(게이트웨이 경유 시 `Host`가 내부 FQDN이 되어 기존 검사가 실패함).
- 사용자 표시: 새 `GET api/me`가 들어온 토큰의 클레임(`name`, `preferred_username`)을 서명 검증 없이 **표시용으로만** 디코드해 반환. L1/L2/ACA 모두 동일하게 동작한다.
- 로그인/로그아웃 링크: 게이트웨이 기준 절대 경로(`/auth/login`, `/auth/logout`). L2 단독 실행에서는 로그아웃이 의미 없으므로 `api/me` 응답에 `logoutUrl`(설정값, 없으면 미표시)을 포함한다.
- Vite `base: './'`, 모든 자산·API 경로 상대. 앱 내부 라우팅이 생기면 `X-Forwarded-Prefix` 기반 base를 사용한다(현재 앱은 클라이언트 라우팅 없음).
- 앱 ACA ingress는 internal. 앱은 `Authorization`이 없는 `api/*`에 401을 유지한다.

### 로컬과 ACA에서 코드 수정 없이 동작하기 위한 규칙

1. 앱은 로그인·토큰 발급 코드를 갖지 않는다. 토큰은 항상 요청 헤더로 들어온다.
2. 모든 URL은 상대 경로. 앱은 자신이 `/`에 있는지 `/app/dashboard1/`에 있는지 몰라도 된다.
3. 환경 차이는 환경변수로만 표현한다(`API_HOST`, 게이트웨이 `GATEWAY_ROUTES` 등). 같은 Docker 이미지를 사용한다.
4. 앱은 게이트웨이가 넣는 `X-Forwarded-*` 외의 게이트웨이 내부 구현에 의존하지 않는다.

### 로컬 실행 방식

- **L1 (기본, 운영과 동일 경로)**: 게이트웨이 `npm run dev`(localhost:8080)와 앱 `npm run dev`(localhost:5173)를 함께 실행. 로컬 `GATEWAY_ROUTES`의 dashboard1 upstream은 `http://localhost:5173`. 브라우저는 `http://localhost:8080/app/dashboard1/`. 게이트웨이 앱 등록의 Web 리디렉션 URI에 `http://localhost:8080/auth/callback` 추가. Vite HMR 웹소켓은 게이트웨이를 거치지 않고 앱 포트로 직접 연결하도록 설정한다(게이트웨이는 WebSocket 업그레이드를 지원하지 않음).
- **L2 (단독 UI 개발)**: 앱만 `npm run dev`로 실행. `--dev` 모드에서만 동작하는 미들웨어가 `Authorization`이 없는 `api/*` 요청에 개발자 본인의 사용자 토큰을 주입한다. 운영 실행(`npm start`/컨테이너, `NODE_ENV=production`)에서는 해당 모듈을 로드하지 않으며 설정돼 있어도 시작을 거부한다. 토큰 취득 수단은 아래 "빌더에게 남긴 결정" 참고.

## 인프라와 배포

- 신규 `infra/gateway.bicep`: external ingress, `minReplicas = maxReplicas = 1`, 기존 릴리스 흐름과 같은 `activeRevisionsMode: 'Multiple'` + 고정 가중치(항상 한 revision 100%, 메모리 세션이므로 분할 금지), 사용자 할당 관리 ID로 ACR pull + Key Vault secret 참조(`ENTRA_CLIENT_SECRET`), `GATEWAY_ROUTES`, readiness `/healthz`.
- 기존 `infra/app.bicep`: dashboard1을 `externalIngress=false`로 배포하고 `ENTRA_*` 환경변수 제거. 컨테이너 readiness 경로는 `/` 유지.
- Key Vault: 신규 `infra/keyvault.bicep`(RBAC 모드, 공용 네트워크, soft delete/purge protection). secret 값은 Bicep에 넣지 않고 운영자가 `az keyvault secret set`으로 등록. 게이트웨이 관리 ID에 Vault 범위 `Key Vault Secrets User`.
- 라우트: `infra/gateway-routes.json`(커밋됨, 비밀 없음)을 `gateway.bicep`이 `loadTextContent`로 읽어 `GATEWAY_ROUTES`로 설정. 새 앱 추가 = JSON 한 항목 + 운영자의 `what-if`/`create`. CD 이미지 릴리스는 기존 템플릿의 환경변수를 그대로 복사하므로 라우트를 덮어쓰지 않는다.
- Entra: 게이트웨이 신규 앱 등록(Web 플랫폼, 리디렉션 `https://<gw-fqdn>/auth/callback`, `http://localhost:8080/auth/callback`, front-channel 로그아웃 없음), pgapi API delegated 권한 + 관리자 동의, client secret 발급(만료 관리 문서화). pgapi API 등록에 L2용 Azure CLI 클라이언트 사전 승인 추가.
- CI/CD: CI는 루트(대시보드)와 `gateway/` 테스트·빌드·이미지 스모크를 모두 실행. CD(`deploy.yml`)는 수동 실행 입력 `target`(`gateway`|`dashboard1`)으로 앱 이름·빌드 컨텍스트·스모크 방식을 선택한다. `infra/release.mjs`는 이 값들을 파라미터로 받도록 일반화한다. CD ID에는 게이트웨이 앱 범위 `Container Apps Contributor`와 게이트웨이 이미지 저장소 push 권한만 추가한다.
  - 게이트웨이: 새 revision으로 100% 전환(분할 없음), 실패 시 이전 revision으로 복구. 배포 시 메모리 세션이 사라져 사용자가 다시 로그인하는 것은 MVP에서 허용.
  - 대시보드: internal이라 GitHub 호스팅 runner에서 FQDN 스모크 불가. 기존 `ACA_DEPLOY_RUNNER`(환경 네트워크 접근 가능한 self-hosted runner)가 있으면 기존 release-id 검증 유지, 없으면 revision `healthState`/`runningState` 확인으로 대체하고 운영자가 게이트웨이 경유 브라우저 확인.

### 컷오버 순서

1. `keyvault.bicep` 배포, Entra 게이트웨이 앱 등록·API 권한 동의, client secret을 Key Vault에 등록.
2. 대시보드 새 이미지(MSAL 제거) 배포 + ingress internal 전환 → internal FQDN 확인.
3. 게이트웨이 배포(라우트에 internal FQDN) → `https://<gw-fqdn>/app/dashboard1/` 로그인·조회·로그아웃 확인.
4. 기존 SPA 앱 등록의 대시보드 운영 콜백 제거, 문서 갱신.

2와 3 사이에는 대시보드가 외부에서 접근 불가한 다운타임이 있다(컷오버 결정에 따라 허용). 줄이려면 3을 먼저 하되 라우트를 2 완료 후 갱신한다.

## MVP 단일 인스턴스 주의사항과 확장 시 수정사항

| 주의사항 | 확장 시 수정 |
|---|---|
| 재시작·배포·스케일 이벤트 시 모든 세션 소실 → 재로그인 | 공유 세션 저장소(Azure Managed Redis) + MSAL 분산 캐시 플러그인 |
| replica > 1이면 세션 불일치로 로그인 루프 | 위 저장소 도입 전까지 `maxReplicas` 1 고정, 트래픽 분할 금지 |
| 메모리 사용량이 활성 세션 수에 비례 | 세션 수 상한·만료 정리, 저장소 이관 |
| client secret 만료 시 로그인 불가 | 만료 모니터링 → 관리 ID Federated Credential로 전환 검토 |
| 앱별 권한 없음 | 라우트에 `roles` 필드 추가, 토큰의 `roles` 클레임으로 판정, Admin 페이지 |

## 빌더에게 남긴 결정 (내 판단)

- 게이트웨이는 기존 서버처럼 `node:http` 기반, 의존성은 `@azure/msal-node`만 추가(프레임워크 없음). 프록시는 `node:http`/`node:https`로 직접 스트리밍.
- 저장소 배치: `gateway/`를 독립 npm 패키지(자체 `package.json`, `Dockerfile`, 테스트)로 추가하고 대시보드는 당분간 루트에 둔다. 앱이 늘면 `apps/<name>/`로 이동한다.
- `api/me`의 클레임 디코드는 표시용이며 권한 판단에 사용하지 않는다.
- 세션 유휴 8시간·절대 24시간, 로그인 진행 상태 10분.
- 게이트웨이 루트 `/`의 앱 목록은 서버 렌더링 HTML 한 장.
- L2 토큰 취득: Azure CLI(`az account get-access-token --scope <API scope>`). 시크릿이 필요 없고, API 앱 등록에 Azure CLI 클라이언트(`04b07795-8ddb-461a-bbee-02f9e1bf7b46`)를 사전 승인한다. 토큰은 만료 5분 전까지 메모리 캐시.
- 게이트웨이 이미지 pull은 기존 `${PREFIX}-acr-pull-mi`를 공유하지 않고 게이트웨이 전용 관리 ID를 만든다(Key Vault 권한을 대시보드와 분리).
- 게이트웨이 CD 스모크: 공개 FQDN에서 `/healthz` 200, 미인증 `/app/dashboard1/` 302(로그인), 미인증 XHR 401, `release-id`는 `/healthz` 응답에 포함.
