# 기존 앱 멤버를 Entra Object ID에 연결하기

운영자가 **한 앱의 기존 멤버**를 확인한 뒤, 레지스트리의 문자열을 `{ "oid": "...", "upn": "..." }` 형식으로 바꾸는 절차입니다. 도구는 사용자를 검색하거나 새 멤버를 추가하지 않습니다. 앱의 다른 필드와 검증하지 않은 멤버는 그대로 둡니다.

## 1. 대상과 매핑 확인

1. 대상 환경·레지스트리·앱 이름과 현재 `members` 원본을 확인하세요. 변경 전 멤버 목록(순서·대소문자 포함)과 앱 레코드를 접근 제한된 위치에 백업하세요.
2. 게이트웨이가 사용하는 **동일한 Entra 테넌트**의 사용자 레코드에서 `Object ID`와 `User principal name`을 함께 확인하세요. 게스트는 리소스 테넌트의 게스트 개체를 사용합니다. 애플리케이션 ID, 메일 별칭, 표시 이름, 다른 테넌트의 OID는 대체할 수 없습니다.
3. 현재 디렉터리에 같은 UPN이 있다는 것만으로는 과거 멤버와 같은 사람이라는 증거가 아닙니다. UPN 재사용·개명·계정 재생성 여부와 원래 권한 부여 기록을 대조하고 앱 책임자의 승인을 받으세요. 확인할 수 없는 사람은 매핑에서 제외하세요.
4. 승인한 사용자만 넣은 UTF-8 JSON 파일을 접근 제한된 위치에 만드세요. 예시의 값은 가상입니다.

```json
{
  "app": "sample-app",
  "members": [
    { "oid": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "upn": "member@example.org" }
  ]
}
```

매핑은 한 앱에서만 유효합니다. UPN과 OID는 대소문자를 구분하지 않으며 중복·충돌하는 매핑 또는 앱에 없는 사용자는 전체 작업을 중단시킵니다. 기존 UPN/OID 문자열과 같은 OID의 `{oid, upn:null}`을 확인된 쌍으로 바꾸고, 같은 사람의 중복 항목은 첫 위치에 하나만 남깁니다. 이미 연결된 OID는 교체하지 않습니다. 동일 OID의 UPN이 바뀌었다면 새 UPN을 검증한 뒤 미리 보기에서 이름 변경을 확인하세요. OID만 알고 UPN은 검증할 수 없다면 변환하지 마세요.

웹 편집에서 `MEMBER_MIGRATION_REQUIRED`가 나오면 기존 UPN과 숨겨진 식별자가 한 사람의 중복 권한일 수 있습니다. 먼저 해당 앱을 이관한 뒤 웹에서 UPN을 삭제하세요. 이관한 멤버를 삭제하면 연결된 OID 권한도 제거됩니다.

**신규 멤버 등록과의 차이:** 신규 계정 매핑은 아래 **멤버 디렉터리** 탭에서 관리합니다. 선택 설정 `REGISTRY_MEMBER_DIRECTORY`는 영속 디렉터리가 없을 때만 사용하는 초기 JSON 배열 `[{ "oid": "...", "upn": "..." }]`입니다. 디렉터리는 새 멤버 추가에만 사용하며 기존 문자열을 자동 변환하지 않습니다. 이 스크립트도 디렉터리를 읽거나 앱별 승인의 근거로 사용하지 않습니다.

## 신규 멤버 디렉터리 관리

1. `Gateway.Admin`으로 `/gw/admin`에 로그인하고 **API 카탈로그** 옆 **멤버 디렉터리** 탭을 엽니다.
2. **멤버 추가**를 눌러 같은 Entra 테넌트의 UPN을 입력합니다. 기본은 Graph 비활성이므로 Entra 관리 센터 → 사용자 → 대상 사용자의 **Object ID**와 **사용자 계정 이름(UPN)**을 함께 확인해 입력합니다. 메일 별칭·애플리케이션 ID·다른 테넌트의 OID를 입력하지 마세요.
3. 저장하면 디렉터리 목록에 추가되며 재시작 후에도 유지됩니다. 앱 편집의 **+** 버튼으로 사용자를 선택한 뒤 앱 자체를 저장해야 접근 권한이 생깁니다.
4. 앱 멤버의 **×**는 해당 UPN을 멤버 목록에서 제거합니다. 실제 권한 취소는 앱 저장 때 적용됩니다. 개발자는 본인을 제거할 수 없습니다.

디렉터리의 **편집**으로 UPN을 변경할 수 있지만 OID는 바꿀 수 없습니다. 디렉터리 삭제는 기존 앱의 권한을 취소하지 않습니다. 기존 UPN은 앱에서 계속 보존·제거할 수 있으며 UPN 없는 식별자는 위 이관 절차를 사용하세요. 동시 수정은 최신 디렉터리를 다시 로드하므로 변경 내용을 재검토해야 합니다.

### UPN만 입력해 OID 자동 조회하기

UPN으로 OID를 계산하는 기능은 없습니다. 자동 조회는 서버가 Microsoft Graph `GET /users/{UPN}`를 호출하고 응답의 `id`를 저장하는 방식입니다([공식 API](https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0)).

- **권한 설정:** 운영자가 Gateway 사용자 할당 관리 ID의 서비스 주체에 Microsoft Graph **`User.Read.All` 애플리케이션 역할**을 부여해야 합니다. [공식 관리 ID 앱 역할 할당 절차](https://learn.microsoft.com/en-us/entra/identity/managed-identities-azure-resources/assign-app-role-managed-identity-powershell)를 따르세요. Gateway Web 앱의 위임 권한에 추가하거나 개발자에게 Graph 권한을 부여하는 방식이 아닙니다. `Gateway.Admin`과 Storage RBAC만으로는 조회할 수 없습니다.
- **기능 활성화:** Gateway 환경변수 `REGISTRY_MEMBER_GRAPH_ENABLED=true`, 동일 테넌트의 GUID `ENTRA_TENANT_ID`, 관리 ID를 선택하는 `AZURE_CLIENT_ID`를 사용합니다. ACA Bicep에서는 `registryMemberGraphEnabled=true`로 Gateway를 업데이트합니다. 이 저장소는 Graph 역할을 자동 부여하지 않습니다.
- **재배포:** [환경별 `.env`](../infra/environments/README.md)에 `REGISTRY_MEMBER_GRAPH_ENABLED=true`를 기록합니다. 자동 로드되지 않으므로 [Gateway 배포](app-deployment-guide.md#48-게이트웨이)의 매개변수에 `"registryMemberGraphEnabled=true"`를 명시하세요. 생략하면 기본값 `false`로 돌아갑니다. 기존 `pinnedTraffic`과 다른 선택 기능도 유지합니다.
- **검증 및 전환:** 새 리비전의 설정과 `/healthz`를 확인하고 [트래픽 전환 절차](../infra/README.md#리비전-고정과-롤백)를 따릅니다. `Gateway.Admin`으로 다시 로그인해 디렉터리에서 확인된 UPN의 조회 결과를 Entra Object ID와 대조합니다. `/healthz`는 Graph 조회 자체를 검증하지 않습니다. 이전 리비전으로 복귀해도 관리 ID의 Graph 권한은 자동 회수되지 않습니다.
- **사용:** 멤버 추가에서 UPN만 입력하고 Object ID를 비워 저장합니다. 게스트는 리소스 테넌트의 `#EXT#` UPN을 사용합니다. 사용자가 없거나 권한·네트워크·테넌트 검증이 실패하면 저장하지 않고 이유를 표시합니다. 확인한 OID를 직접 입력하는 수동 등록은 계속 가능합니다.

Graph 역할 변경은 관리 ID 토큰 캐시 때문에 반영이 지연될 수 있습니다. 권한을 과도하게 넓히지 말고 역할·대상 관리 ID·테넌트와 전파 시간을 확인하세요. 디렉터리·백업에는 사용자 정보가 있으므로 Git이나 공개 로그에 넣지 마세요. 등록 UPN 목록은 개발자에게 선택용으로 공개되므로 등록 범위를 검토하세요.

## 2. 변경 미리 보기

`gateway` 디렉터리에서 의존성을 설치한 상태로 실행합니다. 아래는 **PowerShell 7.3 이상**, 파일 저장소 예시입니다. `REGISTRY_FILE`은 원본 대신 백업의 작업용 복사본으로 먼저 시험하세요. 파일 어댑터의 쓰기 잠금은 프로세스 간에 공유되지 않으므로 **실제 파일에 적용할 때는 게이트웨이와 다른 쓰기 프로세스를 모두 중지**하세요.

```powershell
$env:REGISTRY_STORE = 'file'
$env:REGISTRY_FILE = 'C:\registry-work\registry.json'
$map = 'C:\registry-work\approved-members.json'
$app = 'sample-app'
$plan = node scripts/migrate-members.mjs --app $app --mapping $map | ConvertFrom-Json
$plan | ConvertTo-Json -Depth 8
```

Table 저장소는 `REGISTRY_STORE=table`과 대상의 HTTPS `REGISTRY_TABLE_ENDPOINT`를 사용합니다. 도구가 `DefaultAzureCredential`로 기존 `apps` 테이블에 접근하므로 인증 계정과 대상 Storage 계정을 별도로 확인하세요. 미리 보기는 읽기 권한만, 적용은 엔터티 변경 권한도 필요합니다. 이 절차에 Graph 권한이나 게이트웨이 로그인 secret은 필요하지 않습니다.

기본 동작은 읽기 전용입니다. `mode: dry-run`, 앱, `etag`, `changes`의 모든 `from`과 `to`를 검토하세요. `to: null`은 확인된 중복 항목의 제거이고, `changes: []`이면 적용할 것이 없습니다. 매핑·백업·결과에는 개인정보가 있으므로 Git, 공개 로그 또는 티켓에 올리지 마세요.

## 3. 검토한 버전에만 적용

**같은 저장소·앱·검토한 매핑 파일**을 유지하세요. ETag는 앱 버전만 검증하며 매핑 파일의 무결성이나 사용자의 신원을 보증하지 않습니다. 매핑을 변경했으면 다시 미리 보세요.

```powershell
$PSNativeCommandArgumentPassing = 'Standard'  # ETag 내부의 따옴표를 그대로 전달
node scripts/migrate-members.mjs --app $app --mapping $map --apply --etag $plan.etag
```

`--apply`와 정확한 ETag가 모두 필요합니다. `*`는 허용되지 않습니다. 조회 후 쓰기 사이의 Table 변경도 조건부 갱신으로 거부됩니다. 충돌 시 최신 ETag만 바꿔 재시도하지 말고, 처음부터 미리 보기와 승인을 반복하세요. 적용 뒤 같은 매핑의 미리 보기가 `changes: []`인지 확인하고 레지스트리 캐시 TTL 경과 후 해당 사용자의 실제 접근 권한을 확인하세요.

## 롤백

먼저 혼합 형식을 읽을 수 있는 게이트웨이를 배포하고 나서 마이그레이션하세요. 문자열만 읽는 이전 코드로 먼저 롤백하면 객체 멤버가 있는 앱에서 권한 확인이 실패할 수 있습니다. **백업 없이 UPN으로 일괄 역변환하지 마세요.** OID 전용·중복 항목의 원래 값은 재구성할 수 없습니다.

이 도구에는 자동 복구 모드가 없습니다. 복구가 필요하면 쓰기를 중단하고 현재 레코드와 백업을 비교해 후속 변경을 분리한 뒤 해당 앱의 `members`만 복원하세요(Table은 현재 ETag로 조건부 갱신). 다른 앱이나 API를 통째로 덮어쓰지 마세요. 코드 롤백 전에는 마이그레이션 외에 새로 생성·수정한 앱까지 검사해 **모든** 멤버가 이전 버전에 맞는지 확인하세요.
