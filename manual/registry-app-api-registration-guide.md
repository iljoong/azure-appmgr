# 레지스트리 API·앱 등록 가이드

게이트웨이는 **레지스트리**(앱 목록과 API 카탈로그)를 보고 `/app/{app}/...` 요청을 어디로 보낼지 정합니다. 레지스트리는 Azure Table Storage(테이블 `apps`, `apis`)에 있고, 관리 화면 `/gw/admin`에서 바꾸면 **게이트웨이를 재시작하거나 다시 배포하지 않고** 반영됩니다. 이 문서는 관리 화면으로 API와 앱을 등록·수정·삭제하는 절차, JSON 필드 규칙, 새 앱을 처음부터 추가하는 전체 흐름, 개발 세션 관리를 설명합니다.

- 관련 문서: [매뉴얼 목차](README.md), [클라이언트 앱 개발 가이드](client-app-development-guide.md), [Azure 배포 가이드](app-deployment-guide.md)
- 기준 코드: `gateway/src/registry/validate.mjs`(입력 검증), `gateway/src/registry/registry.mjs`(캐시·접근 규칙), `gateway/src/admin.mjs`·`gateway/src/developer.mjs`(관리·개발자 API), `gateway/public/admin.js`(화면)

## 1. 레지스트리 개념

```text
브라우저 ─▶ 게이트웨이 /app/<app>/...                     ─▶ 앱의 staticUpstream (nginx, 토큰 없음)
           게이트웨이 /app/<app>/api/<api>/v1/items       ─▶ 앱의 apis에 <api>가 있는지 확인
                                                          ─▶ 해당 API upstream + /v1/items (Bearer, API scopes)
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
| API의 Entra 앱 ID와 호스트(연결하는 경우만) | API 팀에서 받습니다. 예: `api://<api-app-id>/.default`, `https://<api-host>` |
| API 위임 권한과 필요한 동의(연결하는 경우만) | 새 API이면 [8장](#8-새-api의-entra-위임-권한과-동의)을 먼저 수행 |
| 앱이 Container App(internal)으로 배포되어 있음 | `https://<app>.internal.<defaultDomain>`. 아직 배포 전이면 `staticUpstream`을 `null`로 두고 등록할 수 있습니다(로컬 개발만 가능) |

`Gateway.Admin` 할당 방법은 [배포 가이드 4.1](app-deployment-guide.md#41-entra-게이트웨이-앱-등록)과 [Entra 앱 등록과 역할](../infra/README.md#entra-앱-등록과-역할)을 참고하세요.

## 3. 관리 화면 구성

브라우저에서 `https://<gateway-fqdn>/gw/admin`을 엽니다(로그인하지 않았으면 로그인 후 돌아옵니다). 홈(`/`) 상단의 **관리자** 링크로도 열 수 있습니다.

| 영역 | 내용과 버튼 |
|---|---|
| **앱** 표 | 개발·운영 앱을 함께 표시합니다. 이름·ID·설명 검색과 배포 방식·활성 상태 필터를 적용하면 **전체 / 운영 / 개발** 건수가 바뀝니다. 단계를 누르면 해당 앱만 표시합니다. |
| **배포 방식과 상태** | 직접 배포는 일반 앱, 자동 배포는 관리 앱입니다. **운영 중**은 PROD가 있다는 뜻이며 사용 가능 여부는 **사용 상태**에서 확인합니다. **STAGE 이전 버전**은 STAGE가 이전 PROD와 같다는 뜻입니다. **STAGE 변경 있음**은 PROD와 다른 버전이므로 승인 전에 리비전을 확인합니다. |
| **작업** | 아이콘 위에 포인터를 놓으면 작업명이 표시됩니다. 직접 배포 개발 앱은 **등록**, 자동 배포 앱은 **승인**(체크), **롤백**(되돌리기 화살표), **리비전**(분기)을 사용합니다. 권한과 대상 리비전에 따라 작업이 제한됩니다. |
| **API 카탈로그** 표 | API 이름, 주소, 인증 범위 |
| **편집 패널** | **편집**을 누르면 해당 행 아래에서 접근 권한, 연결된 API, 앱 주소를 확인할 수 있습니다. **API 추가**를 누르면 카탈로그 맨 위에 폼이 펼쳐집니다. **기본 정보** 앞에서 앱 아이콘의 모양과 색상을 선택하면 같은 줄 왼쪽의 미리보기가 바뀝니다. **접기** 또는 **닫기**로 폼을 닫습니다. |
| **개발 세션** | 관리 화면에는 없습니다. 개발자 페이지(`/gw/dev`)의 편집 패널에서 확인합니다([10장](#10-개발-세션-관리)). |

기존 레코드의 ID는 편집할 수 없습니다(앱 ID·API 이름은 생성 후 불변이며, 본문 이름이 경로와 다르면 400 `NAME_MISMATCH`). **변경 저장**을 누르면 현재 폼 값이 관리 API로 전송됩니다. 오류가 나면 패널에 HTTP 상태, 오류 코드, 문제 필드(예: `400 INVALID_APP (staticUpstream)`)가 표시되며 입력값은 남아 있습니다.

## 4. API 등록

백엔드 API가 필요한 앱만 이 단계를 수행합니다. 기본 스타터는 API를 사용하지 않습니다.

1. **API 카탈로그** → **API 추가**를 누릅니다.
2. 편집 패널에 아래 값을 입력합니다. 개발용 API 주소가 따로 없으면 비워둡니다.

   | API 이름 | API 주소 | 인증 범위 (scope) |
   |---|---|---|
   | `inventory`(예시) | `https://<inventory-api-host>` | `api://<api-app-id>/.default` |

3. 사용자 위임 토큰을 쓰는 일반 API는 **인증 방식**을 `로그인 사용자 위임`으로 두고 **허용 작업**을 비웁니다(전체 허용). 관리 ID로 호출할 API는 [관리 ID 인증 API](#81-관리-id-인증-api)를 따릅니다.
4. API마다 **변경 저장**을 누릅니다. API 이름은 앱 경로의 `{api}` 부분(`/app/{app}/api/inventory/...`)이 됩니다.

   **확인:** **API 카탈로그**에 새 항목이 나타납니다.

## 5. 앱 등록

1. 관리자도 웹에서 새 앱을 만들 때는 개발자 화면(`/gw/dev`)에서 **앱 추가**를 누릅니다.
2. 편집 패널에 `app.config.json`과 일치하는 앱 ID를 입력합니다. 개발 앱은 멤버와 관리자만 열 수 있습니다. **앱 멤버**의 **+** 버튼으로 디렉터리 사용자를 검색·선택하고, UPN 라인의 **×**로 제거합니다. 디렉터리에 없는 새 사용자는 관리자가 [멤버 디렉터리](registry-member-migration.md#신규-멤버-디렉터리-관리)에 먼저 등록해야 합니다. 앱 폼에는 OID나 임의 UPN을 직접 입력하지 않습니다.

   | 앱 ID | 표시 이름 | 앱 설명 | 연결할 API | 앱 주소 |
   |---|---|---|---|---|
   | `starter`(예시) | Starter 앱 | 스타터 확인용 앱 | 없음 | 배포 전 비움, 배포 후 `https://<actual-fqdn>` |

3. **변경 저장**을 누릅니다. 앱 ID `starter`는 공개 경로 `/app/starter/`에 사용됩니다.

   **확인:** 개발자 목록의 **배포 방식**에서 직접 배포와 자동 배포를 구분합니다. 앱 주소는 **작업 → 편집**에서, 관리 앱 리비전은 **작업 → 리비전**(분기 아이콘)에서 확인합니다. 운영 공개는 [관리자 등록(위쪽 화살표) 또는 승인(체크)](#14-개발-앱과-승격) 후에 이루어집니다.

4. 배포 후 `https://<gateway-fqdn>/app/starter/`를 열어 프로필과 카운터를 확인합니다. 배포 전에는 로컬 페어링을 사용합니다(게이트웨이 정적 경로는 503 `APP_NOT_DEPLOYED`).

## 6. 필드 참조

### 6.1 이름 규칙(앱·API 공통)

- 정규식 `^[a-z0-9][a-z0-9-]{1,30}$`: 소문자·숫자·하이픈, 2~31자, 첫 글자는 소문자나 숫자.
- 앱 이름으로 `auth`, `dev`, `gw`, `api`, `app`, `healthz`는 쓸 수 없습니다(예약어).
- 새 앱 이름에는 `-stage` 접미사를 쓰지 않습니다. 기존 실명 앱은 유지하고 별칭과 충돌하면 이관을 중단합니다.

### 6.2 앱 레코드

| 필드 | 형식 | 기본값 | 규칙과 의미 |
|---|---|---|---|
| `app` | 문자열 | 앱 ID 입력값 | 6.1 규칙. 관리 API 본문에 넣으면 URL 경로의 앱 ID와 같아야 함 |
| `displayName` | 비어 있지 않은 문자열 | 앱 이름 | 홈 목록, 페어링 승인 화면에 표시 |
| `description` | 문자열 또는 `null` | `""` | 선택 필드. 값이 있으면 홈 목록, 관리 화면, 페어링 승인 화면에 표시 |
| `icon` | 모양 키 | `"auto"` | 홈 카드 SVG 모양. `grid`, `dashboard`, `todos`, `sample`, `folder`, `document`, `database`, `calendar`, `people`, `chat`, `monitor`, `shield`, `globe`, `spark`, `box` 또는 `auto` |
| `iconColor` | 색상 키 | `"auto"` | 홈 카드 아이콘 색상. `purple`, `blue`, `green`, `amber`, `rose`, `slate` 또는 `auto` |
| `enabled` | `true`/`false` | `true` | `false`이면 정적·API 요청 모두 404 `NOT_FOUND`, 홈 목록에서 숨김, 해당 앱 개발 세션 무효 |
| `access` | `"all"` 또는 `"members"` | `"all"` | `all`: 로그인한 모든 사용자. `members`: `members`의 사용자와 `Gateway.Admin`만(그 외 403 `APP_FORBIDDEN`) |
| `members` | HTTP 입력: UPN 문자열 배열 | `[]` | 저장소는 검증한 `{oid, upn}` 쌍, OID 전용 항목, 기존 문자열을 함께 지원합니다. 화면에는 UPN만 표시합니다. 기존 UPN 문자열의 OID 연결은 [별도 운영 절차](registry-member-migration.md)를 따릅니다. |
| `apis` | 문자열 배열 | `[]` | 이 앱이 호출할 수 있는 API 이름. 목록에 없는 API 경로는 403 `API_NOT_ALLOWED` |
| `staticUpstream` | URL 문자열 또는 `null` | `null` | 정적 파일 주소. `null`이면 정적 요청은 503 `APP_NOT_DEPLOYED`(로컬 페어링의 API 호출은 동작). 아래 규칙 참고 |
| `stage` | `"dev"` 또는 `"live"` | `"live"` | `dev`는 개발자가 만든 앱입니다. 홈에 나오지 않고 `access`와 관계없이 멤버와 `Gateway.Admin`만 열 수 있습니다. 관리자가 승격하면 `live`가 됩니다([14장](#14-개발-앱과-승격)) |
| `updatedAt`, `updatedBy` | 읽기 전용 | 저장 시각, 변경한 사용자 | 저장할 때 게이트웨이가 덮어씀 |

모양과 색상은 독립적으로 설정합니다. `auto`는 앱 ID가 `dashboard`면 차트·파랑, `todos`면 체크리스트·초록, `sample`이면 플라스크·황갈색, 그 외에는 격자·보라를 사용합니다. 기존 앱 업데이트에서 필드를 생략하면 저장된 선택을 유지합니다. 선택을 지우려면 해당 필드를 `auto`로 지정하세요.

`staticUpstream` 규칙:

- 경로, query, fragment, 사용자 정보가 없는 origin이어야 합니다. `https://<app>.internal.<defaultDomain>`처럼 쓰고 끝의 `/`는 있어도 됩니다.
- Azure 게이트웨이는 `GATEWAY_STATIC_UPSTREAM_SUFFIX`(기본 `.internal.<defaultDomain>`, `infra/gateway.bicep`)로 끝나는 호스트의 `https`만 허용합니다. 다른 호스트는 `400 INVALID_APP (staticUpstream)`입니다.
- 접미사를 설정하지 않은 로컬 게이트웨이는 loopback `http`(`http://localhost:<port>` 등)만 허용합니다.
- 게이트웨이는 `/app/{app}` 접두사를 **유지**한 채 전달하므로 앱 이미지는 `/app/{app}/` 아래에서 파일을 제공해야 합니다([클라이언트 앱 계약](client-app-development-guide.md#앱-계약)).

그 밖의 필드는 저장할 때 버려집니다.

### 6.3 API 레코드

| 필드 | 형식 | 기본값 | 규칙과 의미 |
|---|---|---|---|
| `name` | 문자열 | 이름 칸 값 | 6.1 규칙(예약어 제한 없음). 앱 경로 `/app/{app}/api/{name}/...` |
| `upstream` | URL 문자열 | 필수 | `https` 또는 loopback `http`. query·fragment·사용자 정보 금지. 경로를 넣으면 요청 경로 앞에 붙습니다(`https://h/base` + `/v1/items` → `https://h/base/v1/items`) |
| `devUpstream` | URL 문자열 또는 `null` | `null` | 개발 세션(로컬 페어링) 요청만 이 주소로 보냅니다. `null`이면 개발 세션도 `upstream`(운영 API)을 사용 |
| `scopes` | 문자열 배열 | 필수 | 비어 있지 않고 공백 없는 scope. 한 API 리소스의 위임 scope. 예: `api://<api-app-id>/.default` 또는 `api://<api-app-id>/Todos.ReadWrite`. `/.default`와 개별 scope를 섞지 않습니다. `auth`가 `managed-identity`이면 관리 ID 토큰의 리소스 scope(예: Foundry `https://ai.azure.com/.default`) |
| `auth` | `user` 또는 `managed-identity` | `user` | `user`(또는 생략)는 로그인한 사용자의 위임 토큰을 씁니다(기존 동작). `managed-identity`는 게이트웨이 관리 ID 토큰을 씁니다. 사용자 세션·앱 권한·`apis` 검사는 두 모드 모두 동일합니다([8.1](#81-관리-id-인증-api)) |
| `operations` | 문자열 배열 또는 `null` | `null` | `null`(또는 생략)이면 모든 메서드·경로를 허용합니다(기존 동작). 배열이면 `"<METHOD> <경로>"`(예: `"POST /responses"`)와 정확히 일치하는 요청만 허용하고 나머지는 403 `OPERATION_NOT_ALLOWED`입니다. 메서드는 `GET`·`POST`·`PUT`·`PATCH`·`DELETE`, 경로는 `/app/{app}/api/{api}` 뒤의 경로(쿼리 제외)입니다. 빈 배열은 거부됩니다. 관리 화면에서는 한 줄에 하나씩 입력하고, 비우면 전체 허용입니다 |
| `allowDevAttach` | 불리언 | `false` | 허용 작업을 명시한 관리 ID API에만 켤 수 있습니다. `true`이면 개발자가 본인이 멤버인 개발 앱에 이 API를 연결할 수 있습니다. |

게이트웨이는 요청 경로에서 `/app/{app}/api/{api}`를 떼고 나머지(`/v1/items` 등)를 `upstream` 뒤에 붙여 `Authorization: Bearer <scopes로 받은 토큰>`과 함께 보냅니다. 브라우저가 보낸 `Authorization`·`api-key`·쿠키는 전달하지 않습니다. 요청 본문은 1 MiB까지이며, `text/event-stream` 응답은 헤더를 즉시 보내고 스트리밍합니다.

## 7. 새 앱을 처음부터 추가하기

아래는 게이트웨이 Bicep 재배포나 재시작 없이 직접 배포 앱 `<app>`을 서비스하는 흐름입니다. 관리 앱은 1~2단계 후 [STAGE 배포와 관리자 승인](#14-개발-앱과-승격)을 따르며 앱 주소를 수동으로 갱신하지 않습니다.

1. [스타터 설정과 앱 등록](client-app-development-guide.md#앱-준비와-등록)을 따릅니다. [개발자 화면의 앱 등록](#5-앱-등록)과 [개발 앱과 승격](#14-개발-앱과-승격)을 참고하세요. 배포 전 `staticUpstream`은 비워 둘 수 있습니다.
2. API가 필요한 경우에만 [위임 권한과 동의](#8-새-api의-entra-위임-권한과-동의)를 준비하고 [카탈로그에 등록](#4-api-등록)합니다.
3. [로컬 페어링](client-app-development-guide.md#스타터로-페어링하기)으로 확인한 뒤 [Azure에 배포하고 앱 주소를 갱신](app-deployment-guide.md#7-새-앱-배포)합니다.
4. `https://<gateway-fqdn>/app/<app>/`을 엽니다. 운영 전환이 필요하면 [개발 앱을 승격](#14-개발-앱과-승격)합니다. 같은 게이트웨이 인스턴스에서는 저장한 변경이 즉시 적용됩니다.

   ```powershell
   az containerapp revision list -g '<rg>' -n '<gateway-app>' --query "[].{name:name,created:properties.createdTime,traffic:properties.trafficWeight}" -o table
   ```

   **확인:** 앱이 열리고, 게이트웨이 revision 목록에 새 revision이 생기지 않았습니다.

## 8. 새 API의 Entra 위임 권한과 동의

게이트웨이는 자신의 Entra 앱 등록(confidential client)으로 사용자 대신 API 토큰을 받습니다. API를 카탈로그에 넣기 전에 앱 UI나 대상 API 앱이 아니라 **게이트웨이 앱 등록**에 대상 API의 **위임된 권한**을 추가합니다. API 호출에 필요한 동의가 없으면 403 `CONSENT_REQUIRED`가 반환됩니다.

- **조직 동의(권장):** Entra ID → 앱 등록 → 게이트웨이 앱 → **API 사용 권한** → 권한 추가 → **내 조직에서 사용하는 API**에서 대상을 선택하고 **위임된 권한**을 추가합니다. 권한 있는 관리자가 승인할 권한을 확인한 뒤 **<테넌트>에 대한 관리자 동의 허용**을 선택합니다. [Microsoft Learn](https://learn.microsoft.com/entra/identity/enterprise-apps/grant-admin-consent)
- **개인 동의:** 정책과 권한 유형이 허용할 때는 별도로 사용자 동의를 받거나 관리자가 특정 사용자를 대신해 동의합니다. 일반 게이트웨이 로그인은 `openid profile offline_access`만 요청하므로 재로그인만으로 API 동의가 생기지는 않습니다. [Microsoft Learn](https://learn.microsoft.com/entra/identity/enterprise-apps/grant-consent-single-user)
- 앱 로그인 대상 제한은 별도 설정입니다. **엔터프라이즈 애플리케이션 → 게이트웨이 → 속성 → 할당 필요**와 **사용자 및 그룹**을 확인합니다.

**CLI로 조직 동의:**

```powershell
$gatewayClientId = '<gateway-client-id>'
$apiAppId = '<new-api-app-id>'
az ad sp show --id $apiAppId --query "oauth2PermissionScopes[].{id:id,value:value}" -o table
az ad app permission add --id $gatewayClientId --api $apiAppId --api-permissions '<scope-id>=Scope'
az ad app permission admin-consent --id $gatewayClientId
```

**확인:** `az ad app permission list-grants --id $gatewayClientId --query "[].scope" -o tsv`에 추가한 scope가 보입니다. 카탈로그 `scopes`에는 같은 API 리소스의 `api://<new-api-app-id>/.default` 또는 동의한 개별 scope를 지정합니다. `/.default`와 개별 scope는 섞지 않습니다.

### 8.1 관리 ID 인증 API

Azure OpenAI(Foundry)처럼 사용자 위임 권한 대신 게이트웨이 신원으로 호출할 API는 `auth: managed-identity`로 등록합니다. 위임 권한·동의는 필요 없고, 대신 게이트웨이 사용자 할당 관리 ID(`AZURE_CLIENT_ID`)에 대상 리소스의 데이터 평면 역할을 부여합니다. 사용자 로그인, 앱 `access`·`members`, 앱 `apis` 검사는 그대로 적용됩니다. 업스트림에는 사용자 신원이 전달되지 않으므로 `operations`로 허용 작업을 좁힙니다.

관리 ID를 개발 앱이 공유해도 되는 경우, 관리자가 `/gw/admin`의 **API 카탈로그** 탭에서 허용 작업을 입력하고 **개발 앱 연결 허용**을 켭니다. 그러면 개발자가 `/gw/dev` 또는 `gwctl`로 본인의 개발 앱에 연결할 수 있습니다. 허용하지 않은 API를 새로 연결하면 403 `API_REQUIRES_ADMIN`입니다. 설정을 꺼도 기존 연결은 유지되며, 사용까지 중단하려면 해당 앱의 `apis`에서 제거합니다. 앱에서 호출하는 방법은 [스타터 앱에서 OpenAI API 사용하기](openai-api-client-guide.md)를 참고하세요.

```powershell
$principalId = az identity show -g '<rg>' -n '<gateway-identity>' --query principalId -o tsv
$foundryId = az cognitiveservices account show -g '<foundry-rg>' -n '<foundry-resource>' --query id -o tsv
az role assignment create --assignee-object-id $principalId --assignee-principal-type ServicePrincipal --role 'Foundry User' --scope $foundryId
```

Foundry 예시 레코드:

```json
{
  "name": "openai",
  "upstream": "https://<foundry-resource>.services.ai.azure.com/openai/v1",
  "devUpstream": null,
  "scopes": ["https://ai.azure.com/.default"],
  "auth": "managed-identity",
  "operations": ["POST /responses"],
  "allowDevAttach": true
}
```

**확인:** 앱에서 `POST api/openai/responses`가 응답하고, 목록에 없는 경로(예: `GET api/openai/models`)는 403 `OPERATION_NOT_ALLOWED`입니다. 토큰 취득에 실패하면 502 `UPSTREAM_AUTH_UNAVAILABLE`이며 게이트웨이 로그에 원인 오류 이름이 남습니다. 역할 할당은 반영까지 몇 분 걸릴 수 있고, Foundry가 private endpoint만 허용하면 게이트웨이 VNet에서 DNS가 해석되는지 확인합니다.

**Foundry를 사용자 위임(`auth: user`)으로 쓰는 경우:** 관리 ID 역할 대신 [8장](#8-새-api의-entra-위임-권한과-동의) 절차로 게이트웨이 앱 등록에 `https://ai.azure.com` 리소스(**Azure Machine Learning Services**, appId `18a66f5f-dbdf-4c17-9dd7-1634712a9cbe`)의 위임 권한 `user_impersonation`을 추가하고 동의합니다. 없으면 403 `CONSENT_REQUIRED`입니다. 호출하는 각 사용자에게 Foundry 리소스의 `Foundry User` 역할도 필요합니다. `admin-consent`가 반영되지 않으면 `az ad app permission grant --id <gateway-client-id> --api 18a66f5f-dbdf-4c17-9dd7-1634712a9cbe --scope user_impersonation`으로 부여합니다.

## 9. 활성화·비활성화·삭제와 접근 제어

| 작업 | 방법 | 결과 |
|---|---|---|
| 비활성화 | 앱 행 **편집** → **앱 활성화** 해제 → **변경 저장** | 정적·API 요청 404 `NOT_FOUND`, 홈 목록에서 숨김, 개발 세션 무효. Container App은 그대로 |
| 다시 활성화 | **앱 활성화** 선택 후 저장 | 즉시 다시 열림(개발 세션은 다시 페어링) |
| 일반 앱 삭제 | 앱 행 **편집** → **삭제** → 확인 | 레코드 삭제, 해당 앱 개발 세션 취소. Container App과 이미지는 유지 |
| 관리 앱 삭제 | 관리자 **편집** → **삭제** → 전체 삭제 확인 | [고정 ACA·모든 리비전·두 경로·앱 행 삭제](gateway-worker-guide.md#관리-앱-삭제와-복구). ACR 이미지는 유지 |
| API 삭제 | API 행 **편집** → **삭제** → 확인 | 이 API를 `apis`에 둔 앱의 호출은 404 `NOT_FOUND`. 참조하는 앱이 없는지 먼저 확인 |
| 멤버로 접근 제한 | **볼 수 있는 사용자**에서 **지정 멤버만** 선택, **앱 멤버 +**로 디렉터리 사용자 선택 후 저장 | 멤버와 `Gateway.Admin`만 접근, 나머지 403 `APP_FORBIDDEN` |
| 멤버 제거 | UPN 라인의 **×**를 누르고 앱 저장 | 별도 관리자 권한이 없다면 개발 세션이 취소되며, 개발 앱 또는 `access: members` 앱에는 접근할 수 없음 |

## 10. 개발 세션 관리

개발 세션은 개발자가 [로컬 개발 서버를 게이트웨이와 페어링](client-app-development-guide.md#스타터로-페어링하기)할 때 만들어집니다. 개발자는 개발자 페이지(`/gw/dev`)에서 자기가 멤버인 개발 앱의 세션을 볼 수 있습니다. 관리 화면에는 세션 표시가 없습니다.

1. `/gw/dev`에서 앱 행의 **편집**을 누르고 패널 맨 아래의 **개발 세션**을 펼칩니다.

   **확인:** 표에 사용자(UPN), 생성 시각, 만료 시각이 표시됩니다.

2. 모든 개발 세션을 끊으려면 **전체 취소**를 누릅니다.

   **확인:** 표가 비고, 개발자의 다음 API 요청에서 Vite plugin이 자격증명을 버리고 다시 페어링 화면으로 보냅니다.

관리자는 `GET`·`DELETE /gw/api/apps/{app}/dev-sessions`로 개발 앱과 운영 앱의 세션을 조회·취소할 수 있습니다([12장](#12-관리-api-참조)). 운영 앱의 세션은 화면에 표시하지 않습니다. 멤버를 제거하면 그 결과 개발 권한을 잃은 사용자의 세션이 취소됩니다. 승격도 같은 규칙을 적용하므로 권한을 유지한 멤버의 기존 세션은 남습니다.

세션 만료 및 무효화 조건은 [개발 세션 수명과 취소](client-app-development-guide.md#개발-세션-수명과-취소)를 참고하세요.

## 11. 반영 시점과 재시작 없는 변경 확인

- 관리 화면(관리 API)으로 저장·삭제하면 게이트웨이 메모리 캐시에 **즉시** 반영됩니다(단일 replica).
- Table을 직접 고치거나 seed 스크립트를 쓰면 캐시 TTL(`REGISTRY_CACHE_TTL_SECONDS`, 기본 30초)이 지난 뒤 반영됩니다. TTL이 지난 첫 요청은 이전 캐시로 응답하고 백그라운드에서 다시 읽으므로, 한 번 더 요청해야 보일 수 있습니다.
- 저장소에 접근할 수 없으면 마지막 캐시로 계속 서비스합니다. 캐시가 없으면 503 `REGISTRY_UNAVAILABLE`입니다. `/healthz`의 `registry`가 `unavailable`이 됩니다.

테스트용으로 배포한 앱의 **앱 활성화**를 해제하고 저장한 뒤, 로그인 상태에서 `/app/<app>/`를 다시 열어 404 `NOT_FOUND`를 확인합니다. 다시 활성화하면 앱이 열려야 합니다. `az containerapp revision list -g <rg> -n <gateway-app> -o table`로 전후를 비교하면 레지스트리만 변경했을 때 새 게이트웨이 revision이 생기지 않는지 확인할 수 있습니다.

## 12. 관리 API 참조

관리 화면은 다음 API를 호출합니다(개발자 페이지용 `/gw/api/dev/*`는 [14장](#14-개발-앱과-승격)). 로그인하지 않으면 탐색 요청은 302, 그 외에는 401 `AUTH_REQUIRED`이며, 로그인했지만 `Gateway.Admin` 역할이 없으면 403 `ADMIN_REQUIRED`입니다. 상태 변경 요청은 같은 출처에서만 허용됩니다(403 `ORIGIN_NOT_ALLOWED`). 본문이 필요한 요청은 `Content-Type: application/json`으로 64 KiB 이하의 JSON 객체를 보냅니다. 개발 세션 헤더로는 호출할 수 없습니다.

| 메서드와 경로 | 동작 |
|---|---|
| `GET /gw/api/apps`, `GET /gw/api/apis` | 목록 |
| `GET /gw/api/apps/{app}`, `GET /gw/api/apis/{name}` | 한 건. 없으면 404 `NOT_FOUND` |
| `PUT /gw/api/apps/{app}`, `PUT /gw/api/apis/{name}` | 생성 또는 전체 교체. 성공 시 저장된 레코드. 기존 레코드는 `If-Match` 필요. 관리자 `PUT`으로 새로 만든 앱은 `live`, 기존 앱은 기존 `stage` 유지 |
| `DELETE /gw/api/apps/{app}`, `DELETE /gw/api/apis/{name}` | `If-Match` 필요. 일반 레코드는 204. 고정 ACA에 연결된 관리 앱은 관리자 세션과 JSON `{ "confirm": "<앱 ID>" }`가 필요하며 202 접수 후 `operations/{id}` 조회 |
| `POST /gw/api/apps/{app}/promote` | 일반 개발 앱을 `live`로 승격. 본문 `{ access, members?, enabled? }`(`access` 필수), `If-Match` 필요. 알 수 없는 앱은 404 `NOT_FOUND`, 이미 `live`면 409 `ALREADY_LIVE`(`If-Match` 검사보다 먼저). 관리 앱은 아래 비동기 승인 규칙 적용 |
| `POST /gw/api/apps/{app}/promote` 또는 `…/rollback` (관리 앱) | 관리자 세션의 OID, 현재 `If-Match`와 `{ revision }` 필수. 승인에는 `revisions.stageRevision`, 롤백에는 `revisions.previousRevision`을 지정. 첫 승인에는 `access`(`all` 또는 `members`)와 필요한 운영 `members`도 지정. 대상 없음·현재 PROD와 동일하면 409 `REVISION_UNAVAILABLE`, 버전 불일치는 412 `RECORD_MODIFIED` |
| `GET /gw/api/apps/{app}/operations/{id}` | 관리 앱 승인·롤백의 `202` 접수 응답에 있는 `deploymentId`로 상태 조회. `succeeded` 후 앱을 다시 읽어 리비전과 경로를 확인 |
| `GET /gw/api/apps/{app}/dev-sessions` | 개발 세션 목록 `[{ username, createdAt, expiresAt }]` |
| `DELETE /gw/api/apps/{app}/dev-sessions` | 개발 세션 전체 취소(204) |

**동시성(ETag):** 목록 응답은 레코드마다 JSON `etag` 필드를 담고, 레코드를 반환하는 단건 조회·저장·승격 응답은 `etag` 필드와 `ETag` 헤더를 모두 줍니다. 기존 레코드의 `PUT`·`DELETE`·승격은 읽은 `etag`를 `If-Match`로 보내야 합니다. 없거나 `*`이면 428 `PRECONDITION_REQUIRED`, 그사이 다른 변경이 있었으면 412 `RECORD_MODIFIED`입니다(최신 값을 다시 읽고 재시도). 같은 이름으로 생성 요청이 경합하면 409 `APP_EXISTS`·`API_EXISTS`를 받을 수 있습니다. 존재하지 않는 이름에 `If-Match`를 붙여 `PUT`해도 412입니다. 관리 화면은 이 헤더를 자동으로 보냅니다.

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
| 상단 `403 ORIGIN_NOT_ALLOWED` | 공개 주소(`GATEWAY_PUBLIC_ORIGIN`)에서 관리 화면을 엽니다. 계속되면 브라우저 요청의 `Origin`과 `Sec-Fetch-Site` 확인 |
| 상단 `503 REGISTRY_UNAVAILABLE` | 게이트웨이가 Table Storage에 접근하지 못합니다. private endpoint·DNS, 게이트웨이 ID의 `Storage Table Data Contributor`를 확인([배포 가이드 9장](app-deployment-guide.md#9-문제-해결)) |
| 앱 정적 요청 503 `APP_NOT_DEPLOYED` | `staticUpstream`이 `null`입니다. 배포 후 internal 주소를 입력 |
| 앱 API 403 `API_NOT_ALLOWED` | 앱의 `apis`에 해당 API 이름이 없습니다 |
| 앱 API 404 `NOT_FOUND` | 세션이 유효한 상태라면 앱 활성 여부와 API 카탈로그 이름을 확인 |
| 앱 API 403 `CONSENT_REQUIRED` | 게이트웨이 앱 등록에 위임 권한·관리자 동의가 없거나 `scopes`가 다릅니다([8장](#8-새-api의-entra-위임-권한과-동의)) |
| 앱 API 403 `OPERATION_NOT_ALLOWED` | API 레코드 `operations`에 요청 메서드·경로가 없습니다([6.3](#63-api-레코드)) |
| 앱 API 502 `UPSTREAM_AUTH_UNAVAILABLE` | `managed-identity` API의 관리 ID 토큰 취득 실패. 게이트웨이 `AZURE_CLIENT_ID`와 관리 ID 연결, 로그의 원인 오류를 확인합니다([8.1](#81-관리-id-인증-api)) |
| 앱 403 `APP_FORBIDDEN` | `access: members`인데 사용자가 `members`에 없습니다 |
| 앱 502 `UPSTREAM_UNAVAILABLE` | upstream에 연결할 수 없습니다. internal 앱이 실행 중인지, API 호스트가 맞는지 확인 |
| 저장했는데 다른 화면에 안 보임 | 직접 Table을 고친 경우 TTL(30초) 후, 한 번 더 요청하면 보입니다 |

## 14. 개발 앱과 승격

**고정 ACA 관리 앱:** [기존 앱 이관](gateway-worker-guide.md#기존-설치-이관) 또는 최초 배포로 관리 연결이 확정된 앱입니다. [자동 준비 앱의 관리자 삭제](gateway-worker-guide.md#관리-앱-삭제와-복구)를 켠 환경에서는 앱별 추가 등록 없이 관리자가 삭제할 수 있습니다. 개발자가 `release`나 `staticUpstream`을 지정하거나 관리 앱을 삭제할 수 없습니다. `<app>-stage`는 미리보기 별칭으로 예약하며 기존 실명 앱을 덮어쓰지 않습니다.

1. 앱 OID 멤버가 [`gwctl apps deploy <app>`](gateway-management-cli.md#선택-기능-클라우드-배포)로 STAGE에 배포합니다. 관리 역할만으로 배포 멤버십을 대신할 수 없습니다. `/app/<app>-stage/` 미리보기는 관리자 또는 앱 멤버인 개발자(기존 UPN 허용)가 확인합니다.
2. 관리자가 첫 승인에서 운영 접근 범위·멤버·활성 여부를 별도로 지정합니다. 활성화하면 PROD `/app/<app>/`가 열립니다. 첫 승인 직후 미리보기는 같은 버전을 가리킵니다. 이후 승인은 이전 PROD와 STAGE를 교환합니다. 개발 목록은 유지되며 다음 배포에도 기존 앱 ID를 사용합니다.
3. 롤백은 직전 운영 리비전과 표시 정보·API 목록을 복원합니다. 현재 운영 접근 정책과 별도로 배포한 STAGE는 유지합니다. 개발 화면에서 **리비전**을 펼치면 실제 역할·가중치·상태·생성 시각·digest를 확인할 수 있습니다.

**일반 개발 앱과 직접 배포:** 아래의 등록·승격 절차는 고정 ACA의 리비전 승인과 구분합니다.

`Gateway.Developer` 역할(할당 절차는 [Entra 앱 등록과 역할](../infra/README.md#entra-앱-등록과-역할), 할당 후 재로그인 필요)을 가진 개발자는 `/gw/dev`에서 직접 앱을 등록합니다. `Gateway.Admin`도 개발자로 취급됩니다. 이 화면에서는 앱 ID, 표시 이름, 설명, 연결할 API(이름만 선택), 앱 주소, 멤버를 입력합니다.

- 서버가 개발자가 만들거나 수정한 앱을 `stage: dev`, `enabled: true`, `access: members`로 강제합니다. 만든 사람은 `members`에 자동 추가되며, 본인을 빼면 400 `MEMBER_REQUIRED`입니다(관리자는 예외).
- 개발자는 자기가 멤버인 개발 앱만 보고 수정·삭제합니다. 다른 사람의 앱이나 `live` 앱은 404 `NOT_FOUND`입니다.
- 개발 앱은 홈에 나오지 않고 멤버와 관리자만 열 수 있습니다. 앱 ID는 생성 후 바꿀 수 없습니다.

| 메서드와 경로 | 동작 |
|---|---|
| `GET /gw/api/dev/apps`, `POST /gw/api/dev/apps` | 내 개발 앱 목록 / 생성(201, 같은 ID면 409 `APP_EXISTS`) |
| `GET`·`PUT`·`DELETE /gw/api/dev/apps/{app}` | 한 건 / 교체 / 삭제(204). `PUT`·`DELETE`는 `If-Match` 필요 |
| `GET /gw/api/dev/apps/{app}/app.config.json` | **설정 다운로드**. 앱 정보, 기본 포트 `5175`, API 이름, 게이트웨이 공개 URL과 운영자가 설정한 배포 기본값을 스타터 형식으로 내려받음 |
| `GET`·`DELETE /gw/api/dev/apps/{app}/dev-sessions` | 내 개발 앱의 개발 세션 목록(`[{ username, createdAt, expiresAt }]`) / 전체 취소(204) |
| `GET /gw/api/dev/apis` | API 이름 목록(`[{ name }]`, 주소·scope는 노출하지 않음) |

권한이 없으면 403 `DEVELOPER_REQUIRED`입니다. 감사 action은 `create-dev-app`, `put-dev-app`, `delete-dev-app`, `revoke-dev-sessions`, `promote-app`입니다.

다운로드한 `app.config.json`을 앱 프로젝트 루트에 둡니다. 게이트웨이는 `RESOURCE_GROUP_NAME`, `ACA_ENVIRONMENT_NAME`, `CONTAINER_REGISTRY_NAME`, `APP_PULL_IDENTITY_ID` 등의 설정으로 `deploy` 기본값을 채웁니다. 빠진 값은 배포 전에 확인합니다. `staticUpstream`이 없으면 `deploy.fqdn`은 비어 있고, 포트가 겹치면 허용 범위에서 변경합니다.

**등록(승격):** 관리자가 `/gw/admin`의 **앱 → 개발**에서 직접 배포 앱을 검토하고 **등록**(운영 전환) 버튼을 누르면 **앱 등록** 대화상자에서 `access`(`all`/`members`)만 정하고, 저장하면 `stage: live`로 바뀝니다(`POST /gw/api/apps/{app}/promote`). 대화상자는 `members`와 `enabled`를 바꾸지 않아 기존 멤버가 유지되고 `enabled`는 `true`가 됩니다. API 본문은 `{ access, members?, enabled? }`이고 `access`는 필수입니다. 처리 순서는 알 수 없는 앱 404 `NOT_FOUND` → 이미 `live`면 409 `ALREADY_LIVE` → `If-Match` 없음(또는 `*`)이면 428 `PRECONDITION_REQUIRED` → `access` 누락 400 `INVALID_APP`(field `access`) → 나머지 검증 400 순이므로, `live` 앱은 `If-Match`가 없어도 428이 아니라 409입니다. 승격된 앱은 개발자 페이지에서 사라지고 홈 목록에 나타나며, 이후 수정은 관리자가 합니다. 앱의 `members`는 그대로라 멤버는 로컬 개발 페어링을 계속 할 수 있습니다.

> **주의:** 개발 앱의 JavaScript도 게이트웨이와 같은 출처에서 실행됩니다. 관리자가 개발 앱을 열면 그 코드가 관리자의 쿠키 세션으로 관리 API를 호출할 수 있으므로, 신뢰할 수 없는 개발 앱은 열지 말고 검토 후에만 승격하세요. 새 멤버는 확인된 UPN만 추가할 수 있지만, 그 사용자가 앱을 열면 미검토 코드가 그 세션으로 실행됩니다. `staticUpstream`도 upstream 접미사 규칙이 허용하는 내부 호스트로 지정할 수 있으므로, `Gateway.Developer`는 신뢰할 수 있는 개발자에게만 부여하세요. `If-Match: *`는 조건으로 인정되지 않아 428입니다. 파일 저장소의 원자적 생성·etag는 단일 프로세스에서만 유효하고, 시드 스크립트(`putApp`)는 `stage`가 없는 시드 레코드를 `stage: live`로 쓰므로 현재 개발 앱인 ID를 시드하면 승격됩니다([gateway/README.md 신뢰 경계](../gateway/README.md#신뢰-경계)).
