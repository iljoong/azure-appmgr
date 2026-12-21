# 환경 선택과 배포 이력

한 환경은 **`TENANT_ID` + `SUBSCRIPTION_ID` + `RESOURCE_GROUP`**으로 식별합니다. 그룹은 Gateway가 속한 그룹입니다. 다른 그룹의 ACR이나 Worker가 관리하는 앱 그룹은 해당 환경의 리소스 목록에 기록합니다. `APPS_RESOURCE_GROUP`은 같은 구독의 이름이며 공백·누락 시 `RESOURCE_GROUP`을 사용합니다. 그룹 변경은 자동 이관이나 이력 초기화가 아닙니다. 같은 그룹에 Gateway가 여러 개라면 앱 이름을 명시하고 상태·이력·업데이트를 앱별로 구분합니다.

```text
infra/environments/
├── README.md                         # Git 포함
├── deployment-template.md            # Git 포함
├── index.json                        # 로컬 별칭
└── <tenant-id>/<subscription-id>/<resource-group>/
    ├── .env                          # 로컬 입력값
    └── deployments.md                # 로컬 검증 상태와 이력
```

## 1. 환경 등록

1. 운영자가 확인한 두 GUID와 그룹 이름으로 폴더를 만듭니다. 같은 이름의 대소문자만 바꾼 중복 경로를 만들지 않습니다.
2. 새 환경에만 [`.env.example`](../.env.example)을 `.env`로, [기록 양식](deployment-template.md)을 `deployments.md`로 복사합니다. 두 파일의 대상 정보를 채웁니다. 기존 파일은 덮어쓰지 않습니다.
3. 별칭이 필요하면 `infra/environments/index.json`의 `environments` 배열에 다음 형식으로 등록합니다. 별칭은 중복 없이 하나의 환경만 가리켜야 합니다. 실제 값으로 바꾸고, 경로나 ID가 충돌하면 선택을 중단합니다.

```json
{
  "environments": [
    {
      "alias": "team-dev",
      "tenantId": "<tenant-id>",
      "subscriptionId": "<subscription-id>",
      "resourceGroup": "<resource-group>"
    }
  ]
}
```

현재 별칭 조회와 `.env` 로드는 **수동**입니다. 별칭은 검색용이며 배포 승인이나 Azure 로그인 대상을 대신하지 않습니다. 실제 파일이 `git status`에 나타나면 작업을 멈추고 제외 규칙을 확인하세요. Git에 없는 자료는 접근 권한이 제한된 저장소에 별도 백업합니다. 비밀값·토큰·SAS는 기록하지 않습니다.

## 2. 배포 전 대조

1. 별칭을 사용했다면 인덱스, 폴더 경로, `.env`, 이력의 세 값과 Gateway 이름을 대조합니다. 현재 선택된 구독이나 최근 작업 환경을 대신 사용하지 않습니다.
2. [배포 가이드 3절](../../manual/app-deployment-guide.md#3-변수와-도우미-함수)에서 Azure CLI의 실제 테넌트·구독과 그룹을 확인합니다. 신규 그룹이 없으면 생성 계획과 승인부터 확인합니다. 조회 실패를 미생성으로 간주하지 않습니다.
3. 기본 구성은 구독과 Gateway 인증이 같은 테넌트를 사용합니다. 대상 디렉터리의 앱 등록, 관리 ID, 역할 할당, Key Vault 및 선택적 Graph 동의를 확인합니다. 다른 테넌트의 사용자·그룹 Object ID를 복사하지 않습니다.
4. 실제 리비전·트래픽·이미지 digest를 기록과 비교합니다. 불일치하면 적용을 중단하고 원인을 확인합니다. Azure 상태를 검증한 후에만 차이를 이력에 남기고 현재 상태를 바로잡습니다.

## 3. 업데이트와 롤백

- [공통 변경 목록](../CHANGELOG.md)의 Update ID별로 환경의 기능과 적용 조건을 확인합니다. 적용 대상인데 검증 기록이 없으면 `Pending`, 대상이 아니면 근거와 함께 `N/A`로 기록합니다. 환경 고유 작업은 `LOCAL-`로 구분합니다.
- `Pending` → `Applied` → `Verified` 순서로 관리합니다. 승인·권한 부족이나 검증 실패는 `Blocked`로 표시하고 원인과 다음 조치를 남깁니다. 적용 성공만으로 검증 완료로 간주하지 않습니다.
- 운영자 승인 후 적용하고 서비스 동작을 검증합니다. 변경 전후 값과 결과는 **추가 기록**하고 현재 상태는 마지막 검증값으로 갱신합니다. 롤백 시 복구 결과를 별도 기록하고 되돌린 변경은 `Pending` 또는 `Blocked`로 다시 엽니다.

## 4. 기존 이력과 테넌트 이전

기존 `infra/.env`와 `infra/deployments.md`는 이관 전 원본입니다. 두 파일이 같은 환경이라는 보장은 없습니다. 각 기록의 대상과 날짜를 Azure 리소스 ID·리비전 및 운영자 확인으로 대조하고 확인된 항목만 해당 환경에 복사합니다. 출처와 이관일을 남기고 미확인 항목은 원본에 보존합니다.

동일 구독의 테넌트가 바뀌면 일반 업데이트를 중단합니다. 이전 폴더는 보존하고 새 테넌트 경로에서 [구독 디렉터리 이전 절차](https://learn.microsoft.com/azure/role-based-access-control/transfer-subscription)에 따라 RBAC, 관리 ID, Key Vault, 앱 등록과 멤버 매핑을 재검토합니다. 검증 전에는 이전 환경의 `Verified` 상태를 승계하지 않습니다.
