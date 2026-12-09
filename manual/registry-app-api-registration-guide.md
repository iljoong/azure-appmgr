# 레지스트리 API·앱 등록 가이드

게이트웨이는 **레지스트리**(앱 목록과 API 카탈로그)를 보고 `/app/{app}/...` 요청을 어디로 보낼지 정합니다. 레지스트리는 Azure Table Storage(테이블 `apps`, `apis`)에 있고, 관리 화면 `/gw/admin`에서 바꾸면 **게이트웨이를 재시작하거나 다시 배포하지 않고** 반영됩니다. 이 문서는 관리 화면으로 API와 앱을 등록·수정·삭제하는 절차, JSON 필드 규칙, 새 앱을 처음부터 추가하는 전체 흐름, 개발 세션 관리를 설명합니다.

- 관련 문서: [게이트웨이와 앱 Azure 배포 가이드](app-deployment-guide.md), [로컬 개발과 개발 페어링 가이드](local-dev-pairing-guide.md), [클라이언트 앱 개발 가이드](client-app-gateway-token-guide.md)
- 기준 코드: `gateway/src/registry/validate.mjs`(입력 검증), `gateway/src/registry/registry.mjs`(캐시·접근 규칙), `gateway/src/admin.mjs`(관리 API), `gateway/public/admin.js`(관리 화면)

## 1. 레지스트리 개념

```text
브라우저 ─▶ 게이트웨이 /app/todos/...               ─▶ 앱 레코드 todos.staticUpstream (nginx, 토큰 없음)
           게이트웨이 /app/todos/api/todo/api/todos ─▶ 앱 레코드 todos.apis에 "todo"가 있는지 확인
                                                    ─▶ API 레코드 todo.upstream + /api/todos (Bearer, todo.scopes)
```

| 레코드 | 테이블 | 역할 |
|---|---|---|
| API | `apis` | 백엔드 API 한 개. 호출 주소(`upstream`)와 토큰 scope(`scopes`) |
| 앱 | `apps` | 정적 앱 한 개. 정적 파일 주소(`staticUpstream`), 쓸 수 있는 API 이름(`apis`), 접근 대상(`access`, `members`), 활성 여부(`enabled`) |

앱은 API를 **이름으로만** 참조합니다. 앱을 저장할 때 `apis`의 이름이 카탈로그에 있는지는 검사하지 않으므로 **API를 먼저 등록**하고 앱을 등록합니다. 카탈로그에 없는 API를 호출하면 404 `NOT_FOUND`가 됩니다.

## 2. 사전 준비

| 항목 | 확인 방법 |
|---|---|
| 게이트웨이가 배포되어 있음 | `https://<gateway-fqdn>/healthz`가 `{"status":"ok",...,"registry":"ok"}`. [배포 가이드](app-deployment-guide.md) |
| 본인에게 `Gateway.Admin` 앱 역할이 있음 | 로그인 후 `https://<gateway-fqdn>/auth/me`의 `roles`에 `Gateway.Admin`이 있음. 역할은 **로그인할 때** 세션에 저장되므로, 할당 직후에는 홈(`/`)에서 로그아웃 후 다시 로그인합니다 |
| API의 Entra 앱 ID와 호스트 | API 팀에서 받습니다. 예: `api://<pgapi-app-id>/.default`, `https://<pgapi-host>` |
| 게이트웨이 앱 등록에 API 위임 권한과 관리자 동의 | 새 API이면 [8장](#8-새-api의-entra-위임-권한과-동의)을 먼저 수행 |
| 앱이 Container App(internal)으로 배포되어 있음 | `https://<app>.internal.<defaultDomain>`. 아직 배포 전이면 `staticUpstream`을 `null`로 두고 등록할 수 있습니다(로컬 개발만 가능) |

`Gateway.Admin` 할당 방법은 [배포 가이드 4.1](app-deployment-guide.md#41-entra-게이트웨이-앱-등록)과 [infra/README.md 4장](../infra/README.md#4-entra-작업운영자-수동)을 참고하세요.

## 3. 관리 화면 구성

브라우저에서 `https://<gateway-fqdn>/gw/admin`을 엽니다(로그인하지 않았으면 로그인 후 돌아옵니다). 홈(`/`) 상단의 **관리자** 링크로도 열 수 있습니다.

| 영역 | 내용과 버튼 |
|---|---|
| **앱** 표 | 표시 이름, 앱 ID, 설명, 상태, 접근, 연결된 API, 앱 주소 |
| **API 카탈로그** 표 | API 이름, 주소, 인증 범위 |
| **앱(개발)** 탭 | 개발자가 만든 `stage: dev` 앱 목록. 앱을 검토한 뒤 **등록**(운영 전환, 승격)해 운영(`live`)으로 공개합니다([14장](#14-개발-앱과-승격)) |
| **편집 패널** | **편집**을 누르면 해당 행 바로 아래에, **앱 추가**/**API 추가**를 누르면 목록 맨 위에 폼이 펼쳐집니다. 기본 정보, 접근 권한, 연결 설정이 위에서 아래로 이어집니다. **접기** 또는 **닫기**를 누르면 폼이 닫힙니다. **앱**과 **앱(개발)** 탭은 같은 편집 패널을 씁니다. |
| **개발 세션** | 관리 화면에는 없습니다. 개발자 페이지(`/gw/dev`)의 편집 패널에서 확인합니다([10장](#10-개발-세션-관리)). |

기존 레코드의 ID는 편집할 수 없습니다(앱 ID·API 이름은 생성 후 불변이며, 본문 이름이 경로와 다르면 400 `NAME_MISMATCH`). **변경 저장**을 누르면 현재 폼 값이 관리 API로 전송됩니다. 오류가 나면 패널에 HTTP 상태, 오류 코드, 문제 필드(예: `400 INVALID_APP (staticUpstream)`)가 표시되며 입력값은 남아 있습니다.

## 4. API 등록

예: Dashboard가 쓰는 `pgapi`, Todos가 쓰는 `todo`.

1. **API 카탈로그** → **API 추가**를 누릅니다.
2. 편집 패널에 아래 값을 입력합니다. 개발용 API 주소가 따로 없으면 비워둡니다.

   | API 이름 | API 주소 | 인증 범위 (scope) |
   |---|---|---|
   | `pgapi` | `https://<pgapi-host>` | `api://<pgapi-app-id>/.default` |
   | `todo` | `https://<todoapi-fqdn>` | `api://<todo-api-app-id>/.default` |

3. API마다 **변경 저장**을 누릅니다. API 이름은 앱 경로의 `{api}` 부분(`/app/{app}/api/pgapi/...`)이 됩니다.

   **확인:** **API 카탈로그** 표에 `pgapi`, `todo` 두 행이 있습니다.

## 5. 앱 등록

1. **앱** → **앱 추가**를 누릅니다.
2. 편집 패널에 아래 값을 입력합니다. **앱 활성화**와 **모든 로그인 사용자**를 선택한 상태로 둡니다. 개발 페어링을 허용할 사용자 UPN 또는 Entra 개체 ID는 **앱 멤버**에 한 줄에 하나씩 입력합니다.

   | 앱 ID | 표시 이름 | 앱 설명 | 연결할 API | 앱 주소 |
   |---|---|---|---|---|
   | `dashboard` | Dashboard | 영업 데이터를 조회하는 대시보드 | `pgapi` | `https://dashboard.internal.<defaultDomain>` |
   | `todos` | Todos | 할 일을 추가하고 관리하는 앱 | `todo` | `https://todos.internal.<defaultDomain>` |

3. 앱마다 **변경 저장**을 누릅니다. 앱 ID는 경로(`/app/dashboard/`, `/app/todos/`)에 사용됩니다.

   **확인:** **앱** 표에 두 앱이 활성으로 표시되고, 홈 카드에 앱 이름과 설명이 나타납니다.

4. 브라우저에서 `https://<gateway-fqdn>/app/dashboard/`와 `/app/todos/`를 엽니다.

   **확인:** 앱 화면이 열리고 데이터 조회(Dashboard), Todo 추가·수정·삭제(Todos)가 됩니다.

> **예시(검증 환경)**: `defaultDomain`이 `purplewater-cc22875c.koreacentral.azurecontainerapps.io`이면 `staticUpstream`은 `https://todos.internal.purplewater-cc22875c.koreacentral.azurecontainerapps.io`입니다.

## 6. 필드 참조

### 6.1 이름 규칙(앱·API 공통)

- 정규식 `^[a-z0-9][a-z0-9-]{1,30}$`: 소문자·숫자·하이픈, 2~31자, 첫 글자는 소문자나 숫자.
- 앱 이름으로 `auth`, `dev`, `gw`, `api`, `app`, `healthz`는 쓸 수 없습니다(예약어).

### 6.2 앱 레코드

| 필드 | 형식 | 기본값 | 규칙과 의미 |
|---|---|---|---|
| `app` | 문자열 | 앱 ID 입력값 | 6.1 규칙. 관리 API 본문에 넣으면 URL 경로의 앱 ID와 같아야 함 |
| `displayName` | 비어 있지 않은 문자열 | 앱 이름 | 홈 목록, 페어링 승인 화면에 표시 |
| `description` | 문자열 또는 `null` | `""` | 선택 필드. 값이 있으면 홈 목록, 관리 화면, 페어링 승인 화면에 표시 |
| `enabled` | `true`/`false` | `true` | `false`이면 정적·API 요청 모두 404 `NOT_FOUND`, 홈 목록에서 숨김, 해당 앱 개발 세션 무효 |
| `access` | `"all"` 또는 `"members"` | `"all"` | `all`: 로그인한 모든 사용자. `members`: `members`의 사용자와 `Gateway.Admin`만(그 외 403 `APP_FORBIDDEN`) |
| `members` | 문자열 배열 | `[]` | 각 항목은 사용자 UPN(대소문자 무시, 로그인 계정의 username과 비교) 또는 Entra object ID(`oid`). 이 사용자들은 `access: members` 앱에 접근할 수 있고 **개발 페어링**을 할 수 있음 |
| `apis` | 문자열 배열 | `[]` | 이 앱이 호출할 수 있는 API 이름. 목록에 없는 API 경로는 403 `API_NOT_ALLOWED` |
| `staticUpstream` | URL 문자열 또는 `null` | `null` | 정적 파일 주소. `null`이면 정적 요청은 503 `APP_NOT_DEPLOYED`(로컬 페어링의 API 호출은 동작). 아래 규칙 참고 |
| `stage` | `"dev"` 또는 `"live"` | `"live"` | `dev`는 개발자가 만든 앱입니다. 홈에 나오지 않고 `access`와 관계없이 멤버와 `Gateway.Admin`만 열 수 있습니다. 관리자가 승격하면 `live`가 됩니다([14장](#14-개발-앱과-승격)) |
| `updatedAt`, `updatedBy` | 읽기 전용 | 저장 시각, 저장한 관리자 | 저장할 때 게이트웨이가 덮어씀 |

`staticUpstream` 규칙:

- 경로, query, fragment, 사용자 정보가 없는 origin이어야 합니다. `https://todos.internal.<defaultDomain>`처럼 쓰고 끝의 `/`는 있어도 됩니다.
- Azure 게이트웨이는 `GATEWAY_STATIC_UPSTREAM_SUFFIX`(기본 `.internal.<defaultDomain>`, `infra/gateway.bicep`)로 끝나는 호스트의 `https`만 허용합니다. 다른 호스트는 `400 INVALID_APP (staticUpstream)`입니다.
- 접미사를 설정하지 않은 로컬 게이트웨이는 loopback `http`(`http://localhost:<port>` 등)만 허용합니다.
- 게이트웨이는 `/app/{app}` 접두사를 **유지**한 채 전달하므로 앱 이미지는 `/app/{app}/` 아래에서 파일을 제공해야 합니다([클라이언트 앱 가이드 2장](client-app-gateway-token-guide.md#2-앱-계약)).

그 밖의 필드는 저장할 때 버려집니다.

### 6.3 API 레코드

| 필드 | 형식 | 기본값 | 규칙과 의미 |
|---|---|---|---|
| `name` | 문자열 | 이름 칸 값 | 6.1 규칙(예약어 제한 없음). 앱 경로 `/app/{app}/api/{name}/...` |
| `upstream` | URL 문자열 | 필수 | `https`(로컬은 loopback `http`도 허용). query·fragment·사용자 정보 금지. 경로를 넣으면 요청 경로 앞에 붙습니다(`https://h/base` + `/api/todos` → `https://h/base/api/todos`) |
| `devUpstream` | URL 문자열 또는 `null` | `null` | 개발 세션(로컬 페어링) 요청만 이 주소로 보냅니다. `null`이면 개발 세션도 `upstream`(운영 API)을 사용 |
| `scopes` | 문자열 배열 | 필수 | 비어 있지 않고 공백 없는 scope. 한 API 리소스의 위임 scope. 예: `api://<api-app-id>/.default` 또는 `api://<api-app-id>/Todos.ReadWrite`. `/.default`와 개별 scope를 섞지 않습니다 |

게이트웨이는 요청 경로에서 `/app/{app}/api/{api}`를 떼고 나머지(`/api/todos` 등)를 `upstream` 뒤에 붙여 `Authorization: Bearer <scopes로 받은 토큰>`과 함께 보냅니다. 본문은 1MB까지입니다.

## 7. 새 앱을 처음부터 추가하기

게이트웨이 Bicep 재배포나 재시작 없이 새 앱 `<app>`을 서비스하는 전체 흐름입니다.

1. **앱 만들기:** `apps/<app>`에 [클라이언트 앱 계약](client-app-gateway-token-guide.md#2-앱-계약)을 따르는 정적 앱을 만듭니다(Todos의 `Dockerfile`, `nginx.conf`, `vite.config.mjs`를 복사해 이름만 바꾸는 것이 가장 쉽습니다).
2. **로컬 개발(선택, 배포 전 가능):** API를 등록(아래 4단계)하고 `staticUpstream: null`, `members`에 본인을 넣어 앱을 등록하면 배포 전에도 로컬에서 페어링해 개발할 수 있습니다. [로컬 개발 가이드 5장](local-dev-pairing-guide.md#5-새-앱에-페어링-설정하기)
3. **이미지 배포:** 이미지를 빌드하고 `identity.bicep`의 `appNames`에 `<app>`을 추가해 재적용한 뒤 `app.bicep`으로 internal Container App을 만듭니다. [배포 가이드 7장](app-deployment-guide.md#7-새-앱-배포)

   **확인:** `az containerapp show -g <rg> -n <app> --query properties.configuration.ingress.fqdn -o tsv`가 `<app>.internal.<defaultDomain>`입니다.

4. **API 준비:** 앱이 쓸 API가 카탈로그에 없으면 [8장](#8-새-api의-entra-위임-권한과-동의)의 Entra 작업 후 [4장](#4-api-등록)처럼 등록합니다.
5. **앱 등록:** [5장](#5-앱-등록)처럼 **앱 ID**에 `<app>`, **앱 주소**에 3단계의 internal 주소를 넣어 저장합니다(이미 등록했다면 **편집**으로 **앱 주소**만 바꿉니다).
6. **확인:** `https://<gateway-fqdn>/app/<app>/`을 엽니다. 관리 화면에서 저장한 변경은 같은 인스턴스 캐시에 즉시 적용됩니다.

   ```powershell
   az containerapp revision list -g <rg> -n <gateway-app> --query "[].{name:name,created:properties.createdTime,traffic:properties.trafficWeight}" -o table
   ```

   **확인:** 앱이 열리고, 게이트웨이 revision 목록에 새 revision이 생기지 않았습니다.

## 8. 새 API의 Entra 위임 권한과 동의

게이트웨이는 **게이트웨이 앱 등록**(confidential client) 하나로 사용자 대신 API 토큰을 받습니다. 새 API를 카탈로그에 넣기 전에, 권한 있는 관리자가 게이트웨이 앱 등록에 그 API의 **위임된 권한**을 추가하고 관리자 동의를 부여합니다. 앱 UI나 API 앱이 아니라 **게이트웨이 앱**에 추가합니다. 이 작업이 없으면 API 호출은 403 `CONSENT_REQUIRED`입니다.

**포털:** Entra ID → 앱 등록 → 게이트웨이 앱 → **API 사용 권한** → 권한 추가 → **내 조직에서 사용하는 API**에서 대상 API → **위임된 권한**에서 scope 선택 → **<테넌트>에 대한 관리자 동의 허용**.

**CLI:**

```powershell
$gatewayClientId = '<gateway-client-id>'
$apiAppId = '<new-api-app-id>'
az ad sp show --id $apiAppId --query "oauth2PermissionScopes[].{id:id,value:value}" -o table
az ad app permission add --id $gatewayClientId --api $apiAppId --api-permissions '<scope-id>=Scope'
az ad app permission admin-consent --id $gatewayClientId
```

**확인:** `az ad app permission list-grants --id $gatewayClientId --query "[].scope" -o tsv`에 추가한 scope가 보입니다. 그다음 카탈로그 `scopes`는 같은 API 리소스로 지정합니다(`api://<new-api-app-id>/.default` 또는 동의한 개별 scope). 사용자 동의 방식 등 자세한 내용은 [클라이언트 앱 가이드 5장](client-app-gateway-token-guide.md#5-동의와-로그인-scope)을 참고하세요.

## 9. 활성화·비활성화·삭제와 접근 제어

| 작업 | 방법 | 결과 |
|---|---|---|
| 비활성화 | 앱 행 **편집** → **앱 활성화** 해제 → **변경 저장** | 정적·API 요청 404 `NOT_FOUND`, 홈 목록에서 숨김, 개발 세션 무효. Container App은 그대로 |
| 다시 활성화 | **앱 활성화** 선택 후 저장 | 즉시 다시 열림(개발 세션은 다시 페어링) |
| 앱 삭제 | 앱 행 **편집** → **삭제** → 확인 | 레코드 삭제, 해당 앱 개발 세션 모두 취소. Container App과 이미지는 삭제되지 않으므로 필요하면 `az containerapp delete`로 따로 정리 |
| API 삭제 | API 행 **편집** → **삭제** → 확인 | 이 API를 `apis`에 둔 앱의 호출은 404 `NOT_FOUND`. 참조하는 앱이 없는지 먼저 확인 |
| 멤버로 접근 제한 | **볼 수 있는 사용자**에서 **지정 멤버만** 선택, **앱 멤버**에 사용자 UPN 또는 개체 ID 추가 후 저장 | 멤버와 `Gateway.Admin`만 접근, 나머지 403 `APP_FORBIDDEN` |
| 멤버 제거 | **앱 멤버**에서 사용자를 빼고 저장 | 그 사용자의 개발 세션이 즉시 취소되고, `access: members`이면 접근도 거부 |

## 10. 개발 세션 관리

개발 세션은 개발자가 로컬 개발 서버를 게이트웨이와 페어링할 때 만들어집니다([로컬 개발 가이드](local-dev-pairing-guide.md)). 세션은 개발자 페이지(`/gw/dev`)에서 자기가 멤버인 개발 앱에 대해서만 볼 수 있습니다. 관리 화면에는 세션 표시가 없습니다.

1. `/gw/dev`에서 앱 행의 **편집**을 누르고 패널 맨 아래의 **개발 세션**을 펼칩니다.

   **확인:** 표에 사용자(UPN), 생성 시각, 만료 시각이 표시됩니다.

2. 모든 개발 세션을 끊으려면 **전체 취소**를 누릅니다.

   **확인:** 표가 비고, 개발자의 다음 API 요청에서 Vite plugin이 자격증명을 버리고 다시 페어링 화면으로 보냅니다.

관리자는 관리 API `GET`·`DELETE /gw/api/apps/{app}/dev-sessions`로 개발 앱과 운영 앱의 세션을 모두 조회·취소할 수 있습니다. 운영 앱의 세션은 화면에 표시하지 않습니다. 특정 사용자의 세션을 끊으려면 **앱 멤버**에서 그 사용자를 빼고 저장하고, 앱의 모든 세션을 끊으려면 앱을 비활성화하거나 관리 API `DELETE /gw/api/apps/{app}/dev-sessions`([12장](#12-관리-api-참조))를 씁니다. 개발 앱을 **등록**(승격)할 때도 그 앱의 개발 세션은 정리됩니다.

개발 세션은 유휴 2시간·절대 12시간 후 만료되며, 앱 비활성화·삭제, 멤버 제거, 개발자 로그아웃, 게이트웨이 재시작·재배포 때도 사라집니다. 페어링 권한은 앱의 `members` 또는 `Gateway.Admin`입니다.

## 11. 반영 시점과 재시작 없는 변경 확인

- 관리 화면(관리 API)으로 저장·삭제하면 게이트웨이 메모리 캐시에 **즉시** 반영됩니다(단일 replica).
- Table을 직접 고치거나 seed 스크립트를 쓰면 캐시 TTL(`REGISTRY_CACHE_TTL_SECONDS`, 기본 30초)이 지난 뒤 반영됩니다. TTL이 지난 첫 요청은 이전 캐시로 응답하고 백그라운드에서 다시 읽으므로, 한 번 더 요청해야 보일 수 있습니다.
- 저장소에 접근할 수 없으면 마지막 캐시로 계속 서비스합니다. 캐시가 없으면 503 `REGISTRY_UNAVAILABLE`입니다. `/healthz`의 `registry`가 `unavailable`이 됩니다.

재시작 없이 변경되는지 확인하는 절차(검증 환경에서 수행한 방법):

1. `todos` 행 **편집** → **앱 활성화** 해제 후 저장 → `https://<gateway-fqdn>/app/todos/` 새로고침.

   **확인:** 404 `{"code":"NOT_FOUND"}`.

2. **앱 활성화**를 선택해 저장하고 새로고침합니다.

   **확인:** Todos가 다시 열립니다.

3. **앱 추가**에서 **앱 ID**를 `todos-copy`로 지정하고, 현재 `todos`와 같은 **앱 주소**와 **연결할 API**를 입력해 저장합니다. `https://<gateway-fqdn>/app/todos-copy/`를 엽니다.

   **확인:** 요청이 todos upstream으로 전달됩니다. 이 nginx는 `/app/todos/` 아래만 제공하므로 **nginx의 404 HTML 페이지**가 보이면 성공입니다. 게이트웨이의 JSON 404(`{"code":"NOT_FOUND"}`)가 보이면 레지스트리에 반영되지 않은 것입니다. 홈 목록에도 `Todos`가 하나 더 보입니다.

4. `todos-copy` 행 **편집** → **삭제**로 정리합니다.
5. `az containerapp revision list -g <rg> -n <gateway-app> -o table`로 게이트웨이 revision을 확인합니다.

   **확인:** 위 작업 동안 새 revision이 생기지 않았습니다.

## 12. 관리 API 참조

관리 화면은 다음 API를 호출합니다(개발자 페이지용 `/gw/api/dev/*`는 [14장](#14-개발-앱과-승격)). 모두 `Gateway.Admin` 쿠키 세션이 필요하고(없으면 403 `ADMIN_REQUIRED`), 상태 변경 요청은 같은 출처에서만 허용됩니다(403 `ORIGIN_NOT_ALLOWED`). 본문은 `Content-Type: application/json`, 64KB 이하의 JSON 객체입니다. 개발 세션 헤더로는 호출할 수 없습니다.

| 메서드와 경로 | 동작 |
|---|---|
| `GET /gw/api/apps`, `GET /gw/api/apis` | 목록 |
| `GET /gw/api/apps/{app}`, `GET /gw/api/apis/{name}` | 한 건. 없으면 404 `NOT_FOUND` |
| `PUT /gw/api/apps/{app}`, `PUT /gw/api/apis/{name}` | 생성 또는 전체 교체. 성공 시 저장된 레코드. 기존 레코드는 `If-Match` 필요 |
| `DELETE /gw/api/apps/{app}`, `DELETE /gw/api/apis/{name}` | 삭제(204). `If-Match` 필요 |
| `POST /gw/api/apps/{app}/promote` | 개발 앱을 `live`로 승격. 본문 `{ access, members?, enabled? }`(`access` 필수), `If-Match` 필요. 알 수 없는 앱은 404 `NOT_FOUND`, 이미 `live`면 409 `ALREADY_LIVE`(`If-Match` 검사보다 먼저) |
| `GET /gw/api/apps/{app}/dev-sessions` | 개발 세션 목록 `[{ username, createdAt, expiresAt }]` |
| `DELETE /gw/api/apps/{app}/dev-sessions` | 개발 세션 전체 취소(204) |

**동시성(ETag):** 목록 응답은 레코드마다 JSON `etag` 필드를 담고, 한 건 `GET`·`PUT`·`POST`·승격 응답은 `etag` 필드와 `ETag` 헤더를 모두 줍니다(저장 데이터에는 들어가지 않음). 기존 레코드의 `PUT`·`DELETE`·승격은 읽은 `etag`를 `If-Match` 헤더로 보내야 하고, 없으면 428 `PRECONDITION_REQUIRED`, 그 사이 다른 변경이 있었으면 412 `RECORD_MODIFIED`입니다(최신 값을 다시 읽어 재시도). 새 레코드 생성은 원자적이며 같은 이름이 있으면 409 `APP_EXISTS`·`API_EXISTS`입니다. 존재하지 않는 이름에 `If-Match`를 붙여 `PUT`해도 412입니다. 관리 화면은 이 헤더를 자동으로 보냅니다.

변경마다 게이트웨이 로그에 `{"audit":"registry","actor":"<UPN>","action":"put-app","target":"<app>"}` 형식의 감사 로그 한 줄이 남습니다.

## 13. 문제 해결

| 증상 | 원인과 조치 |
|---|---|
| `/gw/admin`이 403 `{"code":"ADMIN_REQUIRED"}` | `Gateway.Admin` 할당이 없거나 할당 전에 로그인한 세션입니다. 할당 후 로그아웃·재로그인 |
| 편집 패널 `400 INVALID_APP (<필드>)` 또는 `400 INVALID_API (<필드>)` | 괄호의 필드가 [6장](#6-필드-참조) 규칙에 맞지 않습니다. `staticUpstream`이면 접미사·https·경로 여부를 확인 |
| 412 `RECORD_MODIFIED` / 428 `PRECONDITION_REQUIRED` | 다른 사용자가 먼저 바꿨거나(412) `If-Match`가 없습니다(428). 목록을 새로고침해 최신 `etag`로 다시 시도 |
| 409 `APP_EXISTS` / `API_EXISTS` | 같은 이름이 이미 있습니다. 다른 이름을 쓰거나 기존 레코드를 편집 |
| 개발자 페이지 403 `DEVELOPER_REQUIRED` | `Gateway.Developer`(또는 `Gateway.Admin`) 할당이 없거나 할당 전에 로그인한 세션입니다. 할당 후 재로그인 |
| 본인 제외 저장 시 400 `MEMBER_REQUIRED` | 개발자는 자기 앱의 `members`에서 본인을 뺄 수 없습니다(관리자는 예외) |
| 관리 API `400 NAME_MISMATCH` | JSON 본문의 `app`/`name`과 URL 경로의 이름을 일치시킵니다 |
| 상단 `403 ORIGIN_NOT_ALLOWED` | 게이트웨이 공개 주소(`GATEWAY_PUBLIC_ORIGIN`)가 아닌 다른 주소로 관리 화면을 열었습니다. 계속되면 게이트웨이 이미지가 커밋 `4c40157` 이전인지 확인 |
| 상단 `503 REGISTRY_UNAVAILABLE` | 게이트웨이가 Table Storage에 접근하지 못합니다. private endpoint·DNS, 게이트웨이 ID의 `Storage Table Data Contributor`를 확인([배포 가이드 9장](app-deployment-guide.md#9-문제-해결)) |
| 앱 정적 요청 503 `APP_NOT_DEPLOYED` | `staticUpstream`이 `null`입니다. 배포 후 internal 주소를 입력 |
| 앱 API 403 `API_NOT_ALLOWED` | 앱의 `apis`에 해당 API 이름이 없습니다 |
| 앱 API 404 `NOT_FOUND` | API 카탈로그에 그 이름이 없습니다 |
| 앱 API 403 `CONSENT_REQUIRED` | 게이트웨이 앱 등록에 위임 권한·관리자 동의가 없거나 `scopes`가 다릅니다([8장](#8-새-api의-entra-위임-권한과-동의)) |
| 앱 403 `APP_FORBIDDEN` | `access: members`인데 사용자가 `members`에 없습니다 |
| 앱 502 `UPSTREAM_UNAVAILABLE` | upstream에 연결할 수 없습니다. internal 앱이 실행 중인지, API 호스트가 맞는지 확인 |
| 저장했는데 다른 화면에 안 보임 | 직접 Table을 고친 경우 TTL(30초) 후, 한 번 더 요청하면 보입니다 |

## 14. 개발 앱과 승격

`Gateway.Developer` 역할(할당 절차는 [infra/README.md 4장](../infra/README.md#4-entra-작업운영자-수동), 할당 후 재로그인 필요)을 가진 개발자는 `/gw/dev`에서 직접 앱을 등록합니다. `Gateway.Admin`도 개발자로 취급됩니다. 이 화면에서는 앱 ID, 표시 이름, 설명, 연결할 API(이름만 선택), 앱 주소, 멤버를 입력합니다.

- 서버가 개발자가 만들거나 수정한 앱을 `stage: dev`, `enabled: true`, `access: members`로 강제합니다. 만든 사람은 `members`에 자동 추가되며, 본인을 빼면 400 `MEMBER_REQUIRED`입니다(관리자는 예외).
- 개발자는 자기가 멤버인 개발 앱만 보고 수정·삭제합니다. 다른 사람의 앱이나 `live` 앱은 404 `NOT_FOUND`입니다.
- 개발 앱은 홈에 나오지 않고 멤버와 관리자만 열 수 있습니다. 앱 ID는 생성 후 바꿀 수 없습니다.

| 메서드와 경로 | 동작 |
|---|---|
| `GET /gw/api/dev/apps`, `POST /gw/api/dev/apps` | 내 개발 앱 목록 / 생성(201, 같은 ID면 409 `APP_EXISTS`) |
| `GET`·`PUT`·`DELETE /gw/api/dev/apps/{app}` | 한 건 / 교체 / 삭제(204). `PUT`·`DELETE`는 `If-Match` 필요 |
| `GET`·`DELETE /gw/api/dev/apps/{app}/dev-sessions` | 내 개발 앱의 개발 세션 목록(`[{ username, createdAt, expiresAt }]`) / 전체 취소(204) |
| `GET /gw/api/dev/apis` | API 이름 목록(`[{ name }]`, 주소·scope는 노출하지 않음) |

권한이 없으면 403 `DEVELOPER_REQUIRED`입니다. 감사 action은 `create-dev-app`, `put-dev-app`, `delete-dev-app`, `revoke-dev-sessions`, `promote-app`입니다.

**등록(승격):** 관리자가 `/gw/admin`의 **앱(개발)** 탭에서 앱을 검토하고 **등록**(운영 전환) 버튼을 누르면 **앱 등록** 대화상자에서 `access`(`all`/`members`)만 정하고, 저장하면 `stage: live`로 바뀝니다(`POST /gw/api/apps/{app}/promote`). 대화상자는 `members`와 `enabled`를 바꾸지 않아 기존 멤버가 유지되고 `enabled`는 `true`가 됩니다. API 본문은 `{ access, members?, enabled? }`이고 `access`는 필수입니다. 처리 순서는 알 수 없는 앱 404 `NOT_FOUND` → 이미 `live`면 409 `ALREADY_LIVE` → `If-Match` 없음(또는 `*`)이면 428 `PRECONDITION_REQUIRED` → `access` 누락 400 `INVALID_APP`(field `access`) → 나머지 검증 400 순이므로, `live` 앱은 `If-Match`가 없어도 428이 아니라 409입니다. 승격된 앱은 개발자 페이지에서 사라지고 홈 목록에 나타나며, 이후 수정은 관리자가 합니다. 앱의 `members`는 그대로라 멤버는 로컬 개발 페어링을 계속 할 수 있습니다.

> **주의:** 개발 앱의 JavaScript도 게이트웨이와 같은 출처에서 실행됩니다. 관리자가 개발 앱을 열면 그 코드가 관리자의 쿠키 세션으로 관리 API를 호출할 수 있으므로, 신뢰할 수 없는 개발 앱은 열지 말고 검토 후에만 승격하세요. 또한 개발자는 `members`에 임의의 UPN을 추가할 수 있어(그 사람이 앱을 열면 미검토 코드가 그 사람의 세션으로 실행되고 다른 앱의 `/app/<other>/api/*`를 호출할 수 있음) `staticUpstream`도 upstream 접미사 규칙이 허용하는 어떤 내부 호스트로든 지정할 수 있으므로, `Gateway.Developer`는 신뢰할 수 있는 개발자에게만 부여하세요. `If-Match: *`는 조건으로 인정되지 않아 428입니다. 파일 저장소의 원자적 생성·etag는 단일 프로세스에서만 유효하고, 시드 스크립트(`putApp`)는 `stage`가 없는 시드 레코드를 `stage: live`로 쓰므로 현재 개발 앱인 ID를 시드하면 승격됩니다([gateway/README.md 신뢰 경계](../gateway/README.md#신뢰-경계)).
