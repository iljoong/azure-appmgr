# 단일 Cloud Gateway 기반 BFF와 독립 Client 앱 개발·배포 설계

> **문서 상태:** [구현 현황](#구현-현황)만 현재 체크아웃 기준이다. 나머지는 당시의 요구사항과 설계 대안을 보존한 기록이며, 현재 운영 절차나 미완료 작업 목록이 아니다.

## 1. 문서 목적

이 문서는 하나의 Cloud Gateway(BFF)가 여러 독립 Client 앱의 인증과 백엔드 API 호출을
담당하고, 각 Client 앱이 다음 수명주기를 거치는 구조를 정리한다.

```text
셀프서비스 등록 → 로컬 개발 → ACA 배포(미리보기) → 운영 승인 → 운영
```

이 설계는 `gateway/`를 기반으로 검토했다. 기존 검토 문서
[`gateway-common-shell-local-client.md`](gateway-common-shell-local-client.md)의
iframe + postMessage bridge 방식은 이 유스케이스 기준으로 재평가해 4장에서 대안을 제시한다.

## 구현 현황

2026-12-09 체크아웃의 코드 기준이며, Azure 리소스 상태나 실제 배포 여부는 확인하지 않았다.
아래 본문(2~16장)에 나오는 Dashboard/Todos와 파일 경로는 당시 설계의 예시다.

| 영역 | 현재 구현 |
|---|---|
| 라우팅·인증 | `/app/{app}/api/{api}/*`에서 앱의 `apis`와 접근 권한을 검사하고 사용자 위임 Bearer 토큰을 주입한다. 정적 경로에는 토큰·쿠키를 전달하지 않는다. |
| 레지스트리·API 카탈로그 | Azure Table Storage(`apps`, `apis`) 또는 로컬 JSON 파일. 기본 TTL(30초)이 지나면 다음 조회가 마지막 캐시를 반환하면서 백그라운드 갱신을 시작한다. 게이트웨이의 관리 쓰기는 성공 시 로컬 캐시에 반영된다. |
| 관리·개발자 페이지 | `/gw/admin`은 `Gateway.Admin`, `/gw/dev`는 `Gateway.Developer` 또는 관리자용이다. 개발자 생성 앱은 `stage: dev`, `enabled: true`, `access: members`가 강제되며, 활성 개발 앱은 멤버·관리자만 접근한다. 관리자가 **앱(개발)** 탭에서 `live`로 승격할 수 있다. 기존 레코드의 수정·삭제 및 승격에는 `If-Match`가 필요하다. |
| 로컬 페어링 | `/dev/pair`, `/dev/token`과 스타터에 포함된 [Vite 플러그인](../../apps/starter-template/packages/gateway-dev/README.md). 1회용 code(60초)와 PKCE를 사용하며 개발 세션은 유휴 2시간·절대 12시간이다. 기본 callback 포트는 `5173-5179`다. |
| 클라이언트 앱 | [스타터 템플릿](../../apps/starter-template/README.md)만 포함한다. React/Vite와 nginx 정적 이미지, 페어링 및 독립 배포 스크립트를 제공한다. `/gw/dev`에서 앱의 `app.config.json`을 내려받을 수 있다. Dashboard/Todos 소스는 없으며 레지스트리 샘플의 항목은 예시다. |
| ACA·세션 | `infra/`에 Bicep과 릴리스 도구가 있다. 게이트웨이는 단일 replica이며 브라우저·개발 세션과 MSAL 캐시는 프로세스 메모리에 있으므로 재시작·revision 변경 시 재로그인·재페어링이 필요하다. |

연구의 네 단계 수명주기(`registered`/`preview`/`production`/`suspended`), 별도 승인 워크플로,
공통 셸·iframe 브리지, Redis 세션은 현재 구현에 포함되지 않는다. `/gw/dev`는 쿠키 세션을
사용하는 셀프서비스 화면이지 외부 클라이언트용 Bearer 등록 API가 아니다.
개발 앱도 게이트웨이와 같은 출처로 서빙되므로 `dev` 상태나 승격 절차가 코드 격리를 제공하지 않는다.
[게이트웨이 신뢰 경계](../../gateway/README.md#신뢰-경계)에 따라 신뢰할 수 있는 앱만 등록·열어야 한다.

**자동화 불일치:** 루트 [CI](../../.github/workflows/ci.yml)와 [배포 워크플로](../../.github/workflows/deploy.yml)는
이 체크아웃에 없는 `apps/dashboard`, `apps/todos` 또는 루트 `packages/gateway-dev`를 참조한다.
배포의 공통 검증 작업도 이 CI를 호출하므로, 이 워크플로를 스타터나 게이트웨이의 정상 배포 경로로 간주하지 않는다.

**이전 MVP 기록:** 당시 구현 현황에는 [레지스트리 설계](../superpowers/specs/2026-12-07-gateway-app-registry-design.md)와
[구현 계획](../superpowers/plans/2026-12-07-gateway-app-registry.md)을 바탕으로 Dashboard/Todos를 포함한
`copilot/gateway-registry` 브랜치를 Azure에 배포해 검증했다고 기록되어 있었다. 당시 `devUpstream`은 `null`이었고,
공용 네트워크를 제한한 환경을 위해 Key Vault/Table private endpoint와 `keyvault-secret.bicep`이 추가되었다.
페어링·로그아웃의 같은 출처 폼 제출 수정은 당시 `4c40157`로 기록되었다. 이 커밋은 현재 체크아웃의
Git 이력에는 없으며, 위 기록은 현재 배포 상태를 의미하지 않는다.

현재 계약과 사용 절차는 [게이트웨이 README](../../gateway/README.md),
[스타터 README](../../apps/starter-template/README.md) 및 매뉴얼을 따른다.

- [클라이언트 앱 개발과 페어링 가이드](../../manual/client-app-development-guide.md)
- [게이트웨이와 앱 Azure 배포 가이드](../../manual/app-deployment-guide.md)
- [레지스트리 API·앱 등록 가이드](../../manual/registry-app-api-registration-guide.md)

## 2. 유스케이스와 요구사항

### 2.1 유스케이스

- Client 앱은 Gateway 저장소와 **분리된 독립 프로젝트(저장소)**로 개발한다.
- **여러 개발자가 서로 독립적으로** 앱을 등록하고 로컬에서 개발한다.
- 개발이 끝나면 앱을 **Azure Container Apps(ACA)**에 배포하고, 승인 후 운영한다.
- Client 앱은 인증 token을 직접 다루지 않는다. Gateway가 token을 획득하고 백엔드 API에
  전달한다.

### 2.2 요구사항

| 항목 | 결정 |
|---|---|
| Gateway | Azure에 배포된 **동일 Gateway 인스턴스**가 운영 사용자와 로컬 개발자를 함께 지원 |
| Client 유형 | 정적 SPA (React/Vite 등, 자체 서버 없음) |
| Client 호스팅 | ACA, internal ingress |
| token 처리 | Gateway가 token을 획득하고 백엔드 API에 Bearer로 전달 |
| 백엔드 API | 여러 개, 모두 플랫폼(Gateway) 팀이 앱 등록을 관리 |
| 개발 환경 | 개발자 PC (Windows/Mac) |
| 개발자 Azure 권한 | 없음. 브라우저 로그인만 사용 |
| 공통 헤더 | 필요 (앱 이름, 사용자, 로그아웃) |
| 세션 | Gateway 배포, 앱 등록·배포 시에도 로그인 유지 |

### 2.3 전제 해석

정적 SPA에는 token을 받을 서버가 없다. 따라서 Gateway가 백엔드 API에 직접 token을
붙여 전달한다. 현재 Dashboard Node 서버(`apps/dashboard/server/index.mjs`)의 API relay와 Azure CLI
token 주입(`apps/dashboard/server/dev-token.mjs`)은 이 구조에서 필요 없다.

### 2.4 기존 단일 팀 가정 대비 달라지는 점

| 영역 | 단일 팀·소수 앱 가정 | 이 유스케이스 |
|---|---|---|
| 앱 등록 | 플랫폼 팀이 route를 수동 등록 | 개발자가 셀프서비스로 등록, 승인은 단계별 |
| route 저장 | 환경 변수(`GATEWAY_ROUTES`) | 앱 레지스트리(동적 저장소) |
| 앱 접근 | 모든 로그인 사용자 | 상태별로 앱 멤버 또는 지정 사용자·그룹 |
| 배포 | Gateway 저장소의 workflow | 각 Client 저장소가 공통 재사용 workflow 사용 |
| 신뢰 | 같은 팀 코드 | 독립 개발자 코드, 운영 전 검토 필요 |

## 3. 목표 구조

```text
                         ┌──────────────── 앱 레지스트리 ────────────────┐
                         │ app, owners, members, status, apis, upstream │
                         └───────────────────────▲──────────────────────┘
                                                 │ 조회·변경
운영/미리보기                                     │
브라우저 ─(HttpOnly 세션 쿠키)→ Cloud Gateway ────┘
                                ├─ /app/{app}/            → ACA Client 앱 (internal, token 없음)
                                └─ /app/{app}/api/{api}/  → 백엔드 API (Bearer, API별 scope)

로컬 개발
브라우저 → http://localhost:5173/app/{app}/  (Vite dev server, HMR, 공통 셸 주입)
              └─ api/* 프록시 ─(개발 세션 자격증명 헤더)→ 같은 Cloud Gateway → 백엔드 API
```

### 3.1 Client 계약

Client 앱은 인증 코드를 갖지 않고 다음 계약만 지킨다. 계약은 로컬, 미리보기, 운영에서
동일하다.

1. 앱은 `/app/{app}/` base path로 빌드한다.
2. API는 상대 경로 `api/{api}/...`로 호출한다.
3. 사용자 정보가 필요하면 Gateway의 `/auth/me` 또는 공통 셸 이벤트를 사용한다.
4. 401 처리는 공통 셸이 최상위 창을 Gateway 로그인으로 이동시켜 처리한다.

## 4. 로컬 개발 방식 비교

| 기준 | A. iframe + postMessage bridge (기존 검토안) | B. 개발 페어링 + Vite 프록시 (권장) |
|---|---|---|
| Client 코드 변경 | transport adapter 필요 | 없음. 상대 경로 `api/*` 그대로 |
| 서드파티 HTTP 라이브러리, 스트리밍, 파일 전송 | bridge 미지원 또는 별도 구현 | 일반 HTTP 프록시로 동작 |
| 브라우저 조건 | Chrome/Edge, Local Network Access 허용 | 제약 없음 |
| 배포 전 개발 | API가 배포된 Client upstream 경유 | 배포 없이 등록 직후 개발 가능 |
| base path | 로컬 `/`, 운영 `/app/{name}/` | 로컬과 운영 모두 `/app/{app}/` |
| 개발자 Azure 설정 | 없음 | 없음 |
| Entra redirect URI 추가 | 없음 | 없음 |

**권장: B.** 독립 프로젝트의 개발자가 배포 전에 Client 코드 변경 없이 개발할 수 있다.

## 5. 앱 수명주기

### 5.1 상태

| 상태 | 진입 조건 | 접근 가능 사용자 | 가능한 작업 |
|---|---|---|---|
| `registered` | 개발자가 셀프서비스 등록 | 앱 멤버 | 로컬 개발(개발 페어링) |
| `preview` | 첫 ACA 배포 성공 | 앱 멤버 | `https://<gateway>/app/{app}/` 미리보기, 로컬 개발 |
| `production` | 플랫폼 팀 운영 승인 | 지정 사용자·그룹 | 운영 사용, 로컬 개발은 앱 멤버만 |
| `suspended` | 보안 문제, 만료, 소유자 요청 | 없음 | 재활성화 또는 삭제 |

미승인 앱 코드는 운영 사용자에게 노출되지 않는다. 같은 origin을 공유하는 구조이므로
이 상태 구분이 앱 간 위험을 줄이는 주요 수단이다(12장).

### 5.2 앱 레지스트리 항목

현재 route `{ name, upstream, scopes }`(`gateway/src/config.mjs`)를 다음 레코드로 대체한다.

```json
{
  "app": "sales",
  "displayName": "영업 대시보드",
  "status": "registered",
  "owners": ["<entra-object-id>"],
  "members": ["<entra-object-id>"],
  "audience": { "groups": ["<entra-group-id>"] },
  "apis": ["pgapi"],
  "staticUpstream": null,
  "repository": "contoso/sales-dashboard",
  "createdAt": "2026-12-06T00:00:00Z"
}
```

| 필드 | 설명 |
|---|---|
| `app` | 전역 고유 이름. `^[a-z0-9][a-z0-9-]{1,30}$`, 예약어(`auth`, `dev`, `gw` 등) 금지 |
| `owners`, `members` | 등록자 자동 소유자. 소유자가 멤버를 추가 |
| `audience` | `production`에서 접근 가능한 그룹. 플랫폼 승인 대상 |
| `apis` | API 카탈로그의 이름 목록. scope와 upstream은 카탈로그에서 결정 |
| `staticUpstream` | 첫 배포 시 배포 workflow가 설정. 개발자가 임의 URL을 지정하지 않음 |
| `repository` | 배포 OIDC 연결 대상 저장소 |

### 5.3 API 카탈로그

API는 플랫폼 팀이 카탈로그로 관리하고, 앱은 이름으로만 선택한다.

```json
{
  "name": "pgapi",
  "upstream": "https://<pgapi-host>",
  "devUpstream": "https://<pgapi-dev-host>",
  "scopes": ["api://<pgapi-app-id>/PG.ReadWrite"],
  "selfService": true
}
```

- `selfService: true`인 API는 등록 시 바로 선택할 수 있다.
- 민감한 API(`selfService: false`)는 플랫폼 승인 후 앱에 추가한다.
- 카탈로그 API는 Gateway 앱 등록에 delegated permission과 관리자 동의가 이미 완료되어
  있어야 한다. 따라서 **새 Client 앱을 등록해도 Entra 작업은 발생하지 않는다.**
- 새 API를 카탈로그에 추가할 때만 플랫폼 팀이 Entra 권한 추가와 관리자 동의를 수행한다.
- `devUpstream`이 있으면 로컬 개발과 `preview` 요청은 개발용 API로 보낸다. 없으면 운영 API를
  사용하며, 개발자는 본인 권한 범위의 운영 데이터에 접근한다.

## 6. 개발자 단계별 흐름

### 6.1 사전 준비 (플랫폼 팀, 1회)

1. Gateway 앱 등록에 카탈로그 API의 delegated permission 추가와 관리자 동의
2. Gateway 앱 등록에 `Gateway.Developer` 앱 역할 정의
3. 개발자 그룹에 `Gateway.Developer` 역할 할당 (개발자 개별 작업 없음)
4. Vite plugin과 CLI를 사내 npm 레지스트리(예: GitHub Packages)에 배포
5. Client 프로젝트 템플릿과 재사용 배포 workflow 제공

이후 Client 앱을 추가할 때 플랫폼 팀의 사전 작업은 없다.

### 6.2 앱 등록 (개발자, 앱당 1회)

```bash
npm create gateway-app@latest sales     # 템플릿: Vite, plugin, Dockerfile, workflow 포함
cd sales
npx gw register --name sales --display-name "영업 대시보드" --apis pgapi
```

- CLI가 브라우저로 Gateway 등록 페이지를 연다. 이미 Gateway 세션이 있으면 로그인 없이 진행된다.
- Gateway는 `Gateway.Developer` 역할, 이름 중복·예약어, 개발자별 등록 개수 제한,
  선택한 API의 `selfService` 여부를 확인한다.
- 등록 결과는 `registered` 상태이며, 등록자가 소유자가 된다.
- 동료 개발자는 `npx gw members add <user>`로 추가한다.

Gateway 웹 화면(`/gw/apps`)에서도 같은 등록과 멤버 관리를 할 수 있다.

### 6.3 로컬 개발 (각 개발자)

1. `npm run dev` 실행
2. plugin이 페어링되지 않은 상태이면 브라우저로 `https://<gateway>/dev/pair`를 연다.
3. Gateway가 사용자가 앱 멤버인지 확인하고 localhost callback으로 1회용 code를 돌려준다.
4. plugin이 code와 PKCE verifier로 **개발 세션 자격증명**을 받는다.
5. `http://localhost:5173/app/sales/`에서 개발한다.
   - 공통 셸이 주입된다.
   - `api/pgapi/*` 요청은 Vite → Cloud Gateway → 백엔드 API로 전달된다.
   - 코드 수정은 HMR로 즉시 반영된다.

개발자마다 자기 계정으로 페어링하므로, 여러 개발자가 같은 앱을 동시에 개발해도 서로
영향을 주지 않는다. 개발 세션도 각 사용자 권한으로 API를 호출한다.

### 6.4 ACA 배포 (CI)

1. 앱 저장소에 템플릿의 workflow가 포함되어 있다. 이 workflow는 플랫폼 저장소의 재사용
   workflow를 호출한다.
2. 첫 배포 전에 소유자가 `npx gw deploy-setup`으로 배포 연결을 요청한다. 플랫폼 자동화가 다음을
   준비한다.
   - 앱 전용 user-assigned managed identity
   - 해당 저장소·환경에 대한 GitHub OIDC federated credential
   - ACR의 `apps/{app}` 저장소 push 권한, 해당 Container App 범위의 배포 권한
3. `main` 브랜치에 push하면 workflow가 다음을 수행한다.
   - `npm ci`, test, `vite build --base /app/{app}/`
   - nginx 기반 이미지 빌드와 `apps/{app}` push
   - 공유 ACA environment에 `app-{app}` Container App을 internal ingress로 배포
   - 레지스트리의 `staticUpstream`을 internal FQDN으로 설정하고 상태를 `preview`로 변경
4. 소유자와 멤버는 `https://<gateway>/app/sales/`에서 미리보기를 확인한다.

개발자는 Azure 포털, Azure 권한, secret 없이 저장소 push만으로 배포한다.

### 6.5 운영 승인

1. 소유자가 `npx gw promote --audience <group>`으로 운영 승인을 요청한다.
2. 플랫폼 팀이 다음을 검토한다.
   - 사용 API와 접근 대상 그룹
   - 보안 점검 결과(의존성 취약점, CSP 준수, 외부 스크립트 사용 여부)
   - 공통 셸 레이아웃 계약 준수
3. 승인되면 상태가 `production`으로 바뀌고 지정 그룹이 접근할 수 있다.
4. 이후 배포는 `preview` 리비전으로 먼저 배포한 뒤 승격하는 방식으로 운영한다.
   현재 저장소의 revision 기반 배포(`infra/release.mjs`)를 재사용할 수 있다.

## 7. 개발 페어링 상세

```mermaid
sequenceDiagram
    actor Dev as 개발자 브라우저
    participant Vite as Vite plugin (localhost)
    participant GW as Cloud Gateway
    participant Reg as 앱 레지스트리
    participant API as 백엔드 API

    Vite->>Vite: verifier/challenge 생성
    Vite->>Dev: https://gw/dev/pair?app=sales&port=5173&challenge=... 열기
    Dev->>GW: GET /dev/pair (세션 없으면 Entra 로그인)
    GW->>Reg: 앱 상태와 멤버 확인
    GW->>GW: Gateway.Developer 역할, port allowlist 확인
    GW-->>Dev: 302 http://localhost:5173/__gw/callback?code=...
    Dev->>Vite: GET /__gw/callback?code=...
    Vite->>GW: POST /dev/token (code + verifier, 서버 간 호출)
    GW-->>Vite: 개발 세션 자격증명 (사용자·앱 한정, 짧은 TTL)
    Dev->>Vite: POST /app/sales/api/pgapi/rows
    Vite->>GW: 같은 요청 + X-Gateway-Dev-Session 헤더
    GW->>GW: 자격증명 검증, acquireTokenSilent(pgapi scopes)
    GW->>API: Authorization: Bearer <token>
    API-->>Vite: 응답 (Gateway 경유)
```

### 자격증명 규칙

- Gateway 서버 세션을 가리키는 불투명한 랜덤 값이며 access token이 아니다.
- 발급된 사용자와 앱의 `api/*` 경로에만 사용할 수 있다.
- 짧은 TTL과 취소 기능(`/gw/apps/{app}/dev-sessions`)을 제공한다.
- 앱 멤버에서 제외되거나 앱이 `suspended`가 되면 즉시 무효화한다.
- Vite plugin 프로세스 메모리에만 보관하고 브라우저 JavaScript에 노출하지 않는다.
- 쿠키가 아닌 헤더로 전달하므로 Origin 검사 대신 자격증명 범위 검사를 적용한다.
- code는 1회용이며 짧은 만료와 PKCE verifier 일치를 요구한다. Entra redirect URI 추가는
  필요 없다.

### Vite plugin 책임

- `base`를 `/app/{app}/`로 설정
- `api/*`, `/auth/me`, `/gw/*`를 Cloud Gateway로 프록시하고 개발 자격증명 헤더 추가
- 페어링 시작, callback 처리, 만료 시 재페어링
- `index.html`에 공통 셸 스크립트(`/gw/shell.js`) 주입

Client의 설정은 `vite.config.ts`의 다음 한 줄이다. 앱 이름은 `gw register`가 프로젝트
설정 파일(`gateway.json`)에 기록하므로 생략할 수 있다.

```ts
gatewayDev({ gateway: 'https://<gateway>' })
```

## 8. Gateway 변경 사항

### 8.1 라우팅과 token 주입

| 경로 | upstream | token |
|---|---|---|
| `/app/{app}/api/{api}/...` | 카탈로그의 API upstream (`devUpstream` 조건부) | API scope token 주입 |
| `/app/{app}/...` 그 외 | 레지스트리의 `staticUpstream` | 주입하지 않음 |

- 현재 `gateway/src/proxy.mjs`는 route의 모든 요청에 Bearer를 주입한다. 목표 구조에서는
  API 경로에만 주입한다.
- 요청마다 앱 상태와 사용자 접근 권한(멤버 또는 `audience` 그룹)을 확인한다.
- `staticUpstream`은 같은 ACA environment의 internal FQDN만 허용한다.

### 8.2 API 동의와 token 획득

- 현재는 로그인 scope에 첫 route의 scope만 포함한다(`gateway/src/config.mjs`의 `loginScopes`).
- 목표 구조에서는 `openid profile offline_access`로 로그인하고, API 호출 시 API별
  `acquireTokenSilent()`로 token을 얻는다.
- 동의가 없어 `interaction_required`가 발생해도 세션을 파기하지 않는다. 현재 구현은
  세션을 파기하고 같은 scope로 재로그인시키므로 반복 로그인이 생길 수 있다.
  `CONSENT_REQUIRED` 오류를 반환하고 플랫폼 팀에 알린다.

### 8.3 앱 레지스트리와 관리 API

- 저장소: Azure Cosmos DB 또는 Table Storage. Gateway는 짧은 TTL로 캐시하고 변경 시 갱신한다.
- 관리 API: `/gw/api/apps` (등록, 멤버, 배포 연결 요청, 승인 요청, 상태 변경)
- 역할: `Gateway.Developer`(등록·자기 앱 관리), `Gateway.Admin`(승인·정지·카탈로그 관리)
- 모든 변경에 감사 로그를 남긴다.
- 앱 추가와 상태 변경에 Gateway 재배포가 필요 없다.

### 8.4 세션 유지와 수평 확장

| 현재 | 목표 |
|---|---|
| 메모리 세션 (`gateway/src/sessions.mjs`) | 외부 세션 저장소 (예: Azure Managed Redis) |
| MSAL token cache를 세션 객체에 보관 | 직렬화 후 암호화해 외부 저장소에 보관 |
| 단일 replica (`infra/gateway.bicep`) | 다중 replica |
| route를 리비전 환경 변수로 고정 | 앱 레지스트리에서 동적 조회 |
| 세션에 역할·그룹 정보 없음 | 로그인 시 `roles`, 그룹 claim 저장 |

### 8.5 공통 셸

- Gateway가 `/gw/shell.js`로 Shadow DOM 웹 컴포넌트를 제공한다.
  - 앱 이름, 사용자 이름, 로그아웃, 세션 만료 시 최상위 로그인 이동
  - `preview` 상태 표시 배지
- 미리보기·운영: Gateway가 `text/html` 응답에 스크립트를 주입한다.
  `Content-Length`, `Content-Encoding`, ETag, `Cache-Control`, CSP를 함께 처리한다.
- 로컬: Vite plugin이 같은 스크립트를 주입한다.
- 레이아웃 계약: CSS 변수 `--gw-header-height`를 제공한다.

### 8.6 보안 헤더

- Gateway가 앱 응답에 기본 CSP를 적용한다. 인라인 스크립트와 외부 스크립트 origin을
  제한해 같은 origin을 공유하는 앱 간 위험을 줄인다.
- 앱이 외부 origin을 필요로 하면 레지스트리에 선언하고 운영 승인 시 검토한다.

## 9. ACA 호스팅

| 항목 | 설계 |
|---|---|
| 앱 단위 | 앱당 Container App 1개 (`app-{app}`) |
| 이미지 | 템플릿의 nginx 이미지에 `dist` 포함 |
| ingress | internal. Gateway만 접근 |
| environment | Gateway와 같은 ACA environment 공유 |
| 규모 | 최소 replica 0 또는 1. 정적 앱이므로 작은 리소스 |
| 레지스트리 | 공유 ACR, 앱별 저장소 `apps/{app}` |
| 배포 권한 | 앱별 managed identity + GitHub OIDC, 해당 앱 리소스 범위로 제한 |

같은 environment의 internal ingress는 environment 내부의 다른 앱에서도 접근할 수 있다.
정적 파일만 제공하고 token을 받지 않으므로 허용 가능한 위험으로 본다.

## 10. 역할과 책임

| 주체 | 책임 |
|---|---|
| 플랫폼(Gateway) 팀 | Gateway 운영, API 카탈로그와 Entra 동의, 개발자 역할 할당, 배포 자동화, 운영 승인 |
| API 팀 | API 앱 등록과 scope, token 검증, **사용자별 인가**(역할·그룹·데이터 필터), 개발용 API 제공 |
| Client 앱 소유자 | 앱 등록, 멤버 관리, 배포 연결 요청, 운영 승인 요청 |
| Client 개발자 | 정적 SPA 개발, Client 계약 준수 |

Client 개발자는 Azure 포털, Entra 앱 등록, secret, `az login`이 필요 없다.
Gateway를 여러 앱이 공유하므로 사용자별 인가는 API가 최종 책임을 진다.

## 11. 현재 구현 대비 변경 목록

| 영역 | 변경 |
|---|---|
| `gateway/src/config.mjs` | 환경 변수 route 제거, 레지스트리·카탈로그 연결 설정, 로그인 scope 분리 |
| `gateway/src/proxy.mjs` | API 경로에만 token 주입, 정적 upstream 분리, HTML 셸 주입, CSP |
| `gateway/src/server.mjs` | 앱 접근 검사, `/dev/*`, `/gw/api/apps`, `/gw/shell.js`, 관리 화면 |
| `gateway/src/sessions.mjs` | 외부 저장소 기반 세션과 token cache, 개발 세션 |
| `gateway/src/auth.mjs` | API별 token, 동의 필요 시 처리, 역할·그룹 claim 저장 |
| `infra/gateway.bicep` | 다중 replica, Redis, 레지스트리 저장소, 관리 identity |
| 신규 패키지 | Vite plugin, `gw` CLI, `create-gateway-app` 템플릿 |
| 신규 재사용 workflow | Client 빌드·이미지 push·ACA 배포·레지스트리 갱신 |
| 신규 배포 자동화 | 앱별 managed identity, federated credential, ACR 권한 생성 |
| `apps/dashboard/server/index.mjs`, `apps/dashboard/server/dev-token.mjs` | Dashboard를 정적 SPA로 전환하면 제거 |
| `apps/dashboard/src/session.ts`, `apps/dashboard/src/App.tsx` 인증 UI | 공통 셸로 이동 후 제거 |

## 12. 단계별 구현

1. **라우팅 분리:** 정적 upstream과 API 경로 분리, API 경로에만 token 주입,
   Dashboard를 정적 SPA로 전환
2. **세션 외부화:** Redis 세션, 암호화된 token cache, 다중 replica, 역할·그룹 claim
3. **레지스트리와 카탈로그:** 동적 앱 조회, 상태별 접근 제어, 관리 API
4. **공통 셸과 CSP:** `/gw/shell.js`, HTML 주입, 기본 CSP
5. **로컬 개발:** 개발 페어링, Vite plugin, `gw` CLI 등록 명령, 템플릿
6. **배포 자동화:** 재사용 workflow, 앱별 배포 identity, `preview` 전환
7. **운영화:** 승인 workflow, 감사 로그, 요청량 제한, 미사용 앱 정리

## 13. 테스트 항목

- 정적 파일 요청에는 `Authorization` 헤더가 전달되지 않음
- API 경로 요청은 카탈로그에 선언된 API scope token만 전달
- 앱이 선언하지 않은 API, 다른 앱 prefix 경로 거부
- `registered`, `preview` 앱은 멤버만, `production` 앱은 `audience`만 접근
- `suspended` 앱 접근과 개발 세션 즉시 거부
- 등록 시 이름 중복, 예약어, 등록 개수 제한, 비셀프서비스 API 거부
- 페어링: 역할 없는 사용자, 비멤버, 비허용 포트, 재사용 code, 틀린 verifier 거부
- 개발 자격증명으로 다른 앱 API, 관리 API 접근 거부
- 멤버 제외 후 개발 자격증명 즉시 무효화
- 배포 identity가 다른 앱 리소스나 ACR 저장소에 접근하지 못함
- `staticUpstream`에 environment 외부 URL 설정 거부
- 동의가 없는 API 호출 시 반복 로그인이 발생하지 않음
- Gateway 재배포·scale-out 후 세션 유지
- 공통 셸이 Client CSS와 간섭하지 않고 사용자 이름이 escape됨
- 로컬, 미리보기, 운영에서 같은 Client 빌드 경로로 동작
- 오류와 로그에 token, 세션 ID, 개발 자격증명, secret이 남지 않음

## 14. 한계와 권장 규모

**권장 범위:** 단일 Entra 테넌트, 수십 개 이하 앱, 플랫폼 팀이 관리하는 API 카탈로그

| 한계 | 영향과 완화 |
|---|---|
| 모든 앱이 같은 origin 공유 | 한 앱의 XSS가 같은 사용자 권한으로 다른 앱 API를 호출 가능. 상태별 접근 제한, CSP, 운영 승인 검토로 완화 |
| 단일 Gateway 앱 등록 | 모든 API 권한과 동의가 한 곳에 집중. 카탈로그 승인 절차로 관리 |
| 정적·API 트래픽이 모두 Gateway 경유 | 단일 장애점이자 병목. 다중 replica, 정적 파일 CDN 캐시 검토 |
| 운영 Gateway에 개발 기능 공존 | 개발 트래픽이 운영 Gateway와 API에 도달. `devUpstream`, 요청량 제한으로 완화 |
| 셀프서비스 등록 | 이름 선점, 방치 앱 증가. 개수 제한과 미사용 앱 만료 정책 필요 |
| 정적 SPA 전용 | SSR, 자체 백엔드 앱은 별도 API로 카탈로그에 등록해야 함 |

## 15. 대규모 확장을 위한 향후 리서치 방향

여러 조직과 수십 개 이상의 앱을 관리해야 할 때 검토할 방향이다.

- **앱 격리:** 앱별 서브도메인(`{app}.portal.example.com`)과 host-only 쿠키.
  중앙 인증 도메인에서 로그인하고 one-time code로 앱 도메인 세션을 발급하는 SSO.
  같은 origin 공유 위험을 구조적으로 제거한다.
- **control plane 고도화:** 앱 레지스트리를 Backstage 같은 개발자 포털이나 GitOps
  카탈로그로 확장. 승인 workflow, 소유권 이전, 비용 할당 포함.
- **구성 요소 분리:** BFF 엔진(YARP, Duende BFF, Envoy)과 API 정책 계층(Azure API
  Management의 JWT 검증, rate limit, 감사) 분리. 앞단에 Front Door와 WAF.
- **ID 모델:** 조직별 앱 등록 또는 멀티테넌트 앱, Entra External ID·B2B 게스트,
  API 체인을 위한 OBO, 민감 앱에 Conditional Access authentication context.
- **프런트엔드 통합:** 마이크로 프런트엔드 셸(Module Federation)과 iframe 격리 비교.
- **운영:** 앱별 사용량 제한, 관측성(앱·API·사용자 단위 추적), environment 분리.

## 16. 결정이 필요한 항목

1. `devUpstream` 제공 여부. 없으면 로컬 개발과 미리보기가 운영 데이터에 접근하는 정책 승인 필요
2. 셀프서비스 등록 범위: 개발자별 앱 개수, 셀프서비스 API 목록, 미사용 앱 만료 기간
3. 운영 승인 기준과 승인자
4. 앱 레지스트리 저장소 (Cosmos DB, Table Storage)와 세션 저장소, token cache 암호화 키 관리
5. 배포 자동화 방식: 플랫폼 자동화가 앱별 identity를 생성할지, 공통 배포 파이프라인이
   대신 배포할지
6. 개발 자격증명 TTL과 callback 포트 allowlist
7. Vite plugin, CLI, 템플릿의 배포 위치 (사내 npm 레지스트리)
8. 기존 iframe bridge 검토안의 보류 또는 폐기 여부
