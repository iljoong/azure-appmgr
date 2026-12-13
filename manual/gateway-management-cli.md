# gwctl로 개발 앱 조회·변경하기

`gwctl`은 개발자 페이지와 같은 `/gw/api/dev/apps`를 호출하는 로컬 도구입니다. Gateway의 client secret, Azure CLI 로그인 캐시, Vite 페어링 키를 사용하지 않습니다. 앱 삭제·승격은 기존 Web 화면에서 수행하세요.

## 운영자: Web과 CLI의 관리 권한 공유하기

| Entra 앱 등록 (예) | 역할 | 설정에 사용하는 이름 |
|---|---|---|
| `ikgateway` | 기존 Web 로그인 앱이자 새 관리 API의 대상. 기존 Gateway 앱 역할과 사용자·그룹 할당을 재사용합니다. | Gateway `ENTRA_CLIENT_ID`, CLI `apiClientId` |
| `ikgateway-gwctl` | 브라우저에서 사용자를 로그인시키고 관리 API 토큰을 요청하는 공개 네이티브 앱입니다. | Gateway `MANAGEMENT_CLI_CLIENT_ID`, CLI `cliClientId` |
| `ikgateway-cli` | 이전 `DevApps.Read`·`DevApps.Write`의 독립 API 대상입니다. 이름과 달리 로그인 클라이언트가 아닙니다. | 이전 Gateway `MANAGEMENT_API_CLIENT_ID`, 이전 CLI `apiClientId` |

### 1. 기존 Web 앱에 관리 API 노출

1. [Microsoft Entra 관리 센터](https://entra.microsoft.com/)에서 올바른 테넌트를 선택하고 **앱 등록 → `ikgateway` → API 노출**로 이동합니다. Application ID URI에 `api://<Web 앱의 Application (client) ID>`를 추가합니다. 이 URI는 로그인 콜백 URL이나 앱 등록의 Object ID가 아닙니다.
2. **범위 추가**에서 이름 `Gateway.Management.ReadWrite`, 동의할 수 있는 사용자 **관리자만**, 상태 **사용**으로 저장합니다. 관리자용 설명에는 “로그인한 사용자의 Gateway 역할 및 앱 멤버십 범위 내에서 개발 앱 읽기·변경”이라고 명시합니다. 읽기 전용 scope를 따로 만들지 않습니다. 자세한 화면은 [Microsoft Entra API 노출 가이드](https://learn.microsoft.com/entra/identity-platform/quickstart-configure-app-expose-web-apis)를 참고하세요.
3. 같은 앱의 **매니페스트**에서 `api.requestedAccessTokenVersion`을 `2`로 설정합니다. 기존 Web 리디렉션 URI·client secret·백엔드 API 권한·앱 역할은 수정하지 않습니다. 역할 할당은 `ikgateway`의 **엔터프라이즈 애플리케이션 → 사용자 및 그룹**에서 확인합니다.

### 2. 공개 CLI 앱에 새 위임 권한 추가 및 동의

1. **앱 등록 → `ikgateway-gwctl` → 인증**에서 **모바일 및 데스크톱 애플리케이션**의 `http://localhost` 리디렉션 URI를 확인합니다. MSAL이 로그인 때 임시 포트를 선택하므로 고정 포트나 Gateway URL을 여기에 등록하지 않습니다. CLI에 비밀이나 애플리케이션 권한을 추가하지 않습니다.
2. **API 권한 → 권한 추가**에서 `ikgateway`를 앱 ID로 찾고, **위임 권한 → `Gateway.Management.ReadWrite`**를 추가합니다. `ikgateway-cli`의 기존 권한은 전환과 롤백을 위해 남겨 둡니다.
3. **권한 추가는 동의와 별개**입니다. 테넌트 관리자가 아래처럼 새 대상과 scope만 지정해 동의한 뒤, API 권한 화면에서 새 항목이 테넌트에 대해 승인됐는지 확인합니다. 이 동의는 사용자의 `Gateway.Admin` 또는 `Gateway.Developer` 역할을 부여하지 않습니다.

   ```powershell
   $webAppId = '<ikgateway Application (client) ID>'
   $cliAppId = '<ikgateway-gwctl Application (client) ID>'
   az ad app permission grant --id $cliAppId --api $webAppId --scope Gateway.Management.ReadWrite --consent-type AllPrincipals
   ```

### 3. Gateway 설정과 실제 권한 확인

새 리비전에 `MANAGEMENT_API_ENABLED=true`와 기존 `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `MANAGEMENT_CLI_CLIENT_ID`를 지정합니다. 기존의 별도 `MANAGEMENT_API_CLIENT_ID`는 **새 리비전에서만** 제거합니다. Bicep 파라미터는 `entraTenantId`, `entraClientId`, `managementCliClientId`, `managementApiEnabled`이며 활성화 기본값은 `false`입니다.

Web은 기존 세션 쿠키와 동일 origin 검사를 유지합니다. CLI는 위임 access token을 보내며, Gateway는 서명과 테넌트, Web 앱 대상(`aud`), 허용된 CLI 앱(`azp`), scope(`scp`)를 확인합니다. **`gwctl auth login` 성공은 토큰 발급만 확인하며, 운영 Gateway가 새 토큰을 받는다는 뜻은 아닙니다.** 권한은 CLI 앱이 아니라 Web 앱에 할당된 사용자 역할과 개발 앱 멤버십으로 결정됩니다.

| 사용자 역할 | `gwctl`에서 가능한 작업 |
|---|---|
| `Gateway.Admin` | 모든 개발 앱을 조회·수정할 수 있고, 개발자 연결을 허용하지 않은 관리 ID API도 개발 앱에 연결할 수 있습니다. |
| `Gateway.Developer` | 자신의 개발 앱을 생성·조회·수정할 수 있습니다. 관리 ID API는 카탈로그에서 개발자 연결을 허용한 것만 새로 연결할 수 있습니다. |
| `Gateway.User`만 있거나 관리 역할 없음 | 관리 명령은 거부됩니다. |

CLI는 멤버십을 해당 테넌트의 **사용자 Object ID**로 확인합니다. Web에서만 보이는 UPN 전용 레코드는 운영자가 [검증 후 이관](registry-member-migration.md)해야 합니다. 운영 앱·카탈로그 관리·삭제·승격은 관리자라도 CLI 범위에 포함되지 않습니다.

### 기존 관리 API 등록에서 전환하기

새 scope와 동의를 준비한 뒤, **운영 레지스트리와 격리된 환경**에서 테스트합니다. 관리자는 비멤버 개발 앱도 조회·변경할 수 있는지, 개발자는 멤버 개발 앱만 조회·변경할 수 있는지 확인합니다. 개발자의 미허용 관리 ID API 연결이 거부되는지와 Web 로그인·관리 화면이 이전처럼 동작하는지도 확인합니다. `--dry-run`만으로는 쓰기 권한을 검증할 수 없습니다.

ACA의 트래픽이 0%인 리비전도 운영 레지스트리를 참조할 수 있으므로 그 리비전에서 시험 변경을 하지 마세요. 운영 후보 리비전을 올릴 때는 기존 리비전에 트래픽을 고정하고(Bicep에서는 `pinnedTraffic`), 후보 상태를 확인한 후 전환합니다.

트래픽 전환에 맞춰 CLI를 업데이트하고, 프로필의 `apiClientId`만 기존 Web 앱 ID로 바꾼 뒤 `gwctl auth login`을 다시 실행하세요. 이어서 `gwctl apps list`와 `gwctl apps show <개발 앱 ID>`로 실제 운영 API를 확인합니다. 이 버전은 이전 `DevApps.Read`·`DevApps.Write`를 사용하지 않으므로, 롤백 시 현재 멤버 레코드 형식을 지원하는 이전 리비전과 이에 맞는 CLI 버전 및 프로필을 함께 사용합니다.

기존 독립 **관리 API 등록**(예: `ikgateway-cli`)은 모든 CLI 프로필과 다른 소비자가 전환되고 이전 리비전으로 돌아갈 필요가 없어질 때까지 남겨 둡니다. 그 뒤 공개 CLI 등록의 기존 API 권한과 동의를 정리하고, 다른 참조가 없는지 확인한 후 삭제할 수 있습니다. **Web 등록과 공개 CLI 등록**(예: `ikgateway`, `ikgateway-gwctl`)은 삭제하지 않습니다.

## 개발자: 설치와 설정

### 선택 기능: 클라우드 배포

신뢰 팀 공유 모드에서는 새 개발 앱을 등록한 뒤 별도 Azure 설정 없이 `gwctl apps deploy <앱 ID> --upload-mode gateway`로 첫 배포를 요청합니다. 앱 ID는 영문 소문자로 시작하는 2~31자이며 숫자와 하이픈을 사용할 수 있습니다(연속·마지막 하이픈 및 `ikgw-build-input` 제외). 같은 ACR에 앱별 이름으로 이미지를 저장하며, 앱별 Azure 권한 분리는 하지 않습니다. 배포가 끝나면 개발자 페이지의 ▶로 미리봅니다. 등록이나 배포만으로 랜딩 페이지에 게시되지는 않습니다.

운영자가 [공용 그룹 설정](../infra/README.md#개발-앱-공용-그룹-전환)을 적용하면 모든 개발 앱의 새 ACA는 `test-app-rg`에 `gwc-…` 이름으로 생성됩니다. CLI 명령이나 `/app/<앱 ID>/` 주소는 바뀌지 않습니다. 이미 서비스 중인 앱은 다음 배포의 후보 검증이 끝나야 새 그룹으로 연결됩니다.

운영자가 클라우드 배포를 활성화한 환경에서는 개발 앱의 Git 폴더에서 `gwctl apps deploy <app>`을 사용합니다. 현재 앱의 미커밋 변경은 배포하지 않으므로 먼저 검토·커밋합니다. CLI는 계정과 대상을 확인한 뒤 Blob으로 소스를 직접 전송합니다. Azure 구독 로그인은 사용하지 않습니다.

```powershell
gwctl apps deploy my-app --no-wait
gwctl deployments status <deploymentId>
gwctl deployments logs <deploymentId>
gwctl deployments wait <deploymentId>
```

`gwctl apps deploy <app> --dry-run`은 업로드하지 않고 계정·Gateway·커밋을 미리 확인합니다. `--no-wait`는 승인을 생략하지 않습니다. 대화형 입력이 없는 자동화에서 실제 배포가 사전 승인된 경우에만 `--no-confirm`을 별도로 사용하며, 이때도 `allowApply: true`가 필요합니다.

`--no-wait`도 업로드·완료 접수까지 수행합니다. 대기 중 단절·Ctrl+C는 서버 배포를 취소하지 않습니다. 먼저 같은 ID를 조회하고, 모호한 실행·충돌은 운영자에게 ID만 전달합니다. SAS URL을 공유하지 마세요. 운영자가 기존에 수동 배포한 같은 이름의 ACA를 이 명령으로 인수할 수 없습니다.

비동기 작업자는 사용자의 Entra 토큰을 저장하지 않습니다. 앱 멤버가 아닌 관리자는 Gateway에서 앱을 관리할 수 있어도, 작업자가 실행 시점의 관리자 역할을 확인할 수 없는 구성에서는 배포를 완료할 수 없습니다.

### 로컬 CLI 설치

Node.js 22.18 이상에서 저장소 루트를 기준으로 실행하세요.

```powershell
cd gateway-cli
npm ci
npm link
gwctl --help
```

업데이트를 받은 뒤에도 `gateway-cli`에서 `npm ci`를 다시 실행하세요. `gwctl apps create`를 위해 `yauzl` 의존성이 추가되었습니다.

전역 링크가 필요 없으면 `node .\cli.mjs`를 `gwctl` 대신 사용하세요. 자신의 홈에 `.gwctl` 디렉터리를 만들고 `~/.gwctl/config.json`에 다음 값을 저장합니다. 예시 GUID와 HTTPS 주소는 운영자에게 받은 실제 값으로 바꾸세요.

```json
{
  "gatewayOrigin": "https://gateway.example.com",
  "tenantId": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  "apiClientId": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
  "cliClientId": "cccccccc-cccc-cccc-cccc-cccccccccccc",
  "allowApply": false
}
```

`apiClientId`는 기존 Web 앱의 `ENTRA_CLIENT_ID`, `cliClientId`는 별도 공개 CLI 앱의 `MANAGEMENT_CLI_CLIENT_ID`입니다. `gatewayOrigin`에는 경로나 쿼리를 넣지 않습니다. 프로젝트 파일은 이 주소를 바꿀 수 없습니다. 사용자 설정 파일에 토큰을 넣지 마세요.

```powershell
gwctl auth login
gwctl apps list
gwctl apps show todo-x
gwctl apps config todo-x
gwctl apps add todo-x --display-name "할 일" --dry-run
gwctl apps set todo-x --description "팀 할 일" --dry-run
gwctl apps set todo-x --json '{"apis":[],"staticUpstream":null}' --dry-run
gwctl apps set todo-x --json '@changes.json' --dry-run
gwctl auth logout
```

`auth login`에서 브라우저로 계정을 선택하고 `Gateway.Management.ReadWrite`를 요청합니다. 이후 조회와 변경 모두 같은 scope와 저장된 계정을 사용합니다. 계정을 바꾸거나 재인증 안내가 나오면 `gwctl auth login`을 다시 실행하세요. `--dry-run`은 변경 요청을 보내지 않지만 로그인한 토큰의 scope는 그대로입니다.

캐시는 현재 OS 사용자와 Gateway 프로필별로 분리합니다. Windows는 DPAPI, macOS는 Keychain, Linux는 잠금 해제된 Secret Service/libsecret이 필요합니다. 보호된 저장소를 쓸 수 없으면 평문 파일로 대체하지 않습니다. `auth logout`은 해당 프로필의 로컬 계정·토큰을 제거하며 브라우저의 Entra 세션이나 이전 권한 동의까지 철회하지 않습니다.

`config`는 파일을 덮어쓰지 않고 JSON을 stdout에 출력합니다. 로그인 실패 시 기존 파일이 비워지는 것을 방지하려면 임시 파일에 출력하고 종료 코드가 0일 때만 대상 파일을 교체하세요.

## 로그인 및 권한 문제 확인

| 증상 | 확인할 곳 |
|---|---|
| 브라우저에 `Sign-in failed. You can close this window.` | 이 문구는 CLI의 공통 오류 화면입니다. Entra 관리자에게 **모니터링 및 상태 → 로그인 로그**에서 `ikgateway-gwctl`과 실패 시각으로 검색해 실제 오류 코드를 확인해 달라고 요청하세요. |
| [`AADSTS500011`](https://learn.microsoft.com/troubleshoot/entra/entra-id/app-integration/error-code-aadsts500011-resource-principal-not-found) | 현재 테넌트의 Web 앱에 `api://<apiClientId>`가 등록됐는지, `apiClientId`가 Web 앱의 Application (client) ID인지 확인합니다. 이어서 `Gateway.Management.ReadWrite`가 활성화됐는지 확인합니다. |
| 동의가 필요하거나 `AADSTS65001` | 공개 CLI 앱에 새 위임 권한이 추가됐고 해당 테넌트에서 관리자 동의가 부여됐는지 확인합니다. |
| 로그인 성공 후 `Gateway HTTP 401` | 운영 리비전이 새 인증 설정으로 전환됐는지 확인합니다. 전환됐다면 토큰 버전 `2`, `apiClientId`와 `cliClientId`가 서버의 두 앱 ID와 일치하는지 확인하고 다시 로그인합니다. |
| `Gateway HTTP 403` 또는 개발 앱 `404` | `403`은 Web 앱의 엔터프라이즈 애플리케이션 역할과 위임 scope부터 확인합니다. `API_REQUIRES_ADMIN`은 API 카탈로그의 연결 정책을 확인합니다. `404`는 앱 ID, `dev` 단계, 개발자 본인의 OID 멤버십을 확인합니다. |

오류를 전달할 때는 오류 코드와 발생 시각만 공유하고, 액세스 토큰이나 브라우저 콜백 URL은 공유하지 마세요.

## 사람이 변경을 적용할 때

`add`는 앱 ID만 있어도 됩니다. 생략하면 표시명은 앱 ID, 설명은 빈 문자열, `apis`는 `[]`, `staticUpstream`은 `null`입니다. 기존 앱에는 `set`으로 지정한 필드만 변경합니다. `--api <이름>`을 반복해 **목록 전체를 교체**하거나 JSON에서 `apis: []`로 비울 수 있습니다. `staticUpstream: null`은 배포 연결 해제입니다. JSON은 `displayName`, `description`, `icon`, `iconColor`, `members`, `apis`, `staticUpstream`을 받으며 플래그와 같은 필드를 중복 지정할 수 없습니다. 대상 앱 ID는 `show`·`config`와 같이 명령 바로 뒤에 지정합니다.

`members`에는 서버가 확인할 수 있는 UPN 목록을 지정합니다. 앱을 추가하면 호출자는 자동으로 멤버가 되며, 개발자는 수정 시 본인을 제거할 수 없습니다. 표시되지 않는 OID 멤버는 보존합니다. `icon`과 `iconColor`는 Web과 같은 내장 값을 사용하며 `auto`로 초기화할 수 있습니다.

관리자가 `/gw/admin`의 API 카탈로그에서 **개발 앱 연결 허용**을 켠 관리 ID API(예: `openai`)는 개발자가 직접 연결할 수 있습니다. 미허용 API의 신규 연결은 Web과 CLI에서 모두 관리자만 할 수 있으며 개발자에게는 403 `API_REQUIRES_ADMIN`이 반환됩니다. `--dry-run`은 이 쓰기 정책을 검증하지 않습니다. 개발 앱의 `If-Match`는 앱 버전을 보호하며 별도 API 카탈로그 항목까지 잠그지는 않습니다.

실제 변경은 로컬 설정에서 `allowApply`를 `true`로 지정하고 사람이 제어하는 터미널에서 `--dry-run`을 빼고 실행하세요. 앱 ID, 계정 OID, 테넌트, Gateway, ETag와 전송할 JSON을 다시 확인한 뒤 앱 ID를 입력합니다. 승인 후에만 조회에 사용한 계정으로 변경 요청을 보냅니다.

`set --if-match <ETag>`를 사용하면 이전 `--dry-run` 결과의 `etag`와 현재 앱 버전이 같을 때만 변경할 수 있습니다. ETag 내부의 큰따옴표까지 포함해 전달하세요. 버전이 다르면 승인이나 쓰기 전에 `412`로 중단합니다.

`add`와 `set`에 `--no-confirm`을 지정하면 앱 ID 입력 없이 바로 적용하며 대화형 터미널 없이도 실행할 수 있습니다. `allowApply: true`와 기존 인증·권한 검사는 그대로 필요하고 ETag 충돌 방지도 유지합니다. `--dry-run`과 함께 지정하면 변경하지 않고 미리 보기만 출력합니다.

```powershell
gwctl apps add todo-x --no-confirm
gwctl apps set todo-x --description "팀 할 일" --no-confirm
```

별도 `diff`/`apply` 명령은 없습니다. 변경이 없으면 쓰지 않습니다. `add`는 중복(`409`)이면 수정하지 않고, `set`은 앱이 없거나 보이지 않을 때(`404`) 생성하지 않습니다. 조회 후 버전 충돌(`412`)이면 최신 상태를 다시 확인하세요. 자동 재시도하지 않습니다.

**AI와 같은 OS 계정에서 실행한다면** TTY나 `allowApply`가 독립적인 승인 경계는 아닙니다. 독립 승인이 필요하면 관리 역할의 `gwctl` 인증 캐시를 AI 실행 환경과 공유하지 말고 브라우저 관리 화면에서 적용하세요. CLI 접근을 철회하려면 `MANAGEMENT_API_ENABLED=false`인 리비전으로 전환하고, Bearer 인증이 켜진 이전 리비전과 라벨 URL도 비활성화하거나 접근을 차단하세요. 이 설정은 쿠키 기반 관리 화면이나 페어링 권한을 바꾸지 않습니다.

### 스타터로 새 앱 프로젝트 만들기

`apps create <앱 ID>`는 GitHub 최신 릴리즈의 스타터 ZIP을 인증 없이 받아 checksum과 내용을 검증하고, 개발 앱을 등록한 뒤 현재 디렉터리 아래 `<앱 ID>` 폴더에 프로젝트를 만듭니다. 옵션과 검증, `allowApply: true`, 승인 절차는 `add`와 같습니다. 승인 전에 템플릿 버전과 생성 경로를 보여 줍니다. 생성 경로는 바꿀 수 없고 `npm ci`는 자동으로 실행하지 않습니다.

```powershell
gwctl apps create todo-x --display-name "할 일" --dry-run
gwctl apps create todo-x --display-name "할 일"
cd todo-x
npm ci
npm run dev
```

`--dry-run`은 생성 경로와 등록 미리 보기만 출력하며 템플릿 다운로드, 파일 쓰기, 등록을 하지 않습니다.

- **이미 있는 앱·폴더:** 같은 ID의 앱이나 `<앱 ID>` 폴더(파일·링크 포함)가 있으면 아무것도 만들지 않고 중단합니다. 앱만 있으면 `gwctl apps config <앱 ID>`로 설정을 받으세요.
- **등록 후 설정 조회 실패:** 앱은 Gateway에 남습니다. 템플릿 기본값으로 프로젝트를 만들고 종료 코드 1로 끝납니다. `gwctl apps config <앱 ID>`로 설정을 다시 받아 `app.config.json`에 반영하세요.
- **등록 후 프로젝트 생성 실패:** 앱은 Gateway에 남고 종료 코드는 1입니다. Web에서 앱을 삭제한 뒤 다시 실행하거나, 다른 위치에서 스타터 ZIP과 `gwctl apps config <앱 ID>`로 직접 구성하세요. CLI에는 앱 삭제가 없습니다.
