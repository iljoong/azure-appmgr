# Gateway 사용자 위임 REST CLI Implementation Plan

> **보관용 · 핵심 범위 구현됨.** 아래 작업 순서와 체크리스트는 최초 계획이며 현재 작업 목록이 아니다. 현행 계약은 [설계 명세](../specs/2026-12-11-gateway-delegated-rest-cli-design.md), 사용 절차는 [gwctl 매뉴얼](../../../manual/gateway-management-cli.md)을 따른다. 후속 구현은 별도 관리 API·분리 scope 대신 기존 Web 앱·역할과 `Gateway.Management.ReadWrite`를 사용하고, 요청서·`diff/apply` 대신 `create/set`과 `--dry-run`을 제공한다. 아이콘·확인된 멤버 편집과 관리자가 허용한 관리 ID API 연결도 지원한다.

**Goal:** 개발자가 로컬 PC에서 자기 개발 앱을 조회하고, 등록 요청서의 변경을 검토한 뒤 생성·수정하고, 스타터 설정을 내려받는다.

**Architecture:** 기존 `/gw/api/dev/*`에서 UI와 CLI가 같은 리소스·핸들러를 사용한다. Bearer 인증만 기본 비활성으로 추가하고 공통 부분 수정 메서드는 `PATCH`로 정의한다. CLI는 사용자가 로그인하는 공개 클라이언트이며 서버의 앱 자격 증명이나 Vite 페어링 자격 증명을 사용하지 않는다.

**Tech Stack:** Node.js ≥22.18, ESM, `node:test`, MSAL Node `PublicClientApplication`, `jose`(서버의 JWT/JWKS 검증), Entra 단일 테넌트 v2 access token.

**Spec:** [Gateway 사용자 위임 REST CLI 설계 명세](../specs/2026-12-11-gateway-delegated-rest-cli-design.md). 근거는 [관리 자동화 리서치의 1단계](../../research/gateway-management-automation-mcp.md)다. 실제 사용 절차는 [gwctl 매뉴얼](../../../manual/gateway-management-cli.md), 구현 상태는 [문서 인덱스](../../README.md)를 따른다.

## Global Constraints

- 범위: CLI와 개발 앱 위임 API만. MCP(stdio·HTTP), app-only, FIC 전환, 무인 쓰기, 승격·삭제·카탈로그 편집·세션 취소·멤버 권한 변경은 제외한다.
- 읽기는 `DevApps.Read`, 쓰기는 `DevApps.Write`. scope 외에 사용자 역할과 대상 앱 권한을 서버에서 매번 검사한다. 관리자라도 이 경로에서 운영 앱을 변경할 수 없다.
- 최초 계획의 메모리 전용 캐시는 후속 [gwctl 로그인과 토큰 캐시](../../research/gwctl-token-cache.md)로 대체됐다. 평문 캐시, 모델에 토큰 반환, 환경 변수·로그·Git에 secret이나 로그인 콜백 기록은 금지한다.
- 구현 작업은 아래 순서로 진행한다. 각 작업은 실패 테스트 → 최소 구현 → 통과 확인 후 별도 커밋한다. 실제 테넌트 등록·배포는 별도 승인 사항이다.

## Review Focus

| 실패 조건 | 기대 동작 / 담당 |
|---|---|
| 유효한 서명이지만 Graph 대상, 다른 테넌트, ID token 또는 app-only token | 관리 작업에 사용 불가 (작업 1) |
| 과거 UPN이 재사용되거나 개발자가 다른 앱 ID를 입력 | 이름 일치로 권한 부여 금지, 비멤버 앱은 404 (작업 2) |
| 쿠키와 Bearer 혼용 또는 개발 앱 요청으로 권한 필드 변경 | 인증 폴백·권한 확대 없이 거부 (작업 2) |
| 잘못된 Gateway 주소, HTTP 리디렉션, 로그인 취소 | 다른 호스트로 토큰을 보내거나 파일을 변경하지 않음 (작업 3) |
| 승인 후 다른 사용자가 수정하거나 같은 ID를 먼저 생성 | 412/409에서 중단, 자동 재시도 없이 새 diff와 승인 필요 (작업 4) |

## 파일과 경계

| 위치 | 책임 |
|---|---|
| `gateway/src/config.mjs`, 새 `management-auth.mjs`, `gateway/index.mjs` | 활성화 조건, 신뢰할 테넌트·API·클라이언트, JWT 검증기 주입 |
| `gateway/src/server.mjs`, `gateway/src/developer.mjs`, 새 `management-policy.mjs`, `gateway/src/registry/` | 공유 경로에서 인증 수단 선택, 작업별 정책, 단일 개발 앱 핸들러와 조건부 저장. 기존 쿠키·페어링 동작 보존 |
| 루트 `gateway-cli/` 패키지 (`package.json`, lockfile, `cli.mjs`, `auth.mjs`, `client.mjs`, `change.mjs`, `gwctl.test.mjs`) | Gateway 이미지나 독립 스타터에 포함하지 않는 로컬 `gwctl` 도구 |
| `infra/gateway.bicep`, `.github/workflows/ci.yml`, `gateway/.env.example`, `manual/` | 선택적 배포 설정, CLI 검사, 사용자·운영자 절차 |

### 작업 1. 기본 비활성인 관리 API 인증기

**계약:** `verifyManagementToken(token) → Promise<{tenantId, oid, clientId, scopes, roles}>`. 서명·주체가 유효하지 않거나 사용자 위임 토큰이 아니면 401. 작업별 scope·역할 판정과 403은 작업 2가 담당한다. 토큰 자체는 결과에 넣지 않는다.

- [ ] `gateway/src/management-auth.test.mjs`, `config.test.mjs`에 로컬 서명 키와 고정 시각으로 정상 사용자, 잘못된 `iss/tid/aud/azp`, 만료·미발효·서명 오류, `scp` 없는 토큰 거부 및 읽기 전용 토큰의 scope 추출을 검증한다. 비활성이면 신규 설정 없이 기존 서버가 기동해야 한다.
- [ ] `gateway`에서 `node --test src/management-auth.test.mjs src/config.test.mjs` 실패를 확인한다. `MANAGEMENT_API_ENABLED` 기본값은 `false`; `true`이면 `ENTRA_TENANT_ID`는 테넌트 GUID여야 하고 `MANAGEMENT_API_CLIENT_ID`, `MANAGEMENT_CLI_CLIENT_ID`도 GUID여야 한다.
- [ ] `gateway/package.json`에 `jose`와 lockfile을 반영한다. 설정된 단일 테넌트의 메타데이터·원격 JWKS와 키 교체 캐시를 사용하고 토큰의 URL은 신뢰하지 않는다. RS256, v2 issuer·버전, API GUID audience, 시간, 사용자 `oid`, CLI `azp`, 공백 구분 scope를 검증한다. 사용자 표시명은 권한 판정에 사용하지 않는다.
- [ ] 동일 테스트 통과 후 인증기 단위로 커밋한다.

### 작업 2. 개발 앱 한정 REST 계약

**계약:** 기존 `/gw/api/dev`의 메서드·경로를 한 번만 해석해 작업 ID를 정하고, 아래 명시한 작업에만 Bearer를 허용한다. `handleGw`는 기존 페어링 헤더 거부를 유지한다. `Authorization`이 없으면 기존 쿠키 세션과 쓰기 동일 출처 검사를 유지한다. 있으면 세션 쿠키 혼용을 거부하고 Bearer 비활성·형식 오류·인증 실패는 401(폴백·리디렉션 없음), 유효한 위임 인증의 미허용 작업·권한 부족은 403이다. 플래그가 꺼져도 공통 경로나 쿠키 `PATCH`는 비활성화하지 않는다.

| 메서드·상대 경로 | 결과 |
|---|---|
| `GET /apps`, `GET /apps/{app}` | 본인이 멤버인 `dev` 앱만 조회. 단건은 ETag 반환 |
| `GET /apps/{app}/app.config.json` | 기존 개발자 다운로드와 같은 형식 |
| `POST /apps` | 201, 중복은 409. `dev`, `members` 접근, 활성 상태, 요청자 OID 멤버를 서버가 지정 |
| `PATCH /apps/{app}` | UI와 CLI가 같은 부분 수정 계약 사용. 200과 새 ETag. 구체적인 `If-Match` 필수(누락·`*` 428, 불일치 412) |

- [ ] `gateway/src/management-api.test.mjs`에 같은 경로의 쿠키·Bearer × 플래그 on/off 계약 테스트를 작성한다. 쿠키 `POST`의 기존 멤버 지정, `PUT/DELETE`, 교차 출처 `PATCH` 거부, 페어링 헤더 거부, 무효 Bearer+유효 쿠키 거부, Bearer의 관리자·세션·`PUT/DELETE` 거부를 포함한다. `node --test src/management-api.test.mjs` 실패를 확인한다.
- [ ] `management-policy.mjs`에서 `verifyManagementToken`이 반환한 주체에 대해 작업 ID → 필요 scope를 명시하고 미등록 작업은 거부한다. 검증된 개발자·관리자 역할 **및** 고정 테넌트의 OID 멤버십을 요구한다(신규 생성은 호출자를 첫 멤버로 설정). UPN뿐인 앱은 해당 호출자에게 숨긴다. 운영자가 실제 소유자를 확인해 기존 관리 화면에서 OID를 반영한다. 쿠키 정책에는 이 제한을 덮어쓰지 않는다.
- [ ] `developer.mjs`에서 목록·단건·설정 다운로드·생성 및 공통 `PATCH`를 처리한다. 인증 수단별 호출자/허용 필드를 명시적으로 넘기며 Bearer를 쿠키 세션으로 위장하지 않는다. 기존 `PUT`은 별도 작업이다. `PATCH`는 스펙의 네 필드만 허용하고 미지정·명시적 해제를 구분한다. 앱 ID는 경로에서만 받는다. Bearer `POST`에만 본문 `app`을 추가로 허용한다. 감사에는 검증된 호출자·클라이언트 ID, 앱·작업·결과만 남긴다.
- [ ] 저장소 회귀 테스트에 **표시 이름만 수정한 뒤** `apis`, `staticUpstream`, 멤버, 아이콘이 그대로인 경우와, 멤버 삭제·승격과 경합하면 쓰기가 실패하는 경우를 추가한다. 현재 [레지스트리](../../../gateway/src/registry/registry.mjs)는 검증·직렬화 후 [Table에 `Replace`](../../../gateway/src/registry/table-store.mjs)하므로 부분 본문을 `updateApp`에 그대로 넘기지 않는다. 인가한 현재 레코드와 `If-Match`가 같은지 확인한 뒤 허용 변경만 병합하고 같은 ETag로 조건부 저장한다. 새 서버 필드를 추가할 때도 양쪽 저장소의 왕복 보존 테스트에 포함한다.
- [ ] `gateway`에서 `npm test`로 새 계약과 기존 관리자·개발자·페어링 회귀를 확인한 뒤 커밋한다.

### 작업 3. 로컬 CLI 로그인과 읽기

**계약:** 신뢰하는 로컬 사용자 설정 파일에 HTTPS Gateway origin, 테넌트 GUID, API·CLI client ID를 고정한다. 요청서·프로젝트의 `gatewayUrl`로 이를 덮어쓰지 않는다. `gwctl apps list`, `gwctl apps show <app>`, `gwctl apps config <app>`은 성공 시 JSON만 stdout에 쓴다. 설정 다운로드는 stdout을 사용자가 선택한 파일로 저장한다.

- [ ] `gateway-cli/gwctl.test.mjs`에 인증 어댑터·HTTP 모의 응답을 주입해 요청 scope, 호스트 고정, redirect 거부, 로그인 취소, JSON 출력에 토큰이 없음을 검증한다. 패키지에서 `node --test`로 실패를 확인한다.
- [ ] 공개 클라이언트와 관리 API 앱을 분리한다. `auth.mjs`의 `getAccessToken(scopes)`는 시스템 브라우저와 MSAL의 Authorization Code + PKCE S256/루프백 흐름을 사용한다. 네이티브 앱에 등록한 loopback URI만 수신하고, 취소·시간 초과에도 리스너를 닫는다. CLI 앱에 secret이나 앱 전용 권한을 부여하지 않는다.
- [ ] `client.mjs`의 `requestManagement(method, path, options)`는 검증한 앱 ID로 `/gw/api/dev/apps` 하위의 허용 경로만 조립한다. 고정 origin 이외의 주소·리디렉션은 거부한다. `cli.mjs`에서 401·403·404를 구분하되 토큰·임의 응답 헤더는 출력하지 않는다. 로그인·안내는 stderr로 보낸다.
- [ ] `npm --prefix gateway-cli test` 통과 후 읽기 CLI를 커밋한다.

### 작업 4. 요청서 비교와 승인된 쓰기

**계약:** `gwctl apps diff <요청서.json>`은 읽기 전용. `gwctl apps apply <요청서.json>`은 같은 프로세스 안에서 다시 조회 → diff 표시 → 사람이 승인 → 조건부 쓰기를 수행한다. 무인 승인 옵션은 제공하지 않는다.

- [ ] `gateway-cli/gwctl.test.mjs`에 기존 생성기 형식의 fixture를 두고 신규·변경 없음·기존 필드 보존·승인 취소·비대화형 입력·409·412를 검증한다. 승인 없는 경우와 diff 명령의 쓰기 호출 수는 **0**, 충돌 시 쓰기 시도는 **1**이다.
- [ ] `change.mjs`는 요청서의 원격 주소·인증 설정을 사용하지 않는다. 서버 강제값과 요청서 값(`members`, `access` 등)의 차이는 **적용하지 않는 필드**로 사용자에게 표시한다. 허용 필드만 투영하고, 누락된 필드와 명시적 삭제를 구분한다. 대상 계정·테넌트·Gateway·앱과 실제 전송할 변경을 표시한다.
- [ ] AI는 `diff`까지 실행한다. `apply`는 읽기에 사용한 계정·테넌트에서만 쓰기 scope를 취득하고, 다른 계정 선택·동의 거절·승인 취소 시 쓰기 호출 수 0을 테스트한다. 사람이 확인한 변경 필드만 `PATCH`로 보내고 생성은 `POST`만 사용한다. 신뢰된 승인 채널이 없으면 쓰기를 제공하지 않는다. 승인 당시 ETag 충돌 시 재조회·재승인 전까지 중지한다.
- [ ] CLI 전체 테스트 후 커밋한다. 저장소 루트 CI에 CLI의 `npm ci`와 `npm test`를 추가하고 기존 Gateway 검사를 유지한다.

### 작업 5. 개발 환경에서 수락·철회

**산출물:** `manual/gateway-management-cli.md`, 매뉴얼 목차, 기본 비활성 Bicep 파라미터, CI 검증 결과. 배포는 계획 작성에 포함되지 않는다.

- [ ] 개발 테넌트에 관리 API(위임 scope `DevApps.Read`, `DevApps.Write`, v2 토큰), CLI(모바일·데스크톱 loopback), 사용자 역할과 동의를 별도로 준비하는 절차를 문서화한다. BFF의 기존 역할 할당은 새 API에 자동 승계되지 않는다. 신규 Bicep 설정을 생략하면 기존 배포와 같아야 한다.
- [ ] `gateway`에서 `npm test`와 `npm run lint`, CLI에서 `npm test`, `az bicep build --file infra/gateway.bicep --stdout`을 확인한다. 두 사용자의 모의 레코드로 비멤버 거부, UPN만 있는 앱 거부, 동시 변경 충돌 시 기존 값 보존을 검증한다.
- [ ] **승인 후 개발 ACA에서만:** 브라우저 로그인 → 내 앱 목록 → 요청서 diff → 승인 생성·수정 → 설정 다운로드까지 실증한다. 읽기 전용 동의로 쓰기 거부, 비멤버 접근 거부, 기존 `/gw/dev`와 Vite 페어링 정상 동작을 확인한다. 검증 증빙에는 토큰이나 개인정보를 남기지 않는다.
- [ ] 철회는 Bearer 기능 플래그만 끈다. 같은 URL의 쿠키 요청은 계속 성공하고 기존 유효 토큰으로도 CLI는 거부되는지 확인한다. 브라우저 관리 화면과 페어링은 그대로 유지한다. 배포 기록은 Git 제외 로컬 [환경별 `deployments.md`](../../../infra/environments/README.md)에만 남기고, 구현 상태와 실환경 검증 여부를 구분해 문서 인덱스를 갱신한다. 운영 활성화는 별도 결정이다.
