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
| [`environments/`](environments/README.md) | `<profile>/` 아래 `.env`와 `deployments.md`를 관리합니다. 프로필 등록부 `index.json`과 실제 환경 파일은 Git에서 제외합니다. |
| [`CHANGELOG.md`](CHANGELOG.md) | 공통 Update ID와 적용 조건. 실제 반영 결과는 환경별 Pending Updates에서 관리합니다. |

**GitHub 연동은 선택 사항입니다.** 직접 배포에서는 GitHub Environment, OIDC, Actions를 설정하지 않습니다. 현재 개발자 페이지의 스타터 다운로드와 `gwctl apps create`는 [GitHub Release](#github-release)를 이용하므로, GitHub 없이 시작할 때는 [로컬 스타터 소스](../apps/starter-template/README.md)를 사용합니다.

## 배포 구성

| 구성 | 실제 동작 |
| --- | --- |
| ACA 앱 매니저 | 외부 HTTPS ingress, 포트 `3000`, 단일 replica. Entra 로그인·세션, 앱과 API 라우팅, 레지스트리 관리 담당 |
| 클라이언트 앱 | 앱별 내부 HTTPS ingress, nginx 포트 `8080`. 게이트웨이의 `/app/{app}/` 경로로 이용하며 기본 스타터는 별도 백엔드 API가 필요하지 않음 |
| 레지스트리·배포 Storage | Azure Table의 `apps`, `apis`, `deployments`, Storage Queue `deployments`, 비공개 Blob 컨테이너 `upload`. 관리 ID 인증, 공유 키 비활성 |
| 기본 개발 앱 배포 | Gateway가 고정 ACR Task에 제출하고 Worker Job이 명시적으로 허용한 기존 ACA의 리비전을 갱신. GitHub 연동은 불필요 |
| 앱 매니저 인증 | 기본 `fic`: Entra Web 앱이 같은 테넌트의 Gateway 전용 UAMI를 신뢰. `secret`은 기존 Key Vault 호환용 |

## 신규 앱 매니저 배포

1. 대상 구독·테넌트, 리소스 그룹, 기존 ACA 환경과 ACR, 새 앱 매니저 이름을 확인합니다. Bicep은 ACA 환경을 배포 대상 리소스 그룹에서 참조하고, ACR은 같은 구독의 다른 그룹을 `registryResourceGroup`으로 지정할 수 있습니다. `location`은 ACA 환경의 리전입니다. 외부 ingress, ACR 빌드·pull, Key Vault·Table 네트워크 경로가 대상 환경의 정책에서 허용되는지도 확인합니다.
2. [Entra 앱 등록과 역할](#entra-앱-등록과-역할)을 준비합니다. 새 앱 매니저의 공개 HTTPS origin과 Entra Web 리디렉션의 origin은 일치해야 합니다.
3. 앱 매니저 관리 ID와 권한 → [Web 앱 FIC 등록](../manual/app-deployment-guide.md#43-게이트웨이-관리-id) → 앱 매니저 이미지 게시 → 레지스트리 Storage → [`deployment.bicep`](deployment.bicep)의 기본 개발 앱 배포 플랫폼 → `gateway.bicep` 순서로 진행합니다. Job과 Task가 준비된 후에만 Gateway 접수를 엽니다. 앱 이미지 pull용 ID는 앱 매니저 ID와 별도이며, `appPullIdentityId`로 그 이름 또는 전체 리소스 ID를 전달합니다. 배포 플랫폼에는 전체 ID를 전달합니다.
4. 앱 매니저 빌드 컨텍스트는 커밋된 `gateway/` 트리, 스타터 앱은 각 앱 프로젝트 루트입니다. ACR 저장소 이름을 Container App 이름과 맞추고, 실제로 게시된 이미지의 `sha256:` digest를 Bicep에 전달합니다. 운영자가 직접 적용하는 Bicep은 `az deployment group what-if`로 기존 리소스·권한·네트워크·트래픽에 생길 변경을 확인한 뒤 적용합니다.
5. `/healthz`에서 `status: ok`, `registry: ok`, 의도한 `release`를 확인하고 [스모크와 브라우저 검증](../manual/app-deployment-guide.md#411-검증)을 진행합니다. 리비전·트래픽과 확인 결과를 로컬 [환경별 `deployments.md`](../infra/environments/README.md)에 기록합니다.

## Bicep과 릴리스 도구

**기존 환경은 이미지 CD 전에 [인증 모드를 명시](../manual/app-deployment-guide.md#fic-전환과-복귀)하세요.** `entraClientAuthMode=secret`에는 `clientSecretUri`가 필요합니다. `fic`에 기존 URI를 주면 롤백용 앱 공통 Secret만 유지하며 새 컨테이너에는 주입하지 않습니다. URI 생략은 신규 FIC 설치 또는 참조 정리 후에만 허용하세요. GitHub OIDC와 Gateway FIC는 다른 신뢰입니다.

| 파일 | 용도와 연결 |
| --- | --- |
| [`keyvault.bicep`](keyvault.bicep), [`keyvault-secret.bicep`](keyvault-secret.bicep) | RBAC Key Vault와 Entra client secret. Vault 접미사 `-kv`를 포함해 이름 제한을 충족하도록 `prefix`는 최대 21자. secret 값 대신 `secretUri` 출력을 게이트웨이에 전달 |
| [`gateway-identity.bicep`](gateway-identity.bicep) | 이미지 pull과 `vaultName` 지정 시에만 Key Vault 읽기 권한. `gatewayIdentityId`, `gatewayIdentityClientId`, `gatewayPrincipalId` 출력 |
| [`ensure-gateway-fic.ps1`](scripts/ensure-gateway-fic.ps1) | Web 앱의 신뢰 조회. `-Apply`로 누락된 항목만 생성·재확인. 충돌하면 중단 |
| [`registry.bicep`](registry.bicep) | Table Storage와 `apps`, `apis`. 앱 매니저의 **principal ID**에 `Storage Table Data Contributor` 부여. `tableEndpoint` 출력. 신규 Storage에는 [NSP](#storage-nsp와-구독-규칙)를 기본 적용. `enableSourceUploads=true`이면 소스 업로드 모듈도 적용 |
| [`registry-nsp.bicep`](registry-nsp.bicep) | 같은 그룹의 Storage를 `<storage-account>-nsp`의 `default` 프로필에 `Enforced`로 연결. 대상 구독 하나에만 인바운드 규칙을 만들며 Storage 자체는 변경하지 않음 |
| [`registry-upload.bicep`](registry-upload.bicep) | 레지스트리 계정에 익명 접근이 금지된 `upload` Blob 컨테이너를 만들고 Gateway 관리 ID에 계정 범위의 `Storage Blob Data Contributor` 부여. `uploadContainerUrl` 출력 |
| [`private-dns-zone.bicep`](private-dns-zone.bicep) | 필요한 경우 `privatelink.vaultcore.azure.net` 또는 `privatelink.table.core.windows.net` 영역과 VNet 연결. 기존 영역이 있으면 재사용 |
| [`gateway.bicep`](gateway.bicep) | 앱 매니저 배포. 관리 ID의 **client ID**를 Table 접근에 사용. 기본 `staticUpstreamSuffix`는 `.internal.<defaultDomain>`. 배포 대상 메타데이터는 개발자 페이지의 `app.config.json` 다운로드에도 사용 |
| [`deployment.bicep`](deployment.bicep) | 기존 ACA 환경·Storage·ACR·Gateway·앱 pull ID를 재사용하고 Worker ID·고정 Task·Job·Queue·Blob·배포 Table·RBAC를 구성. Gateway용 `deploymentEndpoints`, `gatewayBuild`와 검증용 `appsResourceGroupId` 출력 |
| [`deployment-acr-access.bicep`](deployment-acr-access.bicep), [`deployment-pull-access.bicep`](deployment-pull-access.bicep) | ACR 빌드 제출·결과 조회·이미지 읽기/쓰기와 Worker의 지정 pull ID 연결 권한. 다른 그룹의 ACR·pull ID 지원. 개별 What-If에도 사용 |
| [`identity.bicep`](identity.bicep), [`acr-pull-role.bicep`](acr-pull-role.bicep) | 클라이언트 앱용 이미지 pull 관리 ID와 역할. RBAC는 ACR 범위 `AcrPull`, RBAC+ABAC는 `appNames`별 저장소 범위로 제한한 `Container Registry Repository Reader` |
| [`app.bicep`](app.bicep) | 운영자용 내부 정적 앱 배포·리비전 고정. 독립 스타터의 `scripts/deploy.ps1`은 루트 `infra/`가 아닌 [자체 Bicep](../apps/starter-template/.github/skills/azure-deploy/assets/app.bicep)을 사용 |
| [`release.mjs`](release.mjs) | 기존 앱 매니저의 이미지 교체·트래픽 검증·복구 로직 |
| [`github-oidc.bicep`](github-oidc.bicep), [`starter-package.mjs`](starter-package.mjs) | 선택 사항: 각각 GitHub Environment용 연합 자격 증명 구성과 스타터 배포 패키지 검사 |

**프라이빗 네트워크:** 필요한 경우 Key Vault와 Table 각각에 private endpoint와 VNet에서 해석되는 DNS를 준비합니다. Key Vault는 `publicNetworkAccess: Enabled`, Storage는 기본 `SecuredByPerimeter`입니다. Private endpoint 추가만으로 이 값들은 바뀌지 않습니다. 기존 리소스가 `Disabled`이거나 조직 정책이 이 설정을 허용하지 않으면 템플릿을 그대로 적용하지 말고, 승인된 네트워크 설정과 `what-if` 결과를 먼저 확인하세요.

## Storage NSP와 구독 규칙

신규 Storage는 NSP가 기본이지만, 배포 전에 조직 정책과 **대상 구독 전체에 대한 인바운드 네트워크 허용** 승인을 확인합니다. `default` 프로필의 `Subscriptions` 규칙은 개별 리소스 그룹이나 관리 ID를 제한하는 규칙이 아닙니다. Blob·Queue·Table의 실제 접근에는 여전히 각 ID의 Azure Storage 데이터 역할과 지원되는 Entra 인증이 필요합니다. 기존 Table PE/DNS와 공유 키·익명 Blob 비활성 설정은 유지합니다. 이 설정은 Key Vault나 ACR 네트워크를 변경하지 않습니다.

- **신규:** 프로필 `.env` 예제와 Bicep의 기본값은 모두 `true`입니다. 프로필의 선택값은 [레지스트리 설치](../manual/app-deployment-guide.md#47-레지스트리-storage)에서 `enableStorageNsp`로 전달합니다. 기본값이면 Storage는 처음부터 `SecuredByPerimeter`이며, 구독 규칙을 만든 뒤 연결합니다. NSP 없이 설치하려면 조직 정책에서 `Enabled`를 허용하는 경우에만 `.env`와 Bicep 인자에 `false`를 명시합니다.
- **기존:** `.env`는 자동 적용되지 않습니다. 대상 대조, 현재 `publicNetworkAccess` 기록, 접수 중지 및 작업 배출 후 아래 절차를 따릅니다. 기존 계정 설정을 보존하려면 `registry.bicep` 전체를 다시 적용하지 않습니다.

```powershell
$nspArgs = @("storageAccountName=$storage", "location=$location")
Invoke-Bicep infra\registry-nsp.bicep $nspArgs
# default의 Inbound Subscriptions 규칙(대상 구독만) 및 계정의 Enforced 연결이 모두 Succeeded인지 확인한 뒤 실행
az storage account update --subscription $subscriptionId -g $rg -n $storage --public-network-access SecuredByPerimeter
```

Storage 값과 연결 상태, Table PE 및 Gateway `/healthz`의 `registry: ok`를 확인합니다. 실제 Gateway ID의 Blob 쓰기·Queue 송신, Worker ID의 Queue 접근, **고정 ACR Task ID의 Blob 읽기**를 별도로 검증하세요. 호스팅 Task나 ACA의 실제 요청에 구독 규칙이 적용되는지는 ARM 성공만으로 알 수 없습니다. 필요 시 [NSP 진단 로그](https://learn.microsoft.com/azure/private-link/network-security-perimeter-diagnostic-logs)의 매칭 규칙을 확인합니다. 구독 규칙은 SAS 업로드를 허용하지 않으므로 개발 앱 접수를 연 뒤 개발 PC에서는 `gwctl apps deploy <app-id> --upload-mode gateway`를 사용합니다. 네트워크 검증이 개발 앱 접수 활성화나 ACA 선행 검증을 대신하지 않습니다.

복구 시 데이터와 Table PE를 유지하고 접수를 닫은 뒤 이전에 승인된 계정 네트워크 설정과 연결 상태를 함께 복원합니다. 이전 상태가 `Disabled`였다면 먼저 계정을 `Disabled`로 되돌린 뒤 이 작업에서 추가한 Storage 연결만 제거하고 Table 경로를 재검증합니다. 증분 Bicep에 `enableStorageNsp=false`를 주는 것은 연결을 제거하지 않으며 계정을 `Enabled`로 요청하므로 복구에 사용하지 않습니다.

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

**신규 설치는 Registry 정책과 최초 배포 시 ACA 자동 준비가 기본입니다.** [기본 구성 절차](../manual/app-deployment-guide.md#471-기본-개발-앱-배포-플랫폼)에서 빈 전용 그룹과 외부 변경 금지를 확인하고 [설치 스크립트](scripts/initialize-managed-deployment.ps1)를 실행합니다. 두 검증 결과가 모두 참일 때만 `deployment.bicep`을 적용하고 `deploymentEndpoints`와 `gatewayBuild`를 함께 Gateway에 전달합니다. 웹 전용 설치는 둘 다 생략합니다.

1. **신뢰된 이미지·Task.** `infra/build-input/`와 `gateway-worker/`를 각각 독립된 컨텍스트로 빌드·게시하고 digest를 기록합니다. 레지스트리 리소스 그룹에 [`deployment-task.bicep`](deployment-task.bicep)을 배포합니다. `helperImage`는 `registry/repository@sha256:…`, `uploadContainerUrl`은 SAS 없는 HTTPS URL입니다. Task는 고정된 [단계 정의](deployment-task.yaml)를 사용합니다. 다운로드 단계에서 자체 관리 ID와 `If-Match`로 Blob을 읽고, 검사된 일반 파일과 플랫폼 소유 Dockerfile·nginx 설정만 별도 컨텍스트에 씁니다. 업로드된 소스의 배포 스크립트·nginx 설정을 실행 경로로 사용하지 않습니다. 빌드된 앱 자체 및 npm 스크립트는 여전히 신뢰하지 않는 코드입니다.
2. **권한.** Gateway만 고정 Task에 제출합니다. ACR에서 `taskRuns/write`, 지정 Task 하나에서만 `tasks/write`를 부여합니다. Worker는 실행·결과 이미지를 읽고, 앱에는 전용 이미지 pull ID만 연결합니다. Task의 별도 ID는 `upload`의 `*.tar.gz`를 읽고 ACR에 이미지를 씁니다. 이 권한은 앱별 격리를 제공하지 않습니다.
3. **큐와 Job.** 플랫폼 그룹에 [`deployment-platform.bicep`](deployment-platform.bicep)을 포함한 배포를 미리 검토합니다. Table과 Queue 이름은 각각 `deployments`입니다. `location`은 ACA 환경 리전, `taskResourceId`는 고정 Task ID, `workerImage`는 검증한 digest 참조입니다. Gateway와 Worker의 네트워크·DNS 경로를 확인합니다. `upload` 전체 삭제 정책을 추가하지 않습니다.
4. **개방 전 검증.** 두 템플릿에 같은 Gateway·앱 그룹, 검증 결과와 삭제 설정을 전달합니다. Worker 배포는 초기 이미지 digest와 설치 시점 ACR 저장소 목록을 받아 Gateway·환경·실제 Job·Worker 저장소·`bootstrap`·`ikgw-build-input`을 함께 예약합니다. `gatewayBuild.platformNames`를 포함한 전체 출력을 Gateway에 전달해 양쪽 시작 인수로 사용합니다. CLI 관리 API, 업로드 경로, 비멤버 거부, 작업자 재시작과 실패 시 기존 운영 연결 유지를 확인합니다.

기존 자동 준비 환경은 이미지 단독 업데이트 전에 [예약 정보와 정책을 이관](../manual/gateway-worker-guide.md#자동-준비-전환과-중단)하세요. 기존 수동 환경은 `deploymentPolicySource=env`, `deploymentAutoPrepare=false` 등 현재 값을 명시합니다. Registry에서도 기존 앱별 RBAC 입력인 `deploymentManagedApps`, `deploymentCleanupApps`는 삭제하지 않습니다.

기존 관리 앱의 플랫폼 재배포 전에는 [배포 절차](../manual/app-deployment-guide.md)에 따라 [조회 스크립트](scripts/resolve-delete-assignments.ps1)의 `existingDeleteAssignmentIds`를 `deployment.bicep`에 전달합니다. 기존 삭제·재활성화 할당이 `NoChange`인지 확인하고, 중복 생성 예측 시 권한을 삭제하지 말고 중단합니다.
5. **복구.** `needsOperator`일 때는 재접수하거나 잠금 행부터 삭제하지 않습니다. `deploymentId`에 연결된 ACR run·digest, 실제 ACA 리비전/트래픽, Gateway 앱 ETag와 저장된 직전 상태를 비교합니다. 경쟁 변경이 없다는 것을 확인한 뒤에만 조건부 복구하고, 운영 기록에 근거를 남깁니다. 기능을 내릴 때는 새 접수를 먼저 막고 진행 중인 실행을 대조한 뒤 Job을 중지합니다.

**ACR 실행 복구:** Gateway가 배포 ID에 대응하는 이름 있는 TaskRun을 조회해 같은 실행을 재개합니다. 검증 스크립트의 `scheduleRun`과는 다른 경로입니다. 작업자 이미지가 별도 레지스트리에 있으면 `workerRegistryLoginServer`를 지정합니다.

`LEASE_LOST`는 배포의 종료 상태가 아닙니다. 기존 큐 메시지의 가시성과 작업 임대가 만료된 뒤 같은 배포 ID의 체크포인트에서 재개합니다. 새 빌드를 제출하거나 임대를 강제로 삭제하지 않습니다. 실패 연습은 운영 앱 행 대신 분리된 시험 행에서 수행하고, 원래 주소·배포 표식 복구와 운영 앱 ETag 불변을 따로 확인합니다.

`deployment-platform.bicep`은 `taskPrincipalId`에 `deployment-task.bicep`의 `sourceReaderPrincipalId`를 받습니다. `upload` 컨테이너 범위에서 Task에 읽기, Gateway에 데이터 권한을 부여하고, Gateway의 위임 키 역할만 계정에 둡니다. 레거시 검증 도구용 계정 범위 Blob Contributor를 이미 부여했다면 이 모듈이 기존 권한을 자동 회수하지 않습니다. 마이그레이션 전에 중복·상속 권한을 별도로 검토하세요.

### 개발 앱 공용 그룹 전환

`APPS_RESOURCE_GROUP`은 같은 구독의 그룹 **이름**입니다. 자동 준비에는 전용 그룹이 필수입니다. 기존 수동 모드에서만 빈 값이면 `RESOURCE_GROUP`을 사용합니다. [구독 모듈](apps-group.bicep)은 없을 때만 그룹을 만들고 기존 위치·태그를 보존합니다(Bicep 0.38.3 이상). Worker에 전달되는 `DEPLOYMENT_APPS_RESOURCE_GROUP_ID`는 `/subscriptions/<구독>/resourceGroups/<그룹>`이며 해당 그룹에만 ACA 읽기·쓰기와 리비전 조회 권한을 부여합니다. **공통 그룹이면 Gateway도 RBAC 범위에 포함됩니다.** 이름 충돌 차단과 앱 허용목록은 Azure 격리가 아닙니다.

기본적으로 Worker의 삭제 역할은 명시 목록의 기존 ACA별로만 할당합니다. 자동 준비 앱도 관리자가 삭제하려면 [격리 및 삭제 조건](../manual/gateway-worker-guide.md#관리-앱-삭제와-복구)을 확인하고 `deployment.bicep`과 `gateway.bicep`에 동일하게 `deploymentAutoDelete=true`를 전달합니다. 전용 앱 그룹의 Worker에 `Microsoft.App/containerApps/delete`만 추가합니다. 이 권한은 그룹 내 모든 ACA에 적용되며 끌 때 별도 회수가 필요합니다.

1. 기존 설치는 접수를 멈추고 큐·Job·잠금을 대조합니다. 파일럿·신뢰 팀 플래그와 Worker 빌드 제출 설정을 제거하고 기존 역할·상속 권한을 검토합니다. 증분 배포는 이전 그룹 쓰기나 Worker 제출 권한을 회수하지 않습니다. 불필요한 권한을 별도로 회수하고 실제 범위를 재확인합니다.
2. **자동 이관하지 않습니다.** 기존 연결, `candidateDeploymentId`, `target`/`target-alt` 슬롯, 배포 이력·이미지·pull ID를 보존합니다. 그룹 변경은 기존 ACA를 이동하지 않습니다. 앱별로 소유권·등록 세대·그룹·전체 ARM ID·경로를 대조하고 동명 리소스나 `-stage` 별칭 충돌, 매핑 불일치가 있으면 중단합니다. 직접 준비할 때 `app.bicep`은 앱 그룹에 적용하고 `environmentResourceGroup`, `registryResourceGroup`, `pullIdentityId`는 원본을 유지합니다. 내부 8080, 앱 ID 이름의 단일 컨테이너, Multiple 모드, 검증한 리비전 명시 고정 100%를 확인합니다. 미생성 앱이나 `latestRevision` 상태는 개방하지 않습니다.
3. **태그는 잠금이 아닙니다.** [단일 작성자 운영 규칙](../manual/gateway-worker-guide.md#단일-작성자-운영-규칙)에 따라 상속 권한은 유지하되 관리 ACA의 평상시 변경은 Worker만 수행합니다. 수동 최초 준비와 유지보수 시 Worker를 포함한 다른 작성자를 중단합니다. [준비 스크립트](scripts/prepare-managed-app.ps1)는 기본 조회이며 `-Apply -SingleWriterVerified`로만 미존재를 재확인한 뒤 생성합니다. `appmgr-managed=true`, `appmgr-app=<app>`, `appmgr-generation=<app>.<UUID>`, `appmgr-change=<generation>/bootstrap`을 대조하고 기존 앱은 수정하지 않습니다. 재조회와 PUT 사이의 경쟁은 방지할 수 없습니다. 결과가 불명확하면 재시도하지 말고 실제 상태와 기록을 대조합니다.
   비운영 환경에서 실제 Worker ID로 관리 태그 보존과 세대·변경 ID 불일치 시 중단, 내부 레이블·실제 ingress 트래픽 및 복구를 검증하고 단일 작성자 통제 근거와 함께 [환경 이력](environments/README.md)에 기록합니다. `DEPLOYMENT_ACA_TAGS_VERIFIED`와 `DEPLOYMENT_SINGLE_WRITER_VERIFIED`는 기본 `false`이며 **두 값 모두 `true`**여야 앱별 삭제·활성화 권한 할당과 배포가 열립니다. 기존 역할은 별도 회수합니다.
4. 승인된 앱 ID만 `DEPLOYMENT_MANAGED_APPS`에 쉼표로 구분합니다(예: `orders,inventory`). 수동 모드에서만 빈 목록이 전체 차단을 의미하며 기존 등록을 허용목록으로 복사하지 않습니다. 양쪽의 목록과 검증 결과가 같은지 확인하고 승인한 앱만 개방합니다. 첫 승인 전 STAGE와 승인 후 운영 경로를 각각 검증합니다. 실패 시 접수를 막고 이전 정상 연결·트래픽을 복원합니다.

### 리비전 비활성화 선택

**전체 관리 앱의 수동 비활성화:** `deploymentManualDeactivate`의 기본값은 `deploymentAutoPrepare`를 따릅니다. 자동 준비 환경은 생략해도 `true`이므로 기존 설치에서 권한을 확대하지 않으려면 **업데이트 전** `deployment.bicep`과 `gateway.bicep` 양쪽에 `deploymentManualDeactivate=false`를 명시합니다. 플랫폼과 분리된 관리 앱 전용 그룹에서만 자동 준비·태그 검증·단일 작성자 확인을 켜세요. Worker에 그룹 범위 `Microsoft.App/containerApps/revisions/deactivate/action`만 추가합니다. 이 권한은 그룹의 모든 ACA에 적용되므로 직접 배포 앱이 섞인 그룹에서는 사용하지 마세요.

비운영에서 what-if와 실제 할당을 대조하고, 정리 목록을 비운 채 기존·신규 앱의 관리자 개별·일괄 작업, 보호 대상 보존, 개발자 거부, 자동 정리 미발행을 확인하세요. 별도 운영 승인 후 접수 중지·작업 배출 → 역할 및 Worker → Gateway 순으로 적용합니다. 철회는 Gateway 해제 → 배출 → Worker 해제 → 그룹 역할 할당 별도 회수 순서입니다. 기존 앱별 권한은 유지하며 재활성화 권한은 추가하지 않습니다.

**앱별 수동 비활성화 및 자동 정리:** 전체 수동 옵션과 무관하게 다음 목록에만 자동 정리를 허용합니다.

1. 초기 준비와 기존 설치 갱신 시 `DEPLOYMENT_CLEANUP_APPS`는 비워 둡니다. 준비 스크립트는 Worker 정리 목록에 남아 있는 이름의 신규 생성을 거부합니다. 같은 이름을 재사용하기 전 이전 세대의 작업과 역할 할당도 확인하세요.
2. 비운영 환경에서 관리 앱 중 한 앱만 선택해 두 템플릿의 `deploymentCleanupApps`에 동일하게 전달합니다(예: 관리 `orders,inventory`, 정리 `orders`). 관리 목록 밖의 값은 배포 오류입니다. 태그·단일 작성자 검증이 모두 참일 때만 선택한 ACA 범위에 Worker 전용 `Microsoft.App/containerApps/revisions/deactivate/action` 역할을 할당합니다. 그룹 쓰기 및 기존 삭제·활성화 역할은 변경하지 않습니다.
3. What-If와 실제 역할에서 대상·주체·상속 권한을 확인합니다. 미선택 앱 차단, 보호 대상 보존, 관리자 확인 후 개별·일괄 처리와 보호 해제 관측 후 24시간 자동 정리를 검증합니다. 결과를 기록하고 **별도 운영 승인** 후 접수 중지·작업 배출, Worker 갱신, Gateway 개방 순으로 적용합니다.
4. 철회 시 Gateway에서 먼저 접수를 닫고 작업 배출 후 Worker에서도 앱을 제외합니다. **증분 배포는 기존 역할 할당을 제거하지 않습니다.** 해당 ACA의 Worker 정리 역할을 별도로 회수하고 유효 권한과 실제 리비전을 재확인합니다. 설정 복구만으로 리비전이 재활성화되지는 않습니다.

### 이전 후보 그룹 폐기

폐기는 이관과 별도 승인합니다. 접수를 멈추고 그룹 내 전체 리소스, 외부 참조·역할, Job·큐·잠금, 앱·API 주소·슬롯과 복구 의존성을 확인합니다. 빈 큐만으로 삭제하지 않습니다. 이전 ACA·ID 삭제 시 해당 롤백은 불가능합니다. 현 플랫폼·앱 그룹은 폐기하지 않습니다. 이전 전용 그룹만 별도 승인 후 정리하고 배포 이력은 유지합니다.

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
