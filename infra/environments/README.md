# 환경 선택과 배포 이력

한 환경은 **`TENANT_ID` + `SUBSCRIPTION_ID` + `RESOURCE_GROUP`**으로 식별합니다. 그룹은 Gateway가 속한 그룹입니다. 다른 그룹의 ACR이나 Worker가 관리하는 앱 그룹은 해당 환경의 리소스 목록에 기록합니다. `APPS_RESOURCE_GROUP`은 같은 구독의 이름이며 신규 관리 앱 설치에는 빈 전용 그룹이 필요합니다. 기존 수동 모드에서는 공백·누락 시 `RESOURCE_GROUP`을 사용합니다. 그룹 변경은 자동 이관이나 이력 초기화가 아닙니다. 같은 그룹에 Gateway가 여러 개라면 앱 이름을 명시하고 상태·이력·업데이트를 앱별로 구분합니다.

```text
infra/environments/
├── README.md                         # Git 포함
├── deployment-template.md            # Git 포함
├── index.json                        # 로컬 프로필 등록부
└── <profile>/
    ├── .env                          # 로컬 입력값
    ├── deployments.md                # 로컬 검증 상태와 이력
    └── foundation.bicep              # 선택: 환경별 기반 리소스
```

## 1. 환경 등록

1. `infra/environments/<profile>/`을 만듭니다. 이름은 영문·숫자로 시작하고 영문·숫자·`_`·`-`만 사용합니다. 대소문자만 다른 중복 등록은 금지합니다. [gwctl](../../manual/gateway-management-cli.md#프로필-전환과-인증-상태)을 사용하는 경우 같은 프로필 이름을 쓰되 인프라 등록에 gwctl 설치나 로그인이 필요하지 않습니다.
2. 새 프로필에만 [`.env.example`](../.env.example)을 `.env`로, [기록 양식](deployment-template.md)을 `deployments.md`로 복사합니다. 이력 상단의 `## 환경 정보`에서 프로필·Tenant ID·Subscription ID·Resource Group·Gateway를 각 줄에 기입합니다. 필드명을 유지하고 값에 따옴표나 백틱을 넣지 않습니다.
3. `infra/environments/index.json`에 아래 형식으로 등록합니다. 프로필 하나는 한 Gateway만 가리킵니다. 기존 파일이나 등록을 덮어쓰지 않습니다.

```json
{
  "environments": [
    {
      "profile": "team-dev",
      "tenantId": "<tenant-id>",
      "subscriptionId": "<subscription-id>",
      "resourceGroup": "<resource-group>",
      "gatewayAppName": "<gateway-app-name>"
    }
  ]
}
```

등록부와 프로필 폴더는 로컬 전용입니다. 실제 파일이 `git status`에 나타나면 작업을 멈추고 제외 규칙을 확인하세요. Git에 없는 자료는 접근 권한이 제한된 저장소에 별도 백업합니다. 비밀값·토큰·SAS는 기록하지 않습니다.

## 2. 배포 전 대조

1. 프로필을 명시하고 폴더명·등록부·이력의 프로필 및 등록부·`.env`·이력의 테넌트, 구독, Gateway 그룹과 앱 이름을 정확히 대조합니다. 미등록·중복·누락·불일치 시 중단합니다. Azure 현재 구독이나 gwctl 기본 프로필로 자동 선택하지 않습니다. `gwctl` 호출에도 같은 `--profile`을 명시합니다.
2. [배포 가이드 3절](../../manual/app-deployment-guide.md#3-변수와-도우미-함수)에서 Azure CLI의 실제 테넌트·구독과 그룹을 확인합니다. 신규 그룹이 없으면 생성 계획과 승인부터 확인합니다. 조회 실패를 미생성으로 간주하지 않습니다.
3. 기본 구성은 구독과 Gateway 인증이 같은 테넌트를 사용합니다. 대상 디렉터리의 앱 등록, 관리 ID, 역할 할당, Key Vault 및 선택적 Graph 동의를 확인합니다. 다른 테넌트의 사용자·그룹 Object ID를 복사하지 않습니다.
4. 실제 리비전·트래픽·이미지 digest를 기록과 비교합니다. 불일치하면 적용을 중단하고 원인을 확인합니다. Azure 상태를 검증한 후에만 차이를 이력에 남기고 현재 상태를 바로잡습니다.

저장소 루트에서 다음 명령으로 로컬 대상만 확인할 수 있습니다. [관리 앱 수동 준비](../../manual/gateway-worker-guide.md)는 이 검사를 자동 실행합니다. 다른 배포 명령의 변수는 직접 지정해야 합니다.

```powershell
. .\infra\scripts\verify-common.ps1
$target = Get-EnvironmentProfile 'team-dev'
$target.GATEWAY_APP_NAME
```

## 3. 업데이트와 롤백

- [공통 변경 목록](../CHANGELOG.md)의 Update ID별로 환경의 기능과 적용 조건을 확인합니다. 적용 대상인데 검증 기록이 없으면 `Pending`, 대상이 아니면 근거와 함께 `N/A`로 기록합니다. 환경 고유 작업은 `LOCAL-`로 구분합니다.
- `Pending` → `Applied` → `Verified` 순서로 관리합니다. 승인·권한 부족이나 검증 실패는 `Blocked`로 표시하고 원인과 다음 조치를 남깁니다. 적용 성공만으로 검증 완료로 간주하지 않습니다.
- 운영자 승인 후 적용하고 서비스 동작을 검증합니다. 변경 전후 값과 결과는 **추가 기록**하고 현재 상태는 마지막 검증값으로 갱신합니다. 롤백 시 복구 결과를 별도 기록하고 되돌린 변경은 `Pending` 또는 `Blocked`로 다시 엽니다.

## 4. 테넌트 이전

동일 구독의 테넌트가 바뀌면 일반 업데이트를 중단합니다. 기존 이력을 보존하고 새 프로필에서 [구독 디렉터리 이전 절차](https://learn.microsoft.com/azure/role-based-access-control/transfer-subscription)에 따라 RBAC, 관리 ID, Key Vault, 앱 등록과 멤버 매핑을 재검토합니다. 검증 전에는 이전 환경의 `Verified` 상태를 승계하지 않습니다.
