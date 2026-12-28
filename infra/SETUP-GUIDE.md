# 운영자와 AI를 위한 환경별 구축·업데이트

**처음 설치할 때는 아래 두 표를 한 번 검토하고 [환경별 기록 양식](environments/deployment-template.md)에 결정과 승인 범위를 남깁니다.** 이후에는 해당 환경의 `.env`와 실제 Azure 상태를 비교하고, 변경이 있거나 승인이 남은 항목만 다시 검토합니다. 이 문서는 직접 배포 절차입니다. `.env`를 작성해도 리소스나 권한이 자동으로 생성되지는 않습니다.

## 1. 배포 전에 결정할 사항

| 결정 | 신규 환경 권장 시작점 | 별도 확인 또는 승인 |
| --- | --- | --- |
| 배포 대상 | 구독과 인증 테넌트를 동일하게 사용. 테넌트 → 구독 → Gateway 그룹 순으로 폴더 생성 | 세 값 중 하나라도 다르면 중단. 테넌트 이전은 신규 권한 검토 필요 |
| 기반 리소스 | 기존 리소스 우선. 신규는 Workload Profiles 환경의 Consumption, 외부 HTTPS, ACR Basic + RBAC | 인터넷 공개 여부, 리전·비용·로그 수집 및 보존 정책 결정. 사내 전용이면 내부 ingress와 운영자 접근 경로부터 설계 |
| 네트워크 | 사설 연결이 필요하면 ACA 전용 서브넷과 PE 서브넷 분리 | Key Vault·Table별 사설 연결과 공용 접근 차단 여부를 **각각** 결정 |
| 사용자 로그인 | 단일 테넌트 Web 앱, 운영 URI, Gateway 전용 UAMI와 FIC | 최초 `Gateway.Admin` 사용자 또는 그룹, 개발자 역할 필요 여부, Web 앱 자격 증명 관리 권한 확인 |
| `gwctl` | 기본 배포에 관리 API와 공개 CLI 앱 포함 | Web 앱의 위임 범위에 대한 관리자 동의. Worker나 Graph 권한과 무관 |
| Graph UPN 조회 | 기본 끔. UPN과 Object ID를 함께 입력하면 Graph 불필요 | 자동 조회 시 Gateway 관리 ID에 테넌트 전체 사용자 프로필 읽기 권한을 별도로 승인 |
| 개발 앱 배포·GitHub | Worker Job·고정 ACR Task·Queue·Blob·배포 Table은 기본 포함. GitHub는 기본 제외 | [그룹 선택·이관](README.md#개발-앱-공용-그룹-전환)과 레지스트리 공유 범위를 검토. `APPS_RESOURCE_GROUP`은 같은 구독의 이름만 입력하며 비우면 `RESOURCE_GROUP` 사용. 공통 그룹에서는 Worker 권한이 Gateway까지 포함됨 |

### 한 번만 입력할 값과 조회할 값

| 시점 | [`.env.example`](.env.example)에 기록할 값 | 직접 입력하지 않아도 되는 값 |
| --- | --- | --- |
| 환경 등록 | `TENANT_ID`, `SUBSCRIPTION_ID`, `RESOURCE_GROUP`, `RESOURCE_PREFIX`, `ACA_ENV_NAME`, `GATEWAY_APP_NAME`, `ACR_NAME` | 기본 Vault는 `<prefix>-kv`, Storage는 접두사의 하이픈 제거 후 앞 18자를 소문자로 바꾸고 `reg` 추가. 접두사는 최대 21자 |
| 기반 구성 | `LOCATION`, `ACR_PERMISSION_MODE`, 다른 그룹의 ACR이면 `ACR_RESOURCE_GROUP` | 기존 ACA 리전, ACR 그룹·로그인 서버·권한 모드는 Azure에서 조회. `LegacyRegistryPermissions` → `rbac`, `AbacRepositoryPermissions` → `abac` |
| 사설 연결 선택 | `VNET_NAME`, `ACA_INFRASTRUCTURE_SUBNET_NAME`, `PRIVATE_ENDPOINT_SUBNET_ID` | PE용 서브넷 이름으로 아래 명령을 실행해 전체 ID 획득. DNS 영역 ID는 생성 결과 또는 기존 영역에서 조회 |
| 인증 및 기능 | `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_AUTH_MODE`, `MANAGEMENT_API_ENABLED`, 활성화 시 `MANAGEMENT_CLI_CLIENT_ID`, `REGISTRY_MEMBER_GRAPH_ENABLED` | 관리 ID의 client/principal ID, Table URL은 Bicep 출력 사용. Vault URI는 호환·롤백용. 앱 pull ID 기본 이름은 `<prefix>-acr-pull-mi`이며 이름만 지정해도 ID가 생성되는 것은 아님 |
| 개발 앱 배포 | `DEPLOYMENTS_ENABLED=true`, `DEPLOYMENT_MANAGED_APPS=`(빈 목록), `DEPLOYMENT_ACA_TAGS_VERIFIED=false`, `DEPLOYMENT_SINGLE_WRITER_VERIFIED=false`, 빌드한 `DEPLOYMENT_HELPER_IMAGE`·`DEPLOYMENT_WORKER_IMAGE`의 digest 참조 | Gateway·Worker가 같은 허용목록과 검증 값을 사용. [관리 태그와 단일 작성자 검증](README.md#개발-앱-공용-그룹-전환)이 모두 끝나기 전에는 배포 차단. Queue·Blob URL, Task ID·ACR 리전과 앱 그룹 ARM ID는 `deployment.bicep` 출력 |
| 최초 ACA 자동 준비(선택) | `DEPLOYMENT_AUTO_PREPARE=false`, `DEPLOYMENT_RESERVED_APPS=`, Worker 전용 `DEPLOYMENT_BOOTSTRAP_IMAGE=` | [전환 승인](../manual/gateway-worker-guide.md#자동-준비-전환과-중단) 후에만 전용 그룹·양쪽 예약 목록·초기 이미지 digest를 지정하고 활성화. 빈 명시 목록도 접수 가능 |
| 자동 준비 앱의 관리자 삭제 | `DEPLOYMENT_AUTO_DELETE=false` | [전용 그룹 격리와 삭제 검증](../manual/gateway-worker-guide.md#관리-앱-삭제와-복구) 후 양쪽 `deploymentAutoDelete=true` 지정. 수동 비활성화와 별개 |
| 전체 관리 앱 수동 비활성화 | `DEPLOYMENT_MANUAL_DEACTIVATE` 생략 시 자동 준비 환경에서 `true` | [전용 그룹 검증·별도 승인](README.md#리비전-비활성화-선택) 전에는 양쪽 `deploymentManualDeactivate=false` 명시. 자동 정리는 열리지 않음 |
| 앱별 수동 비활성화 및 자동 정리 | `DEPLOYMENT_CLEANUP_APPS=`(기본 빈 목록) | 명시 관리 앱의 부분집합만 양쪽 `deploymentCleanupApps`에 전달. 제외 시 앱별 Worker 역할 별도 회수 |

기존 환경의 설정을 복사해 시작하지 않습니다. 실제 사용자·그룹 Object ID는 대상 디렉터리에서 조회하고 비밀값은 `.env`나 이력에 넣지 않습니다.

## 2. 선행 리소스와 권한

1. **운영자:** [환경 등록](environments/README.md) 후 `az account show`와 `az group show`로 대상을 대조합니다. 구독에 `Microsoft.App`, `Microsoft.ContainerRegistry`, `Microsoft.Network`, `Microsoft.KeyVault`, `Microsoft.Storage`, `Microsoft.ManagedIdentity` 및 로그 사용 시 `Microsoft.OperationalInsights` 등록 여부와 리전 할당량을 확인합니다. 그룹을 생성해야 한다면 구독 범위 승인부터 받습니다.
2. **운영자·AI:** 구독 정책, 공용 접근 제한, 이름 충돌을 확인합니다. 신규 이름만 `az acr check-name`, `az keyvault check-name`, `az storage account check-name`으로 확인합니다. 이름이 사용 중이면 본인 환경의 재사용 대상인지 먼저 확인합니다.
3. **네트워크 담당자:** [Workload Profiles 환경](https://learn.microsoft.com/azure/container-apps/custom-virtual-networks)은 최소 `/27` 크기의 **전용** 서브넷에 `Microsoft.App/environments` 위임이 필요합니다. 이미 올바르게 위임됐다면 변경하지 않습니다. PE용은 별도 서브넷에 목적 `Default`, 위임 없음으로 준비합니다.
4. **운영자:** 기존 모듈은 ACA 환경과 ACR을 참조만 합니다. 없으면 Portal 또는 승인된 조직 IaC에서 위 표의 설정으로 생성하고 둘 다 `Succeeded`인지 확인합니다. ACR 관리자 계정은 필요 없습니다. ACA 기본 도메인이 확정된 후 Web URI를 설정합니다.

사설 연결을 선택했다면 아래처럼 **조회만** 합니다. VNet이 다른 그룹에 있으면 해당 그룹명을 사용합니다.

```powershell
$peSubnetId = az network vnet subnet show --subscription $subscriptionId `
  -g '<VNet 리소스 그룹>' --vnet-name '<VNET_NAME>' -n '<PE 서브넷 이름>' --query id -o tsv
if ($LASTEXITCODE -ne 0 -or !$peSubnetId) { throw 'PE subnet lookup failed' }
$peSubnetId
```

`PRIVATE_ENDPOINT_SUBNET_ID`는 `/subscriptions/.../virtualNetworks/.../subnets/...` 형식입니다. `privatelink.vaultcore.azure.net`과 `privatelink.table.core.windows.net`의 기존 VNet 링크를 먼저 확인하고 필요한 영역만 만듭니다. PE `Approved`, 사설 A 레코드, 실제 VNet 내부 이름 해석과 접근을 각각 확인합니다. **현재 Vault·Storage Bicep은 공용 접근을 `Enabled`로 선언합니다.** 사설 전용 정책이면 기존 템플릿을 그대로 적용하지 않습니다.

### 권한과 동의를 구분하는 기준

| 대상 | 필요한 권한 또는 작업 | 완료 기준 |
| --- | --- | --- |
| 배포자 | 대상 그룹 리소스 쓰기(예: Contributor)와 필요한 범위의 역할 할당 권한(예: Role Based Access Control Administrator). 별도 ACR 그룹·VNet·DNS 범위도 확인 | What-If와 실제 대상 범위 대조. Azure Owner도 Entra 관리자 권한을 자동으로 얻지 않음 |
| Gateway 관리 ID | 레지스트리 Storage `Storage Table Data Contributor`, ACR pull, Vault 참조 시에만 `Key Vault Secrets User` | FIC subject와 역할에는 **principal ID**, 런타임 `AZURE_CLIENT_ID`에는 **client ID** 사용 |
| 별도 앱 pull ID | RBAC이면 ACR `AcrPull`, ABAC이면 대상 저장소 조건부 `Container Registry Repository Reader` | Gateway의 이미지 pull 권한도 같은 모드 사용. 앱 ID에 Vault·Table 권한을 복사하지 않음 |
| 기본 배포 플랫폼 | Gateway: Blob 업로드·위임 키·Queue 송신·고정 Task 제출. Worker: Queue 처리·Table 갱신·ACR 결과 읽기·앱 그룹 ACA 갱신·리비전 조회·환경 join·pull ID 연결. Task: Blob 읽기·ACR 이미지 쓰기 | [`deployment.bicep`](deployment.bicep)이 필요한 ID·역할·리소스를 통합. Worker·앱 pull ID는 공유 ACR 읽기, Task는 공유 ACR 쓰기(RBAC 또는 ABAC)를 사용. Gateway에는 ACR 이미지 쓰기나 구독 Owner를 주지 않음 |
| Web 앱과 관리자 | [Web 앱 등록](../manual/app-deployment-guide.md#41-entra-게이트웨이-앱-등록) 후 엔터프라이즈 앱에서 `Gateway.Admin` 할당 | 운영 `https://<FQDN>/auth/callback`과 `https://<FQDN>/` 등록. 재로그인 후 `/auth/me`의 역할과 관리자 페이지 확인 |
| CLI 사용 시 | [Web 앱에 `api://<Web client ID>`와 `Gateway.Management.ReadWrite` 노출](../manual/gateway-management-cli.md#운영자-web과-cli의-관리-권한-공유하기), 토큰 v2, 공개 CLI 앱에 `http://localhost` 및 위임 권한 요청 | **요청과 관리자 동의는 별개**. 해당 범위에 동의 후 `gwctl auth login`, `gwctl apps list` 확인. CLI 비밀·별도 관리 API 앱 불필요 |
| Graph 사용 시 | [Gateway 관리 ID에 Graph `User.Read.All` Application 역할 부여](../manual/registry-member-migration.md). Web·CLI 앱의 위임 권한이 아님 | 관리 ID 생성 후 할당을 재조회하고 `Gateway.Admin`이 실제 UPN과 OID를 대조. 토큰 캐시로 반영이 지연될 수 있음 |

## 3. 실행 순서와 승인 지점

1. **환경 선택 — 운영자.** [환경 등록 절차](environments/README.md)에 따라 `infra/environments/<tenant-id>/<subscription-id>/<resource-group>/`을 선택합니다. 최초 등록은 [입력 예시](.env.example)와 [이력 양식](environments/deployment-template.md)을 복사합니다. 기존 이력은 대상 확인 후에만 이관합니다.
2. **대상 확인 — 운영자·AI.** [사전 준비와 변수 설정](../manual/app-deployment-guide.md#2-사전-준비)에 따라 환경 파일과 Azure의 세 값을 대조합니다. 인증 테넌트는 구독 테넌트와 같아야 합니다. 테넌트 변경은 일반 업데이트가 아닌 [이관](environments/README.md#4-기존-이력과-테넌트-이전)으로 처리합니다.
3. **작업 선정 — AI 초안, 운영자 승인.** 신규 설치는 [최초 플랫폼 구성](../manual/app-deployment-guide.md#4-최초-플랫폼-구성)의 Entra 앱 등록·역할·네트워크 전제를 확인합니다. 업데이트는 [공통 변경 목록](CHANGELOG.md)과 환경별 Pending Updates를 대조합니다. 현재 이미지 digest, 리비전과 트래픽을 조회해 복구 기준을 확보합니다.
4. **변경 검토 — 운영자.** 권한 변경, 예상 비용과 Bicep What-If를 검토합니다. Entra 동의 등 미리 보기에 포함되지 않는 변경도 별도 승인을 받습니다. 승인 범위를 벗어나면 중단합니다.
5. **적용 — 승인된 작업만.** 신규는 Web 등록 → 관리 ID·권한 → Web 앱에 FIC 등록 → ACR 빌드 → Table → [기본 개발 앱 배포 플랫폼](../manual/app-deployment-guide.md#471-기본-개발-앱-배포-플랫폼) → [Gateway 최초 배포](../manual/app-deployment-guide.md#48-게이트웨이) 순입니다. 신규 `fic`는 로그인용 Vault 및 관련 공급자·이름·사설 연결 준비를 생략합니다. Job 준비 후 Gateway 접수를 엽니다. Graph를 승인했다면 관리 ID 생성 직후 역할을 부여합니다. 기존 환경은 [FIC 전환과 복귀](../manual/app-deployment-guide.md#fic-전환과-복귀)를 따릅니다.
6. **검증 및 기록 — 운영자·AI.** [서비스 검증](../manual/app-deployment-guide.md#411-검증) 후 실제 트래픽과 로그인, 대상 앱을 확인합니다. 실패 시 [롤백 절차](README.md#리비전-고정과-롤백)에 따라 승인된 이전 상태로 복구하고 재검증합니다. 환경별 `deployments.md`에 결과를 추가하고 마지막 검증 상태 및 Update ID별 잔여 작업을 갱신합니다.

## 4. 재작업을 줄이는 확인 사항

| 증상 | 조치 |
| --- | --- |
| 관리 ID를 생성하는 What-If에서 `AcrPull`이 `Unsupported` | 성공으로 보지 않습니다. 승인된 ID를 먼저 준비한 뒤 실제 principal ID로 `acr-pull-role.bicep`을 별도 미리 보기하고 대상 ACR·역할·조건을 대조합니다. |
| 배포 플랫폼 What-If에서 앱 그룹 없음 또는 중첩 RBAC `Unsupported` | `apps-group.bicep`에 선택한 `appsResourceGroupName`과 `location`을 주고 Worker ID를 생략해 그룹부터 준비합니다. Worker ID와 고정 Task를 준비한 뒤 실제 principal ID로 `deployment-acr-access.bicep`, `deployment-pull-access.bicep`, `deployment-platform.bicep`, 필요 시 `app-writer-assignment.bicep`을 별도 미리 보기합니다. 미리 보기되지 않은 역할을 승인된 것으로 간주하지 않습니다. |
| Table PE가 있으니 업로드도 사설 경로라고 판단함 | Blob·Queue는 Table PE를 공유하지 않습니다. Gateway·Worker·ACR Task 각각의 Blob·Queue·Table DNS와 방화벽 경로를 확인합니다. 사설 전용 Storage는 Blob·Queue PE와 DNS, ACR Task의 VNet 접근 경로를 별도로 준비해야 합니다. |
| 기존 앱 등록이 있는데 새로 만들려 함 | Client ID로 기존 등록과 서비스 주체부터 확인합니다. URI·역할 목록을 병합하고 기존 비밀을 초기화하지 않습니다. 만료일·교체 담당자를 이력에 남깁니다. |
| ARM은 성공했으나 Gateway가 시작되지 않음 | 리비전·replica와 콘솔 로그에서 설정 오류를 확인합니다. 불리언 환경변수는 소문자 `true`/`false`입니다. ARM `string(bool)`은 `False`처럼 전달될 수 있어 `gateway.bicep`의 명시적 문자열 변환을 유지합니다. |
| Graph를 켰지만 화면에는 비활성 | `latestRevisionName`이 아니라 실제 트래픽을 받는 리비전의 플래그를 확인합니다. 같은 이미지·설정의 정상 후보가 0%라면 중복 생성하지 말고 후보 URL에서 검증한 후 승인된 트래픽만 전환합니다. |
| `/healthz`는 정상이나 기능 검증이 남음 | `status`, `registry`, `release`는 기본 확인입니다. 로그인·관리자 역할, CLI 동의, 실제 Graph 조회는 별도입니다. 가상 UPN의 `MEMBER_NOT_FOUND`는 실제 사용자 매핑 성공이 아닙니다. 미확인은 `Pending` 또는 `Applied`로 남깁니다. |

전환 전에 이미지 digest와 기존 트래픽 전체를 기록합니다. 새 리비전이 `Healthy`이고 스모크가 통과한 뒤 전환하고, 운영 URL을 재검증합니다. 실패하면 이전 정상 리비전의 가중치를 복원합니다. 최초 설치에 정상본이 없으면 실패본으로 복귀하지 않습니다. 트래픽 복원은 Entra 권한이나 네트워크 설정을 되돌리지 않습니다.
