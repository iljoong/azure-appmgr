# ACA 앱 매니저 인프라와 배포

이 디렉터리는 기존 Azure Container Apps(ACA) 환경과 Azure Container Registry(ACR)에 새 **ACA 앱 매니저**를 배포하는 Bicep 모듈과 릴리스 도구를 제공합니다. 앱 매니저는 `gateway/`의 Node.js BFF/Gateway 서버이고, 클라이언트 앱은 별도의 내부 Container App입니다. 신규 배포 명령은 [Azure 배포 가이드](../manual/app-deployment-guide.md)를 참고하세요. 실제 배포 현황과 변경 이력은 Git에 포함하지 않는 로컬 [환경별 `deployments.md`](../infra/environments/README.md)에서 관리합니다.

| 배포 목적 | 사용할 절차 |
| --- | --- |
| 환경 등록·선택 및 업데이트 | [운영자·AI 시작 가이드](SETUP-GUIDE.md) → [환경별 이력](environments/README.md)과 [공통 변경 목록](CHANGELOG.md) 대조 |
| 빈 구독 또는 새 테넌트에서 시작 | [배포 전 결정표](SETUP-GUIDE.md#1-배포-전에-결정할-사항)에서 기능과 승인 범위를 확정하고 ACA 환경과 ACR을 준비합니다. [구축 실행 계획](../docs/superpowers/plans/2026-12-18-new-tenant-infra.md)은 자동화 진행 범위를 설명합니다. |
| 새 앱 매니저 인스턴스 구축 | [아래 사전 확인](#신규-앱-매니저-배포) 후 [최초 플랫폼 구성](../manual/app-deployment-guide.md#4-최초-플랫폼-구성) |
| 기존 앱 매니저에 클라이언트 앱 추가 | [스타터 README](../apps/starter-template/README.md)와 [새 앱 배포](../manual/app-deployment-guide.md#7-새-앱-배포). 앱 매니저 재배포 불필요 |
| 앱 소스 업로드 검증용 Blob 준비 | [소스 업로드 스토리지](#소스-업로드-스토리지). 기존 Storage 계정 또는 Gateway 재배포 불필요 |
| Blob 업로드와 클라우드 배포 경로 검증 | [운영자 검증](../manual/app-deployment-guide.md#71-blob-소스-클라우드-배포-검증)은 PowerShell 7 절차입니다. 제품의 배포 API·작업자가 이를 실행하지 않습니다. |
| 기존 배포의 업데이트·롤백 | [정적 앱 업데이트](../manual/app-deployment-guide.md#5-정적-앱-업데이트), [앱 매니저 업데이트](../manual/app-deployment-guide.md#6-게이트웨이-업데이트), [리비전 고정](#리비전-고정과-롤백) |

## 폴더 안내

| 경로 | 용도 |
| --- | --- |
| 루트 `*.bicep` | [기본 배포 모듈](#bicep과-릴리스-도구)과 [선택형 클라우드 배포](#개발-앱-클라우드-배포-플랫폼선택). 전체 파일을 일괄 배포하지 않습니다. |
| [`scripts/`](scripts/) | 운영자 검증용 PowerShell·Bash 스크립트와 중계 인수 시험 권한 설정 |
| [`build-input/`](build-input/), [`deployment-task.yaml`](deployment-task.yaml) | 선택형 ACR Task의 빌드 입력 처리 이미지와 단계 정의. Python 테스트는 이미지 소스와 함께 관리합니다. |
| [`tests/`](tests/) | Node 테스트. 저장소 루트에서 `node --test infra/tests/*.test.mjs` 실행 |
| [`.env.example`](.env.example) | 환경별 `.env` 원본. PowerShell 명령은 자동으로 읽지 않습니다. |
| [`environments/`](environments/README.md) | `<tenant-id>/<subscription-id>/<resource-group>/` 아래 `.env`와 `deployments.md`를 관리합니다. 별칭 `index.json`과 실제 환경 파일은 Git에서 제외합니다. |
| [`CHANGELOG.md`](CHANGELOG.md) | 공통 Update ID와 적용 조건. 실제 반영 결과는 환경별 Pending Updates에서 관리합니다. |

**GitHub 연동은 선택 사항입니다.** 직접 배포에서는 GitHub Environment, OIDC, Actions를 설정하지 않습니다. 현재 개발자 페이지의 스타터 다운로드와 `gwctl apps create`는 [GitHub Release](#github-release)를 이용하므로, GitHub 없이 시작할 때는 [로컬 스타터 소스](../apps/starter-template/README.md)를 사용합니다.

## 배포 구성

| 구성 | 실제 동작 |
| --- | --- |
| ACA 앱 매니저 | 외부 HTTPS ingress, 포트 `3000`, 단일 replica. Entra 로그인·세션, 앱과 API 라우팅, 레지스트리 관리 담당 |
| 클라이언트 앱 | 앱별 내부 HTTPS ingress, nginx 포트 `8080`. 게이트웨이의 `/app/{app}/` 경로로 이용하며 기본 스타터는 별도 백엔드 API가 필요하지 않음 |
| 레지스트리·배포 Storage | Azure Table의 `apps`, `apis`, `deployments`, Storage Queue `deployments`, 비공개 Blob 컨테이너 `upload`. 관리 ID 인증, 공유 키 비활성 |
| 기본 개발 앱 배포 | ACA Worker Job·고정 ACR Task·빌드 입력 이미지·전용 관리 ID와 최소 RBAC. 신뢰 팀의 개발 앱을 같은 구독의 `test-app-rg`에 배포. GitHub 연동은 불필요 |
| 앱 매니저 인증 | Entra Web 앱의 client secret은 Key Vault에서 관리. 앱 매니저는 버전 없는 secret URI를 자기 관리 ID로 참조 |

## 신규 앱 매니저 배포

1. 대상 구독·테넌트, 리소스 그룹, 기존 ACA 환경과 ACR, 새 앱 매니저 이름을 확인합니다. Bicep은 ACA 환경을 배포 대상 리소스 그룹에서 참조하고, ACR은 같은 구독의 다른 그룹을 `registryResourceGroup`으로 지정할 수 있습니다. `location`은 ACA 환경의 리전입니다. 외부 ingress, ACR 빌드·pull, Key Vault·Table 네트워크 경로가 대상 환경의 정책에서 허용되는지도 확인합니다.
2. [Entra 앱 등록과 역할](#entra-앱-등록과-역할)을 준비합니다. 새 앱 매니저의 공개 HTTPS origin과 Entra Web 리디렉션의 origin은 일치해야 합니다.
3. Key Vault → 앱 매니저 관리 ID와 권한 → Entra client secret 저장 → 앱 매니저 이미지 게시 → 레지스트리 Storage → [`deployment.bicep`](deployment.bicep)의 기본 개발 앱 배포 플랫폼 → `gateway.bicep` 순서로 진행합니다. Job과 Task가 준비된 후에만 Gateway 접수를 엽니다. 앱 이미지 pull용 ID는 앱 매니저 ID와 별도이며, `appPullIdentityId`로 그 이름 또는 전체 리소스 ID를 전달합니다. 배포 플랫폼에는 전체 ID를 전달합니다.
4. 앱 매니저 빌드 컨텍스트는 커밋된 `gateway/` 트리, 스타터 앱은 각 앱 프로젝트 루트입니다. ACR 저장소 이름을 Container App 이름과 맞추고, 실제로 게시된 이미지의 `sha256:` digest를 Bicep에 전달합니다. 운영자가 직접 적용하는 Bicep은 `az deployment group what-if`로 기존 리소스·권한·네트워크·트래픽에 생길 변경을 확인한 뒤 적용합니다.
5. `/healthz`에서 `status: ok`, `registry: ok`, 의도한 `release`를 확인하고 [스모크와 브라우저 검증](../manual/app-deployment-guide.md#411-검증)을 진행합니다. 리비전·트래픽과 확인 결과를 로컬 [환경별 `deployments.md`](../infra/environments/README.md)에 기록합니다.

## Bicep과 릴리스 도구

| 파일 | 용도와 연결 |
| --- | --- |
| [`keyvault.bicep`](keyvault.bicep), [`keyvault-secret.bicep`](keyvault-secret.bicep) | RBAC Key Vault와 Entra client secret. Vault 접미사 `-kv`를 포함해 이름 제한을 충족하도록 `prefix`는 최대 21자. secret 값 대신 `secretUri` 출력을 게이트웨이에 전달 |
| [`gateway-identity.bicep`](gateway-identity.bicep) | 앱 매니저의 이미지 pull과 Key Vault secret 읽기 권한. `gatewayIdentityId`, `gatewayIdentityClientId`, `gatewayPrincipalId` 출력 |
| [`registry.bicep`](registry.bicep) | Table Storage와 `apps`, `apis`. 앱 매니저의 **principal ID**에 `Storage Table Data Contributor` 부여. `tableEndpoint` 출력. `enableSourceUploads=true`이면 소스 업로드 모듈도 적용 |
| [`registry-upload.bicep`](registry-upload.bicep) | 레지스트리 계정에 익명 접근이 금지된 `upload` Blob 컨테이너를 만들고 Gateway 관리 ID에 계정 범위의 `Storage Blob Data Contributor` 부여. `uploadContainerUrl` 출력 |
| [`private-dns-zone.bicep`](private-dns-zone.bicep) | 필요한 경우 `privatelink.vaultcore.azure.net` 또는 `privatelink.table.core.windows.net` 영역과 VNet 연결. 기존 영역이 있으면 재사용 |
| [`gateway.bicep`](gateway.bicep) | 앱 매니저 배포. 관리 ID의 **client ID**를 Table 접근에 사용. 기본 `staticUpstreamSuffix`는 `.internal.<defaultDomain>`. 배포 대상 메타데이터는 개발자 페이지의 `app.config.json` 다운로드에도 사용 |
| [`deployment.bicep`](deployment.bicep) | 기본 신뢰 팀 배포 진입점. 기존 ACA 환경·Storage·ACR·Gateway·앱 pull ID를 재사용하고 Worker ID·고정 Task·Job·Queue·Blob·배포 Table·RBAC를 구성. Gateway에 전달할 `deploymentEndpoints`, `gatewayBuild`, `trustedAppBuilds` 출력 |
| [`deployment-acr-access.bicep`](deployment-acr-access.bicep), [`deployment-pull-access.bicep`](deployment-pull-access.bicep) | ACR 빌드 제출·결과 조회·이미지 읽기/쓰기와 Worker의 지정 pull ID 연결 권한. 다른 그룹의 ACR·pull ID 지원. 개별 What-If에도 사용 |
| [`identity.bicep`](identity.bicep), [`acr-pull-role.bicep`](acr-pull-role.bicep) | 클라이언트 앱용 이미지 pull 관리 ID와 역할. RBAC는 ACR 범위 `AcrPull`, RBAC+ABAC는 `appNames`별 저장소 범위로 제한한 `Container Registry Repository Reader` |
| [`app.bicep`](app.bicep) | 운영자용 내부 정적 앱 배포·리비전 고정. 독립 스타터의 `scripts/deploy.ps1`은 루트 `infra/`가 아닌 [자체 Bicep](../apps/starter-template/.github/skills/azure-deploy/assets/app.bicep)을 사용 |
| [`release.mjs`](release.mjs) | 기존 앱 매니저의 이미지 교체·트래픽 검증·복구 로직 |
| [`github-oidc.bicep`](github-oidc.bicep), [`starter-package.mjs`](starter-package.mjs) | 선택 사항: 각각 GitHub Environment용 연합 자격 증명 구성과 스타터 배포 패키지 검사 |

**프라이빗 네트워크:** 필요한 경우 Key Vault와 Table 각각에 private endpoint와 VNet에서 해석되는 DNS를 준비합니다. 두 Bicep은 `publicNetworkAccess: Enabled`를 선언하므로 private endpoint를 추가했다고 공용 접근이 비활성화되지는 않습니다. 정책상 공용 접근이 금지되거나 기존 리소스가 `Disabled`라면 그대로 재적용하지 말고, 승인된 네트워크 설정과 `what-if` 결과를 먼저 확인하세요.

## 소스 업로드 스토리지

게이트웨이의 소스 업로드 인프라를 준비할 때만 사용합니다. 신규 설치는 `registry.bicep`에 `enableSourceUploads=true`를 전달합니다. 기본값은 `false`이며 기존 Table 레지스트리만 구성합니다. 이 설정은 배포 API나 SAS 발급 기능을 활성화하지 않습니다.

`upload`는 익명 접근을 허용하지 않는 Blob **컨테이너**입니다. `Storage Blob Data Contributor`를 Gateway 관리 ID의 **principal ID**에 계정 범위로 부여하면 User Delegation SAS 발급에 필요한 위임 키를 요청하고 Blob 데이터에 접근할 수 있습니다. Table 역할과 별개이며, ACR Task의 소스 읽기 권한이나 ACA 배포 권한은 포함하지 않습니다.

**기존 계정에는 `registry-upload.bicep`만 적용합니다.** 이 모듈은 기존 계정을 참조하므로 Storage의 공유 키, `publicNetworkAccess`, 방화벽·NSP 설정을 변경하지 않습니다. 같은 principal·계정 범위·역할의 수동 할당이 있으면 그 GUID를 전달해 새 할당을 중복 생성하지 않습니다. 계정 범위 역할이 새로 생기거나 기존 할당의 조건이 달라지는 경우에는 적용 전에 범위와 변경 내용을 승인받으세요.

저장소 루트에서 `$rg`와 `Invoke-Bicep`는 [배포 가이드의 도우미](../manual/app-deployment-guide.md#3-변수와-도우미-함수)를 사용합니다.

```powershell
$storageAccountName = '<registry-storage-account>'
$gatewayIdentityName = '<gateway-managed-identity>'
$storageId = az storage account show -g $rg -n $storageAccountName --query id -o tsv
if ($LASTEXITCODE -ne 0 -or -not $storageId) { throw 'Registry storage lookup failed' }
$gatewayPrincipalId = az identity show -g $rg -n $gatewayIdentityName --query principalId -o tsv
if ($LASTEXITCODE -ne 0 -or -not $gatewayPrincipalId) { throw 'Gateway identity lookup failed' }

$assignments = az role assignment list --assignee-object-id $gatewayPrincipalId --scope $storageId `
  --role 'Storage Blob Data Contributor' --fill-principal-name false -o json
if ($LASTEXITCODE -ne 0) { throw 'Blob role assignment lookup failed' }
$existingRole = $assignments | ConvertFrom-Json | Where-Object scope -eq $storageId
if ($existingRole -and $existingRole.condition) { throw 'Review the existing conditional Blob role before deployment' }

$uploadArgs = @("storageAccountName=$storageAccountName", "gatewayPrincipalId=$gatewayPrincipalId")
if ($existingRole) { $uploadArgs += "existingRoleAssignmentName=$($existingRole.name)" }
$upload = Invoke-Bicep infra\registry-upload.bicep $uploadArgs
$upload.uploadContainerUrl.value
```

출력은 SAS가 없는 컨테이너 URL입니다. Table 전용 private endpoint는 Blob에 적용되지 않습니다. [운영자용 업로드](../manual/app-deployment-guide.md#71-blob-소스-클라우드-배포-검증)는 Azure CLI 로그인 계정의 Blob 쓰기 권한과 네트워크 경로를 사용합니다. 개발자용 SAS 업로드 경로는 별도 검토 대상입니다([클라우드 배포 검토안](../docs/research/gwctl-cloud-app-deployment.md)).

## 개발 앱 클라우드 배포 플랫폼(선택)

**신규 기본 설치에는 포함합니다.** [기본 구성 절차](../manual/app-deployment-guide.md#471-기본-개발-앱-배포-플랫폼)에서 `deployment.bicep`을 적용하고 그 출력을 Gateway에 전달합니다. 이 절의 “선택”은 기존 비활성 설치와 저수준 모듈의 호환성을 뜻합니다. `.env.example`은 `DEPLOYMENTS_ENABLED=true`, 신뢰 팀 모드, CLI 관리 API 활성화를 기본값으로 제공합니다. 신뢰 팀 공유 전제가 맞지 않거나 웹 전용 설치를 명시적으로 선택했다면 플랫폼과 `deploymentEndpoints`를 생략할 수 있습니다. **기존 설치를 설정 없이 자동 활성화하지는 않습니다.** 검증용 ACR Task를 그대로 제품 Task로 등록하지 마세요. 업로드된 Dockerfile을 실행하는 Task는 이 계약에 맞지 않습니다.

1. **신뢰된 이미지·Task.** `infra/build-input/`와 `gateway-worker/`를 각각 독립된 컨텍스트로 빌드·게시하고 digest를 기록합니다. 레지스트리 리소스 그룹에 [`deployment-task.bicep`](deployment-task.bicep)을 배포합니다. `helperImage`는 `registry/repository@sha256:…`, `uploadContainerUrl`은 SAS 없는 HTTPS URL입니다. Task는 고정된 [단계 정의](deployment-task.yaml)를 사용합니다. 다운로드 단계에서 자체 관리 ID와 `If-Match`로 Blob을 읽고, 검사된 일반 파일과 플랫폼 소유 Dockerfile·nginx 설정만 별도 컨텍스트에 씁니다. 업로드된 소스의 배포 스크립트·nginx 설정을 실행 경로로 사용하지 않습니다. 빌드된 앱 자체 및 npm 스크립트는 여전히 신뢰하지 않는 코드입니다.
2. **권한 사전 준비.** 신뢰 팀 모드에서는 Gateway가 지정 Task에 빌드를 제출하고, 작업자는 실행·결과 이미지를 읽습니다. 작업자에는 후보 그룹의 ACA 읽기·쓰기, 환경 join, 지정 pull ID 할당, 작업자 이미지 pull 권한이 필요합니다. Task에는 소스 읽기와 빌드에 필요한 ACR 권한을, 앱에는 별도 이미지 pull ID만 줍니다. ACR의 RBAC/ABAC 모드와 역할 범위를 확인하고 Task·작업자 ID를 앱에 연결하지 않습니다.
3. **큐와 Job.** 환경·Storage·작업자 ID가 있는 그룹에 [`deployment-platform.bicep`](deployment-platform.bicep)을 `what-if` 후 적용합니다. 배포 상태 Table과 Queue 이름은 `deployments`입니다. `location`은 ACA 환경 리전, `taskResourceId`는 앞 단계 출력, `workerImage`는 검증한 이미지의 digest 참조입니다. Gateway의 Blob 업로드·Table·큐 송신과 작업자의 큐 처리·Table 갱신에 필요한 DNS·네트워크 경로를 확인합니다. 신뢰 팀 모드에서는 Gateway가 해당 임시 소스를 정리하므로 `upload/` 전체 삭제 정책을 추가하지 않습니다.
4. **개방 전 검증.** 비운영 Gateway·레지스트리에서 `managementApiEnabled=true`로 설정하고, 위 모듈의 두 URL을 `gateway.bicep`의 `deploymentEndpoints: { queueUrl, uploadContainerUrl }`에 전달합니다. 사용할 업로드 방식(SAS 직접 전송 또는 Gateway 중계)을 개발망에서 확인합니다. 빌드에 제출된 앱 코드에는 Task 자격 증명을 전달하지 않습니다. 후보 검증 실패 시 기존 연결 유지, 작업자 재시작 및 비멤버 요청 거부를 확인하세요. 신뢰 팀 공유 설정은 앱 간 Azure 권한 격리를 제공하지 않습니다.
5. **복구.** `needsOperator`일 때는 재접수하거나 잠금 행부터 삭제하지 않습니다. `deploymentId`에 연결된 ACR run·digest, 실제 ACA 리비전/트래픽, Gateway 앱 ETag와 저장된 직전 상태를 비교합니다. 경쟁 변경이 없다는 것을 확인한 뒤에만 조건부 복구하고, 운영 기록에 근거를 남깁니다. 기능을 내릴 때는 새 접수를 먼저 막고 진행 중인 실행을 대조한 뒤 Job을 중지합니다.

**재배포와 정리:** 앱 행의 `candidateDeploymentId`와 배포 Table의 `target`/`target-alt`는 함께 보존합니다. 시험 Table에서 상시 운영 Table로 옮길 때는 새 접수와 소비를 중지하고 활성 작업이 없는지 확인한 후 현재 후보의 배포 표식·리소스 ID·슬롯을 대조합니다. 빈 운영 Table을 가리키는 것만으로는 인계되지 않습니다. 전환 후 인증된 Gateway에서 새 버전의 HTML·JS·CSS를 확인하고, 캐시 갱신과 이전 후보 요청 종료를 확인한 뒤에만 이전 ACA를 삭제합니다. 해당 리소스가 없어진 것을 확인하고 이전 슬롯만 정확한 ETag로 해제합니다.

**Gateway 관리 ID로 빌드 제출:** `gatewayBuild`의 Task ID·ACR 지역을 지정하고 같은 Task를 쓰는 Job에 `gatewaySubmitsBuild=true`를 설정합니다. 작업자 이미지가 별도 레지스트리에 있으면 `workerRegistryLoginServer`를 지정합니다. Gateway ID에는 대상 ACR의 registry/read, taskRuns/read·write, runs/read 및 **지정 Task 하나에서만** tasks/write를 부여합니다. 작업자는 TaskRun·run·결과 이미지를 읽기만 하면 됩니다. 소스는 Task의 별도 ID가 단일 앱 모드에서는 해당 앱 접두사, 신뢰 팀 모드에서는 아래 공유 범위에서 읽습니다. 신규 앱 등록을 위해 Gateway에 구독 Owner나 ACR 전체 쓰기를 부여하지 않습니다.

`LEASE_LOST`는 배포의 종료 상태가 아닙니다. 기존 큐 메시지의 가시성과 작업 임대가 만료된 뒤 같은 배포 ID의 체크포인트에서 재개합니다. 새 빌드를 제출하거나 임대를 강제로 삭제하지 않습니다. 실패 연습은 운영 앱 행 대신 분리된 시험 행에서 수행하고, 원래 주소·배포 표식 복구와 운영 앱 ETag 불변을 따로 확인합니다.

`deployment-platform.bicep`은 `taskPrincipalId`에 `deployment-task.bicep`의 `sourceReaderPrincipalId`를 받습니다. `upload` 컨테이너 범위에서 Task에 읽기, Gateway에 데이터 권한을 부여하고, Gateway의 위임 키 역할만 계정에 둡니다. 레거시 검증 도구용 계정 범위 Blob Contributor를 이미 부여했다면 이 모듈이 기존 권한을 자동 회수하지 않습니다. 마이그레이션 전에 중복·상속 권한을 별도로 검토하세요.

**후보 ACA 파일럿:** `candidateResourceGroupId`는 `test-starter`의 새 버전을 Gateway에 연결하기 전에 실행하고 점검할 후보 ACA를 모아 두는 그룹입니다. Gateway와 같은 그룹에 쓰기 권한을 주지 않고 시험 리소스의 범위와 정리 대상을 구분합니다. 그룹 지정만으로 접근이 격리되는 것은 아닙니다. 기본 그룹 값은 비어 있고 `pilotEnabled`도 기본 `false`입니다. 이전 `pilotExclusiveWriter` 매개 변수를 사용했다면 새 매개 변수로 교체하세요.

**신뢰 팀 공유 모드:** Gateway와 작업자에 `DEPLOYMENT_TRUSTED_APPS=true`를 함께 설정하고, 작업자는 `DEPLOYMENT_BUILD_SUBMITTER=gateway`를 사용합니다. 기존 Task 관리 ID의 읽기 범위는 `upload` 컨테이너의 `*.tar.gz`로 설정합니다. 앱마다 권한을 추가하지 않습니다. Gateway는 배포 종료 후 해당 소스만 ETag로 삭제합니다(SAS 업로드는 티켓 만료 후, 운영자 확인 대기는 하루 후). `upload` 전체 삭제 규칙은 필요하지 않습니다.

### 개발 앱 공용 그룹 전환

`deployment-platform.bicep`에 `pilotEnabled=true`, `gatewaySubmitsBuild=true`, `trustedAppBuilds=true`를 함께 주면 [구독 모듈](trusted-app-group.bicep)이 `test-app-rg`를 없을 때만 생성합니다(Bicep 0.38.3 이상). 이미 있는 그룹의 위치와 태그는 바꾸지 않습니다. **이 그룹 범위에 작업자의 ACA 읽기·쓰기 권한이 생깁니다. 같은 그룹의 Gateway도 Azure 권한상 수정 대상이므로 신뢰 팀에서만 활성화하세요.** 그룹 생성·역할 정의·할당은 플랫폼 배포 계정이 수행하며 개발자와 작업자에게 그 권한을 주지 않습니다.

1. 기존 설치는 새 접수를 잠시 중단하고 실행 중·대기 중 배포와 미해결 잠금이 없는지 확인합니다. 현재 Job의 `DEPLOYMENT_CANDIDATE_RESOURCE_GROUP_ID`를 이전 그룹 ID로 기록하고, 기존 슬롯·Gateway 연결과 pull ID를 유지합니다.
2. 새 작업자 이미지를 빌드·게시한 뒤 위 세 플래그와 `workerImage=<새 digest 참조>`로 플랫폼 템플릿을 `what-if` 후 적용합니다. 이전 슬롯에서 이어서 배포할 때만 `candidateResourceGroupId=<이전 그룹 ARM ID>`를 전달합니다. 이전 그룹을 폐기할 계획이라면 그 밖의 pull 전용 ID에 운영 ACR 읽기 권한을 확인하고 작업자에 **그 ID 범위에서만** 할당 권한을 줍니다. Job의 이미지 digest, `DEPLOYMENT_CANDIDATE_RESOURCE_GROUP_ID`, `DEPLOYMENT_PULL_IDENTITY_ID`를 재조회하세요. `DEPLOYMENT_PREVIOUS_RESOURCE_GROUP_ID`는 기존 슬롯 대조용이지 새 배포 대상이 아닙니다. **Job 변경만으로 현재 서비스는 전환되지 않습니다.**
3. **보존할 앱**은 접수를 재개하고 다음 `gwctl apps deploy <앱 ID>`를 실행합니다. 빈 슬롯에 `test-app-rg`의 후보를 생성·검증한 뒤에만 기존 앱 경로를 전환합니다. 두 슬롯이 모두 차 있으면 위 **재배포와 정리** 절차로 비활성 슬롯을 먼저 정리합니다. 이전 ACA·슬롯·공용 pull ID는 자동으로 이동하거나 삭제하지 않습니다. **폐기할 앱**은 재배포하지 않고 아래 절차를 따릅니다.

### 이전 후보 그룹 폐기

1. **앱별로 보존·폐기를 결정합니다.** 보존할 앱은 새 후보로 배포하고 로그인한 브라우저에서 `/app/<앱 ID>/`와 정적 자산을 확인합니다. 폐기할 앱은 재배포하지 않고 Gateway 등록을 삭제합니다. 어느 경우에도 등록 변경이 ACA나 배포 Table 슬롯을 삭제하지는 않습니다.
2. **새 접수를 멈추고 두 곳을 대조합니다.** Azure에서는 실행 중인 Job, 이미지·pull ID·Task(빌드 helper 포함), 대상 그룹 및 외부 참조를 확인합니다. 승인된 운영 네트워크에서는 `apps`·`apis`의 이전 주소 참조, `deployments`의 비종료 작업·`active` 잠금·두 슬롯, 큐 건수를 확인합니다. 큐가 0이거나 Resource Graph 검색 결과가 비어 있다는 사실만으로 삭제하지 않습니다.
3. **이전 그룹이 더 이상 필요 없을 때만 삭제합니다.** Job에서 이전 그룹 ID를 제거하고 이후 배포 매개변수에서도 생략합니다. 구독·그룹 ARM ID, 그룹 내 리소스 명단·배포 표식, 잠금 부재를 다시 대조합니다. 삭제 뒤 `az group exists --subscription <구독 ID> --name <이전 그룹>`이 `false`인지 확인합니다. 삭제한 ACA·ID를 가리키는 롤백은 이제 불가능합니다.
4. **남은 참조만 정리합니다.** 폐기한 ID가 그룹 밖의 ACR·Blob에 받은 역할은 principal·scope·역할이 일치하는 할당만 회수합니다. 대상 ACA의 부재를 확인하고, 이전 슬롯의 `resourceId`·`originDeploymentId`가 폐기 대상과 일치할 때만 읽은 ETag로 삭제한 뒤 재조회합니다. 배포 이력과 새 슬롯은 유지합니다. Gateway `/healthz`와 레지스트리, Job 설정을 확인합니다. **빈 큐에서 Job이 성공한 것은 기동 확인이지, 새 그룹에서의 앱 배포 성공이 아닙니다.**

**제한 사항:** 이번 파일럿은 후보 이름이 충돌하지 않고 다른 사용자·자동화가 후보를 덮어쓰지 않는다고 가정합니다. 상속 RBAC를 변경하거나 단독 작성 정책을 추가하지 않습니다. 가정이 깨지면 기존 앱이 변경되거나 검증한 이미지가 바뀔 수 있습니다. 이 전제는 운영에서의 보장이 아닙니다. ACR 빌드 격리와 Gateway 연결·복구 검증은 별개입니다.

**ACR 실행 복구:** 배포 ID에 대응하는 이름 있는 TaskRun을 조회해 같은 실행을 재개합니다. `taskRuns/write`는 실제 제출 주체(신뢰 팀 모드: Gateway)에만 필요합니다. 검증 스크립트의 `scheduleRun`과는 다른 경로입니다.

## Entra 앱 등록과 역할

### 게이트웨이 로그인

- Entra 앱 등록의 **인증 → 플랫폼 추가 → 웹**에 운영 `https://<gateway-fqdn>/auth/callback`과 로그아웃 후 돌아오는 `https://<gateway-fqdn>/`를 등록합니다. 로컬 앱 매니저도 사용하면 `http://localhost:8080/auth/callback`과 `http://localhost:8080/`을 추가합니다. 기존 URI는 보존합니다.
- **앱 역할**에서 `Gateway.Admin`을 정의하고, 개발 앱 셀프서비스가 필요하면 `Gateway.Developer`도 정의합니다. 허용 멤버는 `User`(`allowedMemberTypes: ["User"]`)입니다. **엔터프라이즈 애플리케이션 → 사용자 및 그룹**에서 역할을 할당하고 다시 로그인해 `/auth/me`의 `roles`를 확인합니다. `Gateway.Admin`은 개발자 페이지도 사용할 수 있습니다. CLI로 역할을 추가할 때 `--app-roles`는 목록 전체를 교체하므로 기존 역할과 병합합니다.
- `gwctl`을 활성화할 때는 Web 앱에 위임 scope `Gateway.Management.ReadWrite`를 노출하고 공개 CLI 앱에 해당 위임 권한을 부여·동의합니다. [`gateway.bicep`](gateway.bicep)에 `managementApiEnabled=true`, Web 앱 ID인 `entraClientId`, 공개 CLI 앱 ID인 `managementCliClientId`를 전달합니다. 별도 관리 API 등록이나 `MANAGEMENT_API_CLIENT_ID`는 사용하지 않습니다. CLI를 유지해야 하는 롤백에서도 Web 앱 대상과 이 scope를 지원하는 리비전을 선택합니다. [Entra 설정과 배포 검증](../manual/gateway-management-cli.md#운영자-web과-cli의-관리-권한-공유하기)을 참고하세요.
- 백엔드 연결이 필요할 때만 대상 API의 위임 권한 및 필요한 동의를 추가하고 레지스트리의 `scopes`와 일치시킵니다. CLI 단계는 [배포 가이드의 Entra 앱 등록](../manual/app-deployment-guide.md#41-entra-게이트웨이-앱-등록)을 참고하세요.
- `auth: managed-identity` API(예: Azure OpenAI/Foundry)는 위임 권한 대신 게이트웨이 사용자 할당 관리 ID에 대상 리소스 역할(Foundry는 `Foundry User`)을 부여하고, 게이트웨이 서브넷에서 대상 엔드포인트에 도달할 수 있는지(private endpoint DNS 포함) 확인합니다. 절차는 [관리 ID 인증 API](../manual/registry-app-api-registration-guide.md#81-관리-id-인증-api)를 참고하세요.

## 레지스트리 초기 데이터

기본은 `/gw/admin`에서 필요한 앱과 API만 등록하는 것입니다. [레지스트리 샘플](../gateway/registry.sample.json)의 기존 앱과 API는 예시이지 신규 앱 매니저의 기본 데이터가 아닙니다. 여러 레코드를 초기화할 경우에만 [`seed-registry.mjs`](../gateway/scripts/seed-registry.mjs)를 사용합니다. 이 도구는 입력을 검증한 뒤 upsert하여 기존 이름의 레코드를 덮어쓸 수 있으므로 입력과 대상을 확인하세요.

운영자가 Table 네트워크에 도달할 수 있고 Azure 자격 증명에 데이터 쓰기 권한이 있을 때, 저장소 루트에서 다음과 같이 실행합니다. 일시적으로 부여한 Table 데이터 권한은 작업 후 회수합니다.

```powershell
$env:REGISTRY_STORE = 'table'
$env:REGISTRY_TABLE_ENDPOINT = '<registry.bicep의 tableEndpoint 출력>'
$env:GATEWAY_STATIC_UPSTREAM_SUFFIX = '<게이트웨이에 설정한 내부 도메인 접미사>'
node .\gateway\scripts\seed-registry.mjs '<검토한 초기 데이터 JSON 경로>'
```

## 리비전 고정과 롤백

두 Container App 템플릿은 다중 리비전 모드를 사용합니다. `pinnedTraffic`을 비우면 최신 준비 리비전에 100%가 자동으로 전달됩니다. 이미 리비전을 고정한 앱을 재적용할 때는 기존 트래픽 배열 전체와 필요한 설정을 전달해 의도치 않은 전환을 피하세요. 스타터 배포 스크립트는 `pinnedTraffic`을 전달하지 않으므로 고정 리비전 운영에는 [수동 업데이트 절차](../manual/app-deployment-guide.md#5-정적-앱-업데이트)를 따릅니다.

다음 함수는 대상 앱의 ingress 트래픽 배열 전체를 교체합니다. 이전 리비전·가중치를 먼저 기록하고, 라벨이나 분할 라우팅을 운영하는 앱은 단일 리비전 예제를 그대로 적용하지 마세요.

```powershell
function Set-AcaPinnedTraffic([string]$AppId, [hashtable[]]$Traffic) {
  $uri = "${AppId}?api-version=2025-01-01"
  $body = New-TemporaryFile
  try {
    @{ properties = @{ configuration = @{ ingress = @{ traffic = $Traffic } } } } |
      ConvertTo-Json -Depth 8 -Compress | Set-Content -LiteralPath $body.FullName -Encoding utf8
    az rest --method patch --url $uri --body "@$($body.FullName)" --output none
    if ($LASTEXITCODE -ne 0) { throw 'Traffic update failed' }
  } finally {
    Remove-Item -LiteralPath $body.FullName
  }
}

$targetApp = '<container-app-name>'
$appId = az containerapp show --resource-group $rg --name $targetApp --query id --output tsv
if ($LASTEXITCODE -ne 0 -or -not $appId) { throw 'Container App lookup failed' }
Set-AcaPinnedTraffic $appId @(@{ revisionName = '<verified-revision-name>'; weight = 100 })
az containerapp show --resource-group $rg --name $targetApp `
  --query properties.configuration.ingress.traffic --output json
```

전환 후 조회 결과와 앱 동작을 확인합니다. 실패 시 기록한 이전 트래픽으로 복구하고 다시 확인합니다. 앱 매니저의 세션과 토큰 캐시는 메모리에 있으므로 리비전 전환 시 다시 로그인·페어링해야 합니다.

## Gateway 중계 인수 시험 권한

운영 작업자가 읽지 않는 `relay<probeId>` Table과 `relay-<probeId>` Queue를 먼저 만듭니다. `probeId`는 소문자 16진수 12자리입니다. 아래 명령은 현재 Azure 구독에서 같은 그룹의 Gateway 사용자 할당 ID를 찾아 두 리소스의 존재와 직접·상속 역할을 확인합니다. `-WhatIf`로 검토한 뒤 같은 명령에서 `-WhatIf`만 빼면 필요한 역할을 적용합니다.

```powershell
.\infra\scripts\set-relay-probe-access.ps1 -ResourceGroup $group -StorageAccount $store -GatewayIdentity $gatewayIdentity -ProbeId $probeId -WhatIf
```

Table에는 `Storage Table Data Contributor`, Queue에는 `Storage Queue Data Message Sender`만 사용합니다. `registry.bicep`가 계정에 부여한 Table 역할이 상속되면 중복 할당하지 않습니다. 이 스크립트는 작업자 권한, 방화벽, Blob 권한 및 운영 큐를 변경하지 않습니다. 기존 `upload` 컨테이너에 대한 Gateway 쓰기 권한은 별도 전제입니다.

시험 후보의 `DEPLOYMENT_TABLE_NAME`과 `DEPLOYMENT_QUEUE_URL`에 이 쌍을 지정합니다. 사용자 로그인으로 중계 PUT 201 및 완료 202를 확인한 뒤 Table의 `sourceEtag`와 Queue 메시지를 별도 확인합니다. 202만으로 전송 성공을 단정하지 않습니다. 시험을 종료할 때 후보 리비전을 비활성화하고 **이번 실행에서 `Created:`로 반환한 할당 ID만** `az role assignment delete --ids <assignment-id>`로 회수합니다. 상속 역할은 삭제하지 않습니다.

## GitHub 연동(선택)

### GitHub Actions 상태

[CI](../.github/workflows/ci.yml)는 `gateway/`와 독립 스타터를 확인합니다. [배포 워크플로](../.github/workflows/deploy.yml)는 기본 브랜치의 `production` Environment에서 Azure OIDC를 검증하고, 요청할 때만 기존 앱 매니저의 새 리비전으로 전환합니다. [GitHub Actions 설정과 실행](../manual/app-deployment-guide.md#8-github-actions로-릴리스)을 참고하세요.

### GitHub Release

[GitHub Release 워크플로](../.github/workflows/github-release.yml)는 `vX.Y.Z` 태그를 push하면 스타터 ZIP(`starter-template.zip`)과 checksum(`starter-template.zip.sha256`)을 Release로 게시합니다. 개발자 페이지의 링크와 `gwctl apps create`가 이 latest Release를 사용합니다.

- **사전 설정:** 저장소 소유자가 GitHub 저장소의 **Settings → Environments**에서 `release` environment를 만들고 **Required reviewers**를 지정합니다. 게시 job은 승인 후에만 실행됩니다.
- **릴리즈:** 기본 브랜치의 검증된 커밋에 `vMAJOR.MINOR.PATCH` 태그(예: `v0.1.0`)를 만들어 push합니다. 워크플로가 태그 형식과 기본 브랜치 도달 여부, CI 검증, 격리 상태의 ZIP 검증을 거친 뒤 `release` 승인을 기다립니다. 승인하면 draft를 만들어 두 asset을 올리고 게시합니다. 같은 태그의 asset은 교체하지 않으며, 문제가 있으면 새 패치 버전을 발행합니다.
- **asset 규칙:** 이 저장소의 **모든 stable 릴리즈에 두 asset을 포함**해야 합니다. 개발자 페이지의 latest 링크가 유지됩니다.
- **게시 실패:** 게시가 중간에 실패해 draft가 남으면 자동 복구하지 않습니다. Releases에서 해당 draft를 삭제한 뒤 실패한 workflow run을 다시 실행하세요. draft가 남아 있으면 같은 태그의 재실행은 실패합니다.
- **순서:** 첫 릴리즈를 먼저 게시한 뒤 스타터 링크가 포함된 Gateway를 배포합니다. 그래야 개발자 페이지 링크가 404를 가리키는 기간이 없습니다. Gateway 배포·트래픽 전환 기록은 Git에 포함하지 않는 로컬 [환경별 `deployments.md`](../infra/environments/README.md)에 남깁니다.
