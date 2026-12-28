# ACA 앱 매니저: BFF/Gateway

이 Node.js 서버는 Azure Container Apps(ACA)에 호스팅하는 정적 웹 앱을 한 곳에서 등록하고 운영하는 **ACA 앱 매니저**의 BFF/Gateway입니다. 웹에서 앱은 `/gw/dev`에서 추가하고, 관리자는 `/gw/admin`에서 API를 등록하거나 개발 앱을 운영으로 승격합니다. 앱과 API는 서버를 다시 배포하지 않고 레지스트리에서 변경할 수 있습니다.

게이트웨이는 Entra ID 로그인과 토큰을 서버에서 처리하고, 브라우저에는 HttpOnly 세션 쿠키만 전달합니다. 레지스트리(앱·API 카탈로그)를 기준으로 `/app/{app}/*`의 정적 파일 요청은 앱의 `staticUpstream`으로 전달합니다. `/app/{app}/api/{api}/*` 요청은 API 카탈로그의 upstream으로 보내며, 이때 사용자의 액세스 토큰을 `Authorization: Bearer`로 붙입니다.

```text
브라우저 ──쿠키──▶ 게이트웨이(external) ──(토큰 없음)──▶ 정적 앱(internal)
                                       └──Bearer──▶ API(pgapi, todo ...)
```

## 로컬 실행

1. 게이트웨이 앱 등록(Web 플랫폼)의 리디렉션 URI에 `http://localhost:8080/auth/callback`과 로그아웃 후 돌아올 `http://localhost:8080/`을 추가합니다.
2. `.env.example`을 `.env`로 복사하고 개발용 Web 앱의 테넌트, 클라이언트 ID, client secret을 채웁니다. 기존 `.env`도 `ENTRA_CLIENT_AUTH_MODE=secret`을 명시합니다. `.env`는 Git에 포함되지 않습니다. 로컬은 `REGISTRY_STORE=file`을 씁니다.
3. 샘플 레지스트리를 파일 저장소에 넣고 게이트웨이를 실행합니다(`registry.sample.json`의 API 호스트와 scope는 자리표시자이므로 실제 값으로 바꿉니다).

```powershell
cd gateway
npm ci
$env:REGISTRY_STORE = 'file'; $env:REGISTRY_FILE = './registry.json'
node --env-file-if-exists=.env scripts/seed-registry.mjs registry.sample.json
npm run dev                           # 게이트웨이 http://localhost:8080
```

브라우저에서 `http://localhost:8080/app/todos/`를 엽니다. 샘플 앱의 `staticUpstream`은 `null`이므로 정적 요청은 `503 APP_NOT_DEPLOYED`입니다. 로컬 개발 서버를 쓰려면 개발 페어링(아래)을 사용합니다.

테스트: `npm test`, lint: `npm run lint` (게이트웨이 폴더)

## 엔드포인트

| 경로 | 동작 |
|---|---|
| `GET /` | 로그인 시 접근 가능한 활성 앱 목록(관리자는 관리 링크), 미로그인 시 로그인 링크 |
| `GET /auth/login?returnTo=` | Auth Code + PKCE 로그인 시작. 10분짜리 HttpOnly 쿠키 `gw-login`(HTTPS: `__Host-gw-login`)으로 state를 브라우저에 묶습니다(로그인 CSRF 방지) |
| `GET /auth/callback` | 코드 교환, 세션 ID 새로 발급, `returnTo`로 이동 |
| `POST /auth/logout` | 같은 출처만 허용. 세션과 해당 개발 세션을 폐기하고 Entra 로그아웃으로 이동(303). 로그아웃 폼이 있는 페이지의 CSP `form-action`은 이 리디렉션을 위해 Entra authority 출처를 허용 |
| `GET /auth/me` | `{ name, username, roles }` 또는 401. 개발 세션 헤더로도 호출 가능 |
| `GET /healthz` | `{ status: 'ok', release, registry: 'ok' \| 'unavailable' }`. 항상 200이며 저장소 장애는 `registry`로만 표시 |
| `/app/{app}/api/{api}/*` | 쿠키 세션 또는 개발 세션. 앱의 `apis`에 있는 API만 토큰을 붙여 프록시 |
| `/app/{app}/*` | 쿠키 세션. `staticUpstream`으로 프록시(`Authorization`·쿠키 제거) |
| `/app/{app}-stage/*` | 관리 앱의 STAGE 미리보기. Web 개발 관리 권한(관리자 또는 개발자 역할과 앱 멤버십, 기존 UPN 허용)을 확인하며 PROD와 같은 출처입니다. 배포에는 별도로 앱 멤버 OID가 필요합니다. |
| `/gw/admin`, `/gw/api/*` | `Gateway.Admin` 역할 필요. 앱·API 관리, 개발 앱 승격, 관리 앱의 [승인·롤백과 작업 조회](../manual/registry-app-api-registration-guide.md#12-관리-api-참조) |
| `/gw/api/member-directory` | 관리자 쿠키로 멤버 디렉터리 조회·등록·수정·삭제. 변경은 구체적인 `If-Match` 필요. `/options`는 관리자·개발자 쿠키에 UPN 선택 목록만 제공 |
| `/gw/dev`, `/gw/api/dev/*` | `Gateway.Developer`(또는 `Gateway.Admin`) 역할 필요. 개발 앱 관리(`/gw/api/dev/apps`, `/gw/api/dev/apps/{app}`), 개발 세션 조회·전체 취소(`/gw/api/dev/apps/{app}/dev-sessions`)와 API 이름 목록(`GET /gw/api/dev/apis`) |
| `/dev/pair`, `/dev/token` | 개발 페어링 |

선택적 위임 관리 API를 활성화하면 CLI가 같은 `/gw/api/dev/apps`의 목록·단건·설정 다운로드·생성·`PATCH`를 Bearer로 호출할 수 있습니다. `Gateway.Management.ReadWrite`와 기존 Web 앱 역할이 필요하며, 개발자는 OID 멤버인 개발 앱만, 관리자는 모든 개발 앱을 관리합니다. 삭제·승격·카탈로그·개발 세션 관리에는 Bearer를 허용하지 않습니다. 쿠키와 Bearer 혼용은 거부하며, Bearer 인증 실패는 로그인 리디렉션이나 쿠키 폴백 없이 401입니다. [설정·사용 절차](../manual/gateway-management-cli.md)

쿠키 인증의 미인증 탐색 요청은 로그인으로 302, API 요청은 401 `{ code: 'AUTH_REQUIRED', loginUrl }`을 받습니다. 브라우저의 `Cookie`와 `Authorization`은 업스트림에 전달되지 않고, 업스트림 `Set-Cookie`는 제거됩니다. 쿠키 인증의 상태 변경 요청은 `Origin`이 게이트웨이 출처와 같아야 합니다(`Origin`이 없거나 `null`이면 `Sec-Fetch-Site: same-origin`이어야 함). 프록시 요청 본문은 1MB까지입니다.

### 선택적 개발 앱 배포 API

신규 요청의 `commit`이 있으면 Gateway가 `git-<앞 7자리>-`를 생성하고 ACR Run ID를 붙인 태그와 동일한 ACA 접미사를 사용합니다. 기존 요청과 `commit` 없는 요청은 이전 이름을 유지합니다. [Git 리비전 명세](../docs/superpowers/specs/2026-12-23-git-revision-design.md)

`POST /apps/{app}/deployments`는 현재 개발 앱의 OID 멤버에게만 ACA 검증 미완료(`503 ACA_PRECONDITIONS_UNVERIFIED`)와 정책상 미허용(`409 APP_NOT_AUTHORIZED`)을 구분합니다. 비멤버·없는 앱·배포 서비스 비활성은 404입니다. 기본은 [수동 준비](../manual/gateway-worker-guide.md#운영-최초-고정-aca-준비)입니다. 설정 다운로드의 `ETag`를 `If-Match`로 보내면 현재 앱 버전과 다를 때 접수 전에 412를 반환합니다. 헤더 없는 기존 요청은 유지합니다.

`/gw/admin`과 `/gw/dev`에서 관리 앱의 **리비전**을 펼치면 `GET /gw/api/dev/apps/{app}/revisions`로 저장된 목록을 읽습니다. **새로고침**을 눌러야 `POST /gw/api/dev/apps/{app}/revisions/refresh`(202)로 갱신을 요청합니다. 두 경로는 개발 관리 권한이 있는 Web 세션 전용입니다. Worker가 비활성·실패 항목까지 수집하며, 일부 페이지 실패 시 마지막 완전본과 `stale`을 반환합니다. 기존 `mismatch`는 재확인 전까지 유지합니다. [관리자 삭제와 복구](../manual/gateway-worker-guide.md#관리-앱-삭제와-복구)는 일반 레코드 삭제와 다릅니다.

[온라인 리비전 비활성화](../manual/gateway-worker-guide.md#온라인-리비전-비활성화)는 전용 그룹 수동 정책 또는 앱별 정리 목록으로 허용합니다. Web 관리자는 `POST /gw/api/apps/{app}/deactivate`에 등록 `If-Match`와 `{ "revisions": ["orders--v1"] }`을 보내 최대 50개를 접수합니다(202). 개발자는 보호 사유와 정리 가능 시각만 조회합니다.

관리 앱은 앱 ID와 같은 이름의 내부 ACA 하나를 사용합니다. 개발자 페이지의 미리보기는 `/app/<app-id>-stage/`입니다. `gwctl apps deploy`는 STAGE만 갱신하며 첫 승인 전에는 PROD `/app/<app-id>/`가 열리지 않습니다. `Gateway.Admin`만 운영 승인·직전 운영본 롤백을 요청합니다. 승인 뒤에도 개발 목록에서 같은 앱을 재배포할 수 있습니다. 직접 배포 앱은 기존 `/app/<app-id>/`와 등록·승격 절차를 따릅니다.

기존 라우팅 미지정 앱은 `legacy`로 `linking` 중 요청을 차단합니다. Registry 정책으로 자동 준비하는 신규 앱은 첫 배포부터 [앱별 `revision` 모드](../manual/gateway-recovery-guide.md)로 확정된 앱 행에서 정적 리비전과 권한을 함께 선택합니다. API는 기존 백엔드로 전달합니다. 삭제나 불확실한 전환은 계속 차단합니다.

기본값은 **꺼짐**입니다. [플랫폼 준비](../manual/app-deployment-guide.md#471-기본-개발-앱-배포-플랫폼) 및 [기존 작업 배출·명시적 이관](../manual/gateway-worker-guide.md#기존-설치-이관) 후에만 접수를 엽니다. STAGE 배포는 위임 Bearer(`MANAGEMENT_API_ENABLED=true`) 또는 Web 쿠키를 사용하며 개발 세션 토큰은 허용하지 않습니다. 관리자도 앱 멤버 OID 없이는 배포할 수 없습니다.

| `/gw/api/dev` 아래 경로 | 결과 |
|---|---|
| `POST /apps/{app}/deployments` | `commit`(전체 Git SHA)과 `uploadMode`는 선택값입니다. 기본 `sas`는 기존 `201 {deploymentId,uploadUrl,expiresAt}`을 반환합니다. `gateway`는 SAS 없이 `201 {deploymentId,uploadMode:"gateway",expiresAt}`을 반환합니다. 두 티켓 모두 10분간 유효합니다. |
| `PUT /apps/{app}/deployments/{id}/source` | 중계 티켓의 요청자만 `Content-Type: application/gzip`으로 커밋 아카이브(1바이트~32 MiB)를 전송합니다. 201을 받은 후 별도로 완료를 요청하세요. 이미 게시된 Blob은 덮어쓰지 않습니다. 인스턴스당 동시 중계 4건을 초과하면 429입니다. |
| `POST /apps/{app}/deployments/{id}/complete` | `{}`. 최초 요청자만 허용. Blob ETag와 크기를 고정한 뒤 `202 {deploymentId,status}`. 재호출은 같은 작업을 반환합니다. `202`는 성공 배포가 아니라 접수입니다. |
| `GET /deployments/{id}` | `{deploymentId,status,error?,digest?,previewUrl?}`. 성공 시 `previewUrl`로 STAGE를 확인합니다. |
| `GET /deployments/{id}/logs?cursor=0` | `{events:[{status,at}],nextCursor}`. 다음 조회에 숫자 문자열 커서를 사용합니다. 빈 배열이면 현재까지 모두 읽었습니다. 원본 Azure 로그·SAS는 반환하지 않습니다. |

다른 활성 배포는 409, 미업로드는 409, 만료는 410, 압축 32 MiB 초과는 413입니다. 배포 상태는 `deployments` Table(파티션=앱, 키=`{app}.{uuid}`)에 저장합니다. 자동 모드의 명시 목록 밖 앱은 접수부터 `active`를 예약합니다. 완료 시 같은 파티션의 잠금 생성 또는 예약 교체와 `queued` 전이를 트랜잭션으로 처리하고 Queue에는 평문 ID만 보냅니다. 관리자 승인·롤백은 `POST /gw/api/apps/{app}/promote` 또는 `…/rollback`에 현재 `If-Match`와 대상 `revision`을 보냅니다. 첫 승인 시 운영 접근 범위도 정합니다. `202` 뒤 `GET /gw/api/apps/{app}/operations/{id}`로 결과를 확인합니다.

**관리 앱 삭제:** `/gw/admin`은 `revisions.deleteAllowed`가 참일 때만 관리 앱 삭제 버튼을 표시합니다. 예약명이 아니며 `release`에 `generation`, `change`, `resourceId`가 있는 앱만 대상입니다. `DELETE /gw/api/apps/{app}`에 현재 `If-Match`와 JSON `{"confirm":"앱 ID"}`를 보내면 해당 세대의 ACA와 전체 리비전 삭제를 접수합니다. `202`는 완료가 아니므로 작업 결과를 확인하세요. 관리 대상이 아닌 직접 배포 앱의 삭제는 레지스트리 레코드만 지우며 ACA 삭제를 요청하지 않습니다.

**설정 저장과 삭제:** 설정을 쓰는 동안 Gateway는 5분짜리 앱 예약을 1분마다 갱신합니다. 갱신이 중단되면 만료 후 다음 작업이 앱의 기존 ETag를 조건부로 변경해 늦게 도착한 쓰기를 차단한 뒤 예약을 인수합니다. 이때 412가 반환되면 앱을 다시 읽고 변경 내용을 확인한 뒤 재시도하세요. 관리 앱 삭제 접수가 409·412로 거절되면 개발 세션을 유지합니다. 접수 성공 시 해당 Gateway의 개발 세션을 취소하며, 다른 인스턴스도 공유 잠금으로 접근을 차단합니다.

**복구·보존:** Gateway 조정기는 시작 시와 이후 5분마다 만료된 `awaitingUpload`를 `expired`로 바꾸고, 5분 이상 정체되고 유효한 작업 임대가 없는 `queued`~`linking` ID를 재전송합니다. 복제본 0개일 때는 조정기가 실행되지 않으므로 연속 복구가 필요하면 Gateway 최소 복제본을 1개 이상 유지하세요. 종료된 배포의 소스 Blob만 ETag 조건으로 삭제합니다(SAS 티켓은 만료 후, `needsOperator`는 하루 후). `needsOperator` 잠금은 삭제하지 않습니다. 만료·실패·성공 메타데이터와 이벤트의 보존 기준은 30일입니다.

Gateway 관리 ID는 직접 업로드 시 Blob 위임 키를 발급하고, 중계 시 지정 컨테이너의 단일 Blob에 블록을 쓰고 조건부로 확정합니다. 두 방식 모두 완료 시 속성을 조회합니다. **Gateway만** 현재 앱·OID 멤버십·활성 잠금을 재확인하고 자신의 ID로 고정 ACR Task에 빌드를 제출합니다. Task는 소스를 풀고 이미지를 빌드합니다. [Worker](../gateway-worker/README.md)는 빌드 결과를 대조하고 ACA 리비전을 관리합니다. Gateway에 ACA 쓰기 권한을 주지 않습니다.

## 설정

| 변수 | 설명 |
|---|---|
| `GATEWAY_PUBLIC_ORIGIN` | 공개 출처. 리디렉션 URI = `<origin>/auth/callback`. HTTPS면 쿠키 `__Host-gw`(Secure) |
| `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID` | Gateway Web 앱 테넌트와 Application (client) ID |
| `ENTRA_CLIENT_AUTH_MODE` | 미설정 시 `fic`. 로컬 Gateway 및 기존 호환 배포는 `secret` 명시. 빈 값·다른 값은 시작 오류 |
| `ENTRA_CLIENT_SECRET` | `secret` 모드 필수. ACA 호환 배포에서만 Key Vault 참조로 주입 |
| `MANAGEMENT_API_ENABLED`, `MANAGEMENT_CLI_CLIENT_ID` | 선택 사항. `true`이면 기존 `ENTRA_CLIENT_ID`를 대상으로 한 `Gateway.Management.ReadWrite` 위임 토큰을 지정된 공개 CLI 앱에서 허용합니다. 별도 관리 API 앱은 사용하지 않습니다. 설정과 롤백 기준은 [gwctl 매뉴얼](../manual/gateway-management-cli.md)을 참고하세요. |
| `REGISTRY_STORE` | `table`(Azure Table Storage) 또는 `file`(로컬 실행) |
| `REGISTRY_TABLE_ENDPOINT` | `table`일 때 필수. 예: `https://<account>.table.core.windows.net` |
| `DEPLOYMENTS_ENABLED` | 기본 `false`. `true`이면 `REGISTRY_STORE=table`, `REGISTRY_TABLE_ENDPOINT`, 관리 ID GUID `AZURE_CLIENT_ID`, 아래 두 URL이 필요합니다. |
| `DEPLOYMENT_QUEUE_URL`, `DEPLOYMENT_UPLOAD_CONTAINER_URL` | 운영자가 미리 만든 단일 Storage Queue 및 비공개 Blob 컨테이너의 HTTPS URL. SAS·쿼리 없이 입력합니다. |
| `DEPLOYMENT_ACR_TASK_ID`, `DEPLOYMENT_ACR_LOCATION` | 배포 시 필수. Worker와 같은 고정 Task ARM ID와 ACR 지역. |
| `DEPLOYMENT_POLICY_SOURCE` | 기본 `env`. 기존 관리 앱 이관 및 진행 작업 배출 후 Gateway와 Worker를 함께 `registry`로 전환하세요. `registry`는 아래 두 앱 목록을 무시하고 `apps` 행의 `deploymentPolicy`를 사용합니다. |
| `DEPLOYMENT_MANAGED_APPS` | `env` 전용. Worker와 동일한 수동 준비 앱 ID 목록. 수동 모드에서 빈 값은 전부 차단합니다. 앱별 Azure RBAC 격리는 아닙니다. |
| `DEPLOYMENT_AUTO_PREPARE` | 기본 `false`. [전용 그룹과 두 검증을 갖춘 환경](../manual/gateway-worker-guide.md#자동-준비-전환과-중단)에서만 Worker와 함께 활성화합니다. 명시 목록이 비어도 접수·빌드를 허용합니다. |
| `DEPLOYMENT_AUTO_DELETE` | 기본 `false`. 자동 준비 앱의 Web 관리자 삭제를 허용하려면 전용 앱 그룹에서 Worker의 삭제 권한을 확인한 뒤 Gateway와 Worker 모두 `true`로 설정합니다. `DEPLOYMENT_AUTO_PREPARE=true`가 필수이며 두 검증을 통과해야 합니다. 명시 목록 앱은 이 옵션과 무관합니다. |
| `DEPLOYMENT_MANUAL_DEACTIVATE` | 자동 준비와 두 검증을 켠 전용 그룹에서 생략 시 `true`, 그 외 `false`. 기존·신규 관리 앱의 Web 관리자 개별·일괄 비활성화를 허용합니다. 전체 허용을 끄려면 Gateway·Worker 모두 `false`를 명시합니다. 앱별 정리 목록에는 영향이 없습니다. |
| `DEPLOYMENT_CLEANUP_APPS` | `env` 전용. 기본 빈 목록. 명시 관리 앱 중 수동 비활성화와 자동 정리를 함께 허용할 앱만 쉼표로 구분합니다. |
| `DEPLOYMENT_RESERVED_APPS` | 자동 모드 필수. Worker와 동일한 쉼표 구분 소문자 플랫폼·저장소 이름. 명시 목록 중복 금지. `bootstrap`, `ikgw-build-input`은 항상 예약합니다. |
| `DEPLOYMENT_ACA_TAGS_VERIFIED` | 비운영 환경에서 관리 태그·내부 레이블·트래픽 검증 후에만 `true`. 기본 `false`입니다. |
| `DEPLOYMENT_SINGLE_WRITER_VERIFIED` | [단일 작성자 운영 규칙](../manual/gateway-worker-guide.md#단일-작성자-운영-규칙) 확인 후에만 `true`. RBAC 자동 검사가 아닙니다. 기본 `false`이며 Gateway와 Worker 양쪽에서 두 검증 값이 모두 `true`여야 배포·빌드·승인·롤백·관리 앱 삭제·리비전 갱신을 허용합니다. 미검증 시에도 목록에 있는 앱의 직접 변경 보호는 유지합니다. |
| `APPS_RESOURCE_GROUP` | 같은 구독의 앱 대상 그룹. 비어 있으면 `RESOURCE_GROUP`을 사용합니다. Worker의 `DEPLOYMENT_APPS_RESOURCE_GROUP_ID`에는 해당 그룹의 전체 ARM ID를 지정합니다. |
| `DEPLOYMENT_TABLE_NAME` | 기본 `deployments`. 작업자 없는 중계 인수 시험에만 `relay` + 12자리 소문자 16진수로 지정합니다. 큐 이름은 `relay-` + 같은 값이어야 하며 한쪽만 바꾸면 기동을 거부합니다. 이 큐에 작업자를 연결하지 마세요. |
| `AZURE_CLIENT_ID` | Gateway 전용 UAMI client ID(GUID). FIC에서는 배포 기능과 무관하게 필수. 로그인은 `ManagedIdentityCredential`, Table·앱 전용 API는 별도 `DefaultAzureCredential` 사용 |
| `REGISTRY_FILE` | `file`일 때 필수. 저장소 JSON 경로 |
| `REGISTRY_CACHE_TTL_SECONDS` | 레지스트리 캐시 TTL, 기본 30 |
| `REGISTRY_MEMBER_DIRECTORY` | 선택 사항. 현재 테넌트에서 운영자가 확인한 `{oid, upn}` JSON 배열. 영속 디렉터리 레코드가 없을 때만 초기값으로 사용합니다. 관리자 탭에서 저장한 뒤에는 그 레코드가 우선하며, 빈 디렉터리도 유지됩니다. Bicep 파라미터는 `registryMemberDirectory`입니다. |
| `REGISTRY_MEMBER_GRAPH_ENABLED` | 기본 `false`. `true`이면 관리자 디렉터리에 UPN만 입력해 Graph에서 OID를 조회할 수 있습니다. GUID 테넌트 ID와 Gateway 관리 ID의 Graph `User.Read.All` 애플리케이션 역할이 필요합니다. Bicep 파라미터는 `registryMemberGraphEnabled`입니다. |
| `GATEWAY_STATIC_UPSTREAM_SUFFIX` | 정적 upstream 허용 접미사. 예: `.internal.<defaultDomain>`. 비우면 loopback HTTP만 허용 |
| `GATEWAY_DEV_PORTS` | 개발 callback 허용 포트, 기본 `5173-5179` |
| `HOST`, `PORT` | 기본 `--dev` `127.0.0.1:8080`, 그 외 `0.0.0.0:3000` |

설정이 잘못되면 비밀 값 없이 원인만 출력하고 종료합니다. 시작 시 레지스트리 첫 로드가 실패해도 게이트웨이는 기동하며, 캐시가 없는 동안 앱 요청은 `503 REGISTRY_UNAVAILABLE`입니다.

## 레지스트리와 관리 화면

앱 레코드(`app`, `displayName`, `description`, `icon`, `iconColor`, `enabled`, `access: all|members`, `members`, `apis`, `staticUpstream`)와 `stage`(`dev`\|`live`, 누락 시 `live`), API 카탈로그 레코드(`name`, `upstream`, `devUpstream`, `scopes`, `auth`, `operations`, `allowDevAttach`)는 저장소에 있고, 재배포 없이 바뀝니다. 이름은 `^[a-z0-9][a-z0-9-]{1,30}$`이며 `auth`, `dev`, `gw`, `api`, `app`, `healthz`는 쓸 수 없습니다. API upstream은 HTTPS(또는 loopback HTTP)만 허용합니다.

API 인증의 기본값은 `user`입니다. `managed-identity` API는 사용자 위임 토큰 대신 게이트웨이 관리 ID 토큰을 쓰며 실패하면 502 `UPSTREAM_AUTH_UNAVAILABLE`입니다. `operations`가 없거나 `null`이면 모든 작업을 허용하고, 배열이면 `"POST /responses"` 형식으로 정확히 일치하는 요청만 허용합니다. 관리자가 허용 작업을 명시하고 `allowDevAttach: true`로 설정한 관리 ID API는 개발자가 자신의 개발 앱에 Web과 `gwctl`로 연결할 수 있습니다. 그 외 관리 ID API의 신규 연결은 관리자만 할 수 있습니다.

- **앱 설명**: 선택 필드 `description`에 문자열을 지정하면 홈 앱 목록, 관리 화면, 개발 페어링 승인 화면에 표시합니다. 생략하거나 빈 문자열을 지정하면 설명 없이 앱 이름만 표시합니다.
- **앱 아이콘**: 관리자·개발자 편집 화면에서 홈 카드에 표시할 SVG 모양과 색상을 고르면 왼쪽 아이콘 미리보기에 바로 반영됩니다. **자동**은 앱 ID에 따른 기존 모양과 색상을 유지합니다. 개발 앱의 선택값은 운영으로 승격할 때도 유지됩니다.
- **멤버 디렉터리**: 관리자 화면의 **API 카탈로그** 옆 탭에서 UPN·OID를 등록·편집·삭제합니다. Graph가 비활성이면 운영자가 동일 테넌트에서 확인한 OID를 직접 입력합니다. 파일 저장소와 기존 `apps` Table의 별도 partition에 영속 저장하며 새 앱 멤버 해석에 즉시 반영됩니다. 디렉터리 변경은 기존 앱의 멤버십을 자동 이관·변경·취소하지 않습니다. [운영 설정](../manual/registry-member-migration.md#신규-멤버-디렉터리-관리)
- **앱 멤버 선택**: 앱 편집의 **+** 버튼으로 디렉터리에서 사용자를 검색·선택하고 UPN 라인의 **×**로 제거한 뒤 저장합니다. 개발자는 본인을 제거할 수 없습니다. 디렉터리에 없는 기존 UPN과 UPN 없는 기존 식별자는 기존 보존 규칙을 유지합니다.
- **관리 화면**: `Gateway.Admin` 앱 역할을 가진 사용자가 `/gw/admin`에서 앱·API를 관리합니다. **편집**을 누르면 해당 행 바로 아래에 폼이 펼쳐집니다. 레코드를 추가·수정·삭제합니다. 관리 화면에는 개발 세션 표시가 없으며, 관리자는 관리 API(`/gw/api/apps/{app}/dev-sessions`)로 조회·취소합니다. 프로필 메뉴는 사용자 이름 옆에 역할 배지(`Gateway.Admin`→Admin, `Gateway.Developer`→Dev, `Gateway.User`→User)를 표시합니다. 변경은 캐시에 즉시 반영되고 감사 로그 한 줄이 남습니다.
- **관리 앱 자동 정리**: `registry`에서는 관리자 앱 편집의 **이전 리비전 자동 정리**로 변경합니다. Web 관리자만 `PUT /gw/api/apps/{app}`에 기존 `If-Match`와 `{"deploymentPolicy":{"autoCleanup":true}}`를 보낼 수 있습니다. 설정 잠금을 확보한 뒤 저장하고 이전 값과 새 값을 감사 로그에 남깁니다. 개발자 화면에는 준비·정리·라우팅 상태만 표시합니다. 직접 배포 앱과 CLI에는 제공하지 않습니다.
  - `apps` 행 최상위의 `deploymentPolicy`는 신규 자동 준비 시 `{"provisioning":"automatic","autoCleanup":false}`입니다. 미연결 개발 앱은 첫 배포 전까지 관리 앱으로 간주하지 않습니다. 기존 `release`에 정책이 없으면 변경을 거부하며, 접수·빌드·정리 예약 시 원본 조회가 실패해도 기존 목록으로 대체하지 않습니다.
  - `automatic`은 자동 준비 전역 허용이 필요합니다. 삭제에는 `DEPLOYMENT_AUTO_DELETE`, 자동 정리에는 앱 설정과 `DEPLOYMENT_MANUAL_DEACTIVATE`가 모두 필요합니다. `manual`은 기존 명시 목록과 같이 취급하며 자동 정리를 켜면 개별 비활성화도 허용합니다. 두 방식 모두 전역 검증과 예약 이름 제한을 따릅니다.
- **통합 앱 목록**: [앱 탭](../manual/registry-app-api-registration-guide.md#3-관리-화면-구성)에서 이름·ID·설명으로 검색하고 전체/운영/개발, 배포 방식, 활성 상태로 필터링합니다. 직접 배포(일반 앱)의 등록은 위쪽 화살표, 자동 배포(관리 앱)의 승인은 체크로 표시합니다. 개발자 목록도 **배포 방식**과 **작업** 열을 제공하며 리비전 조회는 양쪽 모두 분기 아이콘입니다.
- **개발자 페이지와 일반 개발 앱**: `Gateway.Developer` 역할(관리자도 개발자로 취급)을 가진 사용자는 `/gw/dev`에서 `stage: dev` 앱을 직접 만들고 수정·삭제합니다. 서버가 개발자가 만들거나 수정한 앱을 `stage: dev`, `enabled: true`, `access: members`로 강제하고, 만든 사람을 `members`에 자동 추가합니다(본인을 빼면 400 `MEMBER_REQUIRED`, 관리자는 예외). 개발자 페이지에는 공개 GitHub Release 최신 `starter-template.zip`을 받는 스타터 다운로드 링크가 있습니다. 개발자는 편집 패널의 **개발 세션**에서 앱의 개발 세션을 보고 전체 취소할 수 있습니다. 개발자는 자기가 멤버인 개발 앱만 보며 다른 사람의 앱이나 일반 `live` 앱은 404 `NOT_FOUND`입니다. 역할이 없으면 403 `DEVELOPER_REQUIRED`입니다. 일반 개발 앱은 홈 목록에 나오지 않고 `access`와 관계없이 멤버와 관리자만 열 수 있습니다. 관리 화면의 **앱 → 개발**에서 관리자가 `POST /gw/api/apps/{app}/promote`(본문 `{ access, members?, enabled? }`)로 `live`로 승격하면 개발자 페이지에서는 사라지고 홈에 노출되며, 이미 `live`면 409 `ALREADY_LIVE`입니다. 승격 뒤에도 멤버의 로컬 개발 페어링 권한은 그대로입니다. 감사 action은 `create-dev-app`, `put-dev-app`, `delete-dev-app`, `revoke-dev-sessions`, `promote-app`입니다. 관리 앱은 위 [리비전 배포 절차](#선택적-개발-앱-배포-api)를 따릅니다.
- **동시성(ETag)**: 목록 응답은 레코드마다 JSON `etag` 필드를, 단건 `GET`·`PUT`·`PATCH`·`POST`·승격 응답은 `etag` 필드와 `ETag` 헤더를 줍니다(저장 데이터에는 포함되지 않음). 기존 레코드의 `PUT`·`PATCH`·`DELETE`·승격은 구체적인 `If-Match`가 필요합니다(누락·`*` 428 `PRECONDITION_REQUIRED`, 오래된 값 412 `RECORD_MODIFIED`). 개발 앱의 `PATCH`는 표시 정보·아이콘·확인된 멤버·API 목록·정적 주소 중 지정한 필드만 수정합니다. 생성은 원자적이어서 같은 이름이 있으면 409 `APP_EXISTS`·`API_EXISTS`입니다. 앱 ID와 API 이름은 생성 후 바꿀 수 없습니다(본문 이름 불일치 400 `NAME_MISMATCH`).
- **초기 데이터**: 저장소 설정 env를 지정하고 `node scripts/seed-registry.mjs <file.json>`을 실행하면 `{ "apps": [], "apis": [] }` 파일을 검증한 뒤 upsert합니다. 출력은 레코드 이름뿐입니다. 예시는 `registry.sample.json`(`dashboard`는 `pgapi`, `todos`는 `todo` 사용)입니다.

## 신뢰 경계

등록된 모든 앱은 게이트웨이와 **같은 출처(origin)**에서 서빙됩니다. 따라서 어떤 앱의 JavaScript든 로그인한 사용자의 쿠키로 /gw/api를 호출할 수 있고, 관리자(`Gateway.Admin`)가 그 앱을 열면 관리 API까지 호출될 수 있습니다. 게이트웨이 관리자와 같은 수준으로 신뢰할 수 있는 코드의 앱만 등록하고, 관리자가 신뢰할 수 없는 앱을 사용할 때의 위험을 염두에 두세요. **개발 앱도 같습니다**: 개발자가 만든 앱의 코드는 검토 없이 같은 출처에서 실행되므로, 관리자가 개발 앱을 열면 그 앱의 JavaScript가 관리자의 쿠키 세션으로 관리 API까지 호출할 수 있습니다(수용한 위험). 관리자는 신뢰할 수 없는 개발 앱을 열지 말고, 검토 후에만 승격하세요. 아키텍처는 이 전제를 바꾸지 않습니다.

개발자는 자기 개발 앱의 `members`와 `staticUpstream`을 직접 정하므로 다음 위험이 있습니다. `Gateway.Developer`는 신뢰할 수 있는 개발자에게만 부여하세요.

- **멤버 추가:** 웹은 UPN을 표시하고 새 멤버의 접근은 서버가 확인한 OID로 판정합니다. [기존 멤버 이관](../manual/registry-member-migration.md) 전에는 UPN 문자열만 있는 멤버에게 기존 웹 접근은 유지되지만 CLI 접근은 열리지 않습니다. 추가된 멤버가 개발 앱을 열면 미검토 코드가 그 사람의 쿠키 세션으로 실행되므로 신뢰할 수 있는 앱에만 초대하세요.
- **`staticUpstream`:** 개발자는 upstream 접미사 규칙이 허용하는 내부 호스트라면 어디든 `staticUpstream`으로 지정할 수 있습니다.
- **파일 저장소:** 원자적 생성과 etag(If-Match)는 단일 프로세스에서만 보장됩니다(개발·단일 인스턴스 용도). 운영은 Azure Table 저장소를 사용하세요.
- **디렉터리:** 등록된 UPN 목록은 모든 `Gateway.Developer`에게 선택용으로 공개됩니다(OID 제외). 디렉터리 전체 레코드는 ETag로 조건부 갱신하고 UTF-16 JSON 60,000 bytes 이하로 제한합니다. Table에서는 `apps` 테이블의 `member-directory-v1/directory`를 사용하며 이전 원시 Table 도구로 롤백할 때 별도로 백업·검토하세요.
- **시드 스크립트:** `putApp`은 시드 레코드에 `stage`가 없으면 `stage: live`로 씁니다. 현재 개발 앱인 ID를 시드하면 그 앱이 승격됩니다.

## 개발 페어링

로컬 개발 서버(Vite plugin)는 브라우저에서 `/dev/pair?app=…&port=…&challenge=…&state=…`를 열어 로그인과 승인을 거친 뒤, 60초짜리 1회용 code를 `http://localhost:{port}/__gw/callback`으로 받습니다. plugin이 `POST /dev/token`으로 code와 PKCE verifier를 교환하면 불투명한 개발 자격증명을 받고, 이후 `X-Gateway-Dev-Session` 헤더로 `/app/{app}/api/*`와 `/auth/me`만 호출할 수 있습니다. 앱 멤버 또는 관리자만 페어링할 수 있고, 앱 비활성화·멤버 제거·로그아웃 시 자격증명이 거부됩니다. 개발 세션은 유휴 2시간, 절대 12시간입니다.

## MVP 단일 인스턴스 주의사항

세션, MSAL 토큰 캐시, 개발 세션과 페어링 code는 프로세스 메모리에만 있습니다(1분마다 만료 항목 정리).

| 주의사항 | 확장 시 수정 |
|---|---|
| 재시작·재배포·스케일 이벤트 시 모든 세션 소실 → 재로그인, 개발 세션 재페어링 | 공유 세션 저장소(Azure Managed Redis) + MSAL 분산 캐시 플러그인 |
| replica > 1이면 세션 불일치로 로그인 루프 | 위 저장소 도입 전까지 `maxReplicas` 1 고정, 트래픽 분할 금지 |
| 메모리 사용량이 활성 세션 수에 비례 | 세션 수 상한·만료 정리, 저장소 이관 |
| FIC 신뢰 불일치 또는 호환 secret 만료 시 로그인·갱신 실패 | [인증 진단](../manual/gateway-authentication-guide.md#운영-보안과-진단)과 [전환 절차](../manual/app-deployment-guide.md#fic-전환과-복귀) 확인 |

## 로그인 자격 증명 관리

ACA 기본값 `fic`는 Web 앱이 신뢰하는 UAMI의 단기 JWT를 MSAL `clientAssertion`으로 사용합니다. `--dev`나 secret 존재 여부로 모드를 전환하지 않으며 실패 시 폴백하지 않습니다. PC의 `az login`은 UAMI를 대신하지 않습니다. ACA에 페어링하는 로컬 Vite 앱에는 별도 설정이 없습니다.

다음은 `secret` 모드에만 해당합니다.

- secret은 Key Vault(`gateway-entra-client-secret`)에만 저장하고 로컬은 `.env`에만 둡니다.
- 만료 전에 새 secret을 발급해 `az keyvault secret set`으로 갱신하고, 게이트웨이 revision을 다시 시작해 반영합니다. 이전 secret은 확인 후 삭제합니다.
