# ACA 앱 매니저 인프라와 배포

이 디렉터리는 기존 Azure Container Apps(ACA) 환경과 Azure Container Registry(ACR)에 새 **ACA 앱 매니저**를 배포하는 Bicep 모듈과 릴리스 도구를 제공합니다. 앱 매니저는 `gateway/`의 Node.js BFF/Gateway 서버이고, 클라이언트 앱은 별도의 내부 Container App입니다. 신규 배포 명령은 [Azure 배포 가이드](../manual/app-deployment-guide.md)를 참고하세요. 실제 배포 현황과 변경 이력은 Git에 포함하지 않는 로컬 `infra/deployments.md`에서 관리합니다.

| 배포 목적 | 사용할 절차 |
| --- | --- |
| 새 앱 매니저 인스턴스 구축 | [아래 사전 확인](#신규-앱-매니저-배포) 후 [최초 플랫폼 구성](../manual/app-deployment-guide.md#4-최초-플랫폼-구성) |
| 기존 앱 매니저에 클라이언트 앱 추가 | [스타터 README](../apps/starter-template/README.md)와 [새 앱 배포](../manual/app-deployment-guide.md#7-새-앱-배포). 앱 매니저 재배포 불필요 |
| 앱 소스 업로드 검증용 Blob 준비 | [소스 업로드 스토리지](#소스-업로드-스토리지). 기존 Storage 계정 또는 Gateway 재배포 불필요 |
| Blob 업로드와 클라우드 배포 경로 검증 | [Blob 소스 클라우드 배포 검증](../manual/app-deployment-guide.md#71-blob-소스-클라우드-배포-검증). 앱 Git 저장소와 커밋을 준비하고 Bash로 업로드, ACR Task, 새 ACA 앱, Gateway 연결을 순서대로 확인 |
| 기존 배포의 업데이트·롤백 | [정적 앱 업데이트](../manual/app-deployment-guide.md#5-정적-앱-업데이트), [앱 매니저 업데이트](../manual/app-deployment-guide.md#6-게이트웨이-업데이트), [리비전 고정](#리비전-고정과-롤백) |

## 배포 구성

| 구성 | 실제 동작 |
| --- | --- |
| ACA 앱 매니저 | 외부 HTTPS ingress, 포트 `3000`, 단일 replica. Entra 로그인·세션, 앱과 API 라우팅, 레지스트리 관리 담당 |
| 클라이언트 앱 | 앱별 내부 HTTPS ingress, nginx 포트 `8080`. 게이트웨이의 `/app/{app}/` 경로로 이용하며 기본 스타터는 별도 백엔드 API가 필요하지 않음 |
| 레지스트리 | Azure Table Storage의 `apps`, `apis` 테이블. 앱 매니저 관리 ID로 접근하며 공유 키는 비활성. 소스 업로드를 준비하는 경우에만 같은 계정에 `upload` Blob 컨테이너 추가 |
| 앱 매니저 인증 | Entra Web 앱의 client secret은 Key Vault에서 관리. 앱 매니저는 버전 없는 secret URI를 자기 관리 ID로 참조 |

## 신규 앱 매니저 배포

1. 대상 구독·테넌트, 리소스 그룹, 기존 ACA 환경과 ACR, 새 앱 매니저 이름을 확인합니다. Bicep은 ACA 환경을 배포 대상 리소스 그룹에서 참조하고, ACR은 같은 구독의 다른 그룹을 `registryResourceGroup`으로 지정할 수 있습니다. `location`은 ACA 환경의 리전입니다. 외부 ingress, ACR 빌드·pull, Key Vault·Table 네트워크 경로가 대상 환경의 정책에서 허용되는지도 확인합니다.
2. [Entra 앱 등록과 역할](#entra-앱-등록과-역할)을 준비합니다. 새 앱 매니저의 공개 HTTPS origin과 Entra Web 리디렉션의 origin은 일치해야 합니다.
3. Key Vault → 앱 매니저 관리 ID와 권한 → Entra client secret 저장 → 앱 매니저 이미지 게시 → 레지스트리 Storage → `gateway.bicep` 순서로 진행합니다. 앱 이미지 pull용 ID는 앱 매니저 ID와 별도이며, `appPullIdentityId`로 그 이름 또는 전체 리소스 ID를 전달합니다. 앱 pull ID가 다른 그룹에 있으면 전체 ID를 사용합니다.
4. 앱 매니저 빌드 컨텍스트는 커밋된 `gateway/` 트리, 스타터 앱은 각 앱 프로젝트 루트입니다. ACR 저장소 이름을 Container App 이름과 맞추고, 실제로 게시된 이미지의 `sha256:` digest를 Bicep에 전달합니다. 운영자가 직접 적용하는 Bicep은 `az deployment group what-if`로 기존 리소스·권한·네트워크·트래픽에 생길 변경을 확인한 뒤 적용합니다.
5. `/healthz`에서 `status: ok`, `registry: ok`, 의도한 `release`를 확인하고 [스모크와 브라우저 검증](../manual/app-deployment-guide.md#411-검증)을 진행합니다. 리비전·트래픽과 확인 결과를 로컬 `infra/deployments.md`에 기록합니다.

## Bicep과 릴리스 도구

| 파일 | 용도와 연결 |
| --- | --- |
| [`keyvault.bicep`](keyvault.bicep), [`keyvault-secret.bicep`](keyvault-secret.bicep) | RBAC Key Vault와 Entra client secret. Vault 접미사 `-kv`를 포함해 이름 제한을 충족하도록 `prefix`는 최대 21자. secret 값 대신 `secretUri` 출력을 게이트웨이에 전달 |
| [`gateway-identity.bicep`](gateway-identity.bicep) | 앱 매니저의 이미지 pull과 Key Vault secret 읽기 권한. `gatewayIdentityId`, `gatewayIdentityClientId`, `gatewayPrincipalId` 출력 |
| [`registry.bicep`](registry.bicep) | Table Storage와 `apps`, `apis`. 앱 매니저의 **principal ID**에 `Storage Table Data Contributor` 부여. `tableEndpoint` 출력. `enableSourceUploads=true`이면 소스 업로드 모듈도 적용 |
| [`registry-upload.bicep`](registry-upload.bicep) | 레지스트리 계정에 익명 접근이 금지된 `upload` Blob 컨테이너를 만들고 Gateway 관리 ID에 계정 범위의 `Storage Blob Data Contributor` 부여. `uploadContainerUrl` 출력 |
| [`private-dns-zone.bicep`](private-dns-zone.bicep) | 필요한 경우 `privatelink.vaultcore.azure.net` 또는 `privatelink.table.core.windows.net` 영역과 VNet 연결. 기존 영역이 있으면 재사용 |
| [`gateway.bicep`](gateway.bicep) | 앱 매니저 배포. 관리 ID의 **client ID**를 Table 접근에 사용. 기본 `staticUpstreamSuffix`는 `.internal.<defaultDomain>`. 배포 대상 메타데이터는 개발자 페이지의 `app.config.json` 다운로드에도 사용 |
| [`identity.bicep`](identity.bicep), [`acr-pull-role.bicep`](acr-pull-role.bicep) | 클라이언트 앱용 이미지 pull 관리 ID와 역할. RBAC는 ACR 범위 `AcrPull`, RBAC+ABAC는 `appNames`별 저장소 범위로 제한한 `Container Registry Repository Reader` |
| [`app.bicep`](app.bicep) | 운영자용 내부 정적 앱 배포·리비전 고정. 독립 스타터의 `scripts/deploy.ps1`은 루트 `infra/`가 아닌 [자체 Bicep](../apps/starter-template/.github/skills/azure-deploy/assets/app.bicep)을 사용 |
| [`github-oidc.bicep`](github-oidc.bicep), [`release.mjs`](release.mjs) | GitHub Environment용 연합 자격 증명과 기존 앱 매니저의 이미지 교체·트래픽 검증·복구 로직 |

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

## Entra 앱 등록과 역할

- Entra 앱 등록의 **인증 → 플랫폼 추가 → 웹**에 운영 `https://<gateway-fqdn>/auth/callback`과 로그아웃 후 돌아오는 `https://<gateway-fqdn>/`를 등록합니다. 로컬 앱 매니저도 사용하면 `http://localhost:8080/auth/callback`과 `http://localhost:8080/`을 추가합니다. 기존 URI는 보존합니다.
- **앱 역할**에서 `Gateway.Admin`을 정의하고, 개발 앱 셀프서비스가 필요하면 `Gateway.Developer`도 정의합니다. 허용 멤버는 `User`(`allowedMemberTypes: ["User"]`)입니다. **엔터프라이즈 애플리케이션 → 사용자 및 그룹**에서 역할을 할당하고 다시 로그인해 `/auth/me`의 `roles`를 확인합니다. `Gateway.Admin`은 개발자 페이지도 사용할 수 있습니다. CLI로 역할을 추가할 때 `--app-roles`는 목록 전체를 교체하므로 기존 역할과 병합합니다.
- `gwctl`을 활성화할 때는 기존 Web 앱에 위임 scope `Gateway.Management.ReadWrite`를 노출하고 별도 공개 CLI 앱에 동의합니다. [Entra 설정, 배포 전환 및 로그인 오류 대응](../manual/gateway-management-cli.md#운영자-web과-cli의-관리-권한-공유하기)을 참고하세요.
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

## GitHub Actions 상태

[CI](../.github/workflows/ci.yml)는 `gateway/`와 독립 스타터를 확인합니다. [배포 워크플로](../.github/workflows/deploy.yml)는 기본 브랜치의 `production` Environment에서 Azure OIDC를 검증하고, 요청할 때만 기존 앱 매니저의 새 리비전으로 전환합니다. [GitHub Actions 설정과 실행](../manual/app-deployment-guide.md#8-github-actions로-릴리스)을 참고하세요.

## GitHub Release

[GitHub Release 워크플로](../.github/workflows/github-release.yml)는 `vX.Y.Z` 태그를 push하면 스타터 ZIP(`starter-template.zip`)과 checksum(`starter-template.zip.sha256`)을 Release로 게시합니다. 개발자 페이지의 링크와 `gwctl apps create`가 이 latest Release를 사용합니다.

- **사전 설정:** 저장소 소유자가 GitHub 저장소의 **Settings → Environments**에서 `release` environment를 만들고 **Required reviewers**를 지정합니다. 게시 job은 승인 후에만 실행됩니다.
- **릴리즈:** 기본 브랜치의 검증된 커밋에 `vMAJOR.MINOR.PATCH` 태그(예: `v0.1.0`)를 만들어 push합니다. 워크플로가 태그 형식과 기본 브랜치 도달 여부, CI 검증, 격리 상태의 ZIP 검증을 거친 뒤 `release` 승인을 기다립니다. 승인하면 draft를 만들어 두 asset을 올리고 게시합니다. 같은 태그의 asset은 교체하지 않으며, 문제가 있으면 새 패치 버전을 발행합니다.
- **asset 규칙:** 이 저장소의 **모든 stable 릴리즈에 두 asset을 포함**해야 합니다. 개발자 페이지의 latest 링크가 유지됩니다.
- **게시 실패:** 게시가 중간에 실패해 draft가 남으면 자동 복구하지 않습니다. Releases에서 해당 draft를 삭제한 뒤 실패한 workflow run을 다시 실행하세요. draft가 남아 있으면 같은 태그의 재실행은 실패합니다.
- **순서:** 첫 릴리즈를 먼저 게시한 뒤 스타터 링크가 포함된 Gateway를 배포합니다. 그래야 개발자 페이지 링크가 404를 가리키는 기간이 없습니다. Gateway 배포·트래픽 전환 기록은 Git에 포함하지 않는 로컬 `infra/deployments.md`에 남깁니다.
