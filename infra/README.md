# Azure Container Apps 배포

기존 ACA 환경과 ACR을 재사용합니다. 사용자는 Entra 인증을 담당하는 **게이트웨이** 앱(external ingress)으로만 접속하고, 정적 앱 `dashboard`와 `todos`(nginx, **internal ingress**)는 게이트웨이 뒤에 둡니다. 앱·API 목록(레지스트리)은 Azure Table Storage에 있어 앱을 추가해도 게이트웨이를 다시 배포하지 않습니다. 최초 리소스·권한은 Azure CLI와 Bicep으로 구성하고, 이후 이미지 릴리스는 GitHub Actions에서 수행합니다.

```text
브라우저 ─HTTPS·쿠키─▶ gateway (external, 1 replica) ─(토큰 없음)─▶ dashboard, todos (internal, nginx 8080)
                         ├─ Bearer ─▶ pgapi, Todo API (레지스트리 API 카탈로그의 upstream)
                         ├─ Table Storage: apps, apis (관리 ID, 공유 키 없음)
                         └─ Key Vault: gateway-entra-client-secret (관리 ID로 참조)
```

**Azure 상태(2026-12-07 이후):** 리소스 그룹에는 Todo API(`ikcaldova-todoapi-vnet`, external)와 기존 대시보드(`ikapiclient`, external, 포트 3000)가 있었고, 이후 이 문서 절차(Key Vault·레지스트리 private endpoint 경로)로 게이트웨이와 `dashboard`, `todos`를 배포해 검증했습니다. 처음부터 따라 하는 단계별 절차는 [게이트웨이와 앱 Azure 배포 가이드](../manual/app-deployment-guide.md), 레지스트리 등록은 [레지스트리 API·앱 등록 가이드](../manual/registry-app-api-registration-guide.md)를 참고하세요. 새 앱 `dashboard`, `todos`는 별도 Container App으로 배포하며 기존 `ikapiclient`는 건드리지 않습니다(삭제 여부는 별도 결정).

| 파일 | 내용 |
| --- | --- |
| `identity.bicep` | 정적 앱 이미지 풀 관리 ID `${PREFIX}-acr-pull-mi`. `appNames` 배열의 저장소마다 pull 권한 부여(ABAC이면 저장소별 조건) |
| `app.bicep` | 정적 nginx 앱(internal, `targetPort` 8080, readiness `/healthz`, 0.25 vCPU/0.5Gi, replica 1~2). 런타임 env 없음. dashboard와 todos가 공유 |
| `keyvault.bicep` | RBAC Key Vault `${PREFIX}-kv`(Vault 이름 24자 제한 때문에 `PREFIX`는 최대 21자), soft delete·purge protection |
| `gateway-identity.bicep` | 게이트웨이 관리 ID `${PREFIX}-gateway-mi`: ACR pull + Vault `Key Vault Secrets User`. 출력: `gatewayIdentityId`, `gatewayIdentityClientId`, `gatewayPrincipalId` |
| `registry.bicep` | 레지스트리 Storage account `<prefix(하이픈 제거, 18자)>reg`: 공유 키 끔, blob 익명 접근 차단, TLS 1.2, 공용 네트워크 접근은 Entra 인증으로 허용(관리 그룹 정책이 `Disabled`로 강제할 수 있음), 선택적 테이블 private endpoint. 테이블 `apps`, `apis`. 게이트웨이 ID에 `Storage Table Data Contributor`. 출력: `tableEndpoint` |
| `gateway.bicep` | 게이트웨이 앱(external, min=max=1, readiness `/healthz`, secret은 Key Vault 참조). 레지스트리 env는 `REGISTRY_STORE=table`, `REGISTRY_TABLE_ENDPOINT`, `AZURE_CLIENT_ID`, `GATEWAY_STATIC_UPSTREAM_SUFFIX`(기본 `.internal.<defaultDomain>`) |
| `github-oidc.bicep` | CD용 GitHub OIDC 관리 ID |

`GATEWAY_ROUTES`와 `gateway-routes.json`은 없어졌습니다. 라우트는 레지스트리에서 관리합니다.

## 1. 대상 확인

프로젝트 루트에서 PowerShell로 실행합니다. 배포 설정은 루트 `.env`에서 읽습니다(앱 실행 설정은 각 앱 폴더의 `.env`). `.env`는 Git에 넣지 않습니다. 다음 코드는 단일 행 `KEY=value` 설정 중 필요한 키만 읽습니다.

```powershell
$keys = 'RESOURCE_GROUP_NAME','ACA_ENVIRONMENT_NAME','GATEWAY_APP_NAME','DASHBOARD_APP_NAME','TODOS_APP_NAME',
        'CONTAINER_REGISTRY_NAME','PREFIX','ENTRA_TENANT_ID'
$config = @{}
Get-Content -LiteralPath .env | ForEach-Object {
  if ($_ -match '^\s*([A-Z_]+)\s*=\s*(.*)$' -and ($Matches[1] -in $keys -or $Matches[1] -eq 'APP_PULL_IDENTITY_ID')) {
    $config[$Matches[1]] = $Matches[2].Trim()
  }
}
foreach ($key in $keys) { if (-not $config[$key]) { throw "Missing $key" } }
$rg = $config.RESOURCE_GROUP_NAME
$environment = $config.ACA_ENVIRONMENT_NAME
$gatewayApp = $config.GATEWAY_APP_NAME
$dashboardApp = $config.DASHBOARD_APP_NAME
$todosApp = $config.TODOS_APP_NAME
$registry = $config.CONTAINER_REGISTRY_NAME
$prefix = $config.PREFIX
$appPullIdentityId = $config.APP_PULL_IDENTITY_ID
if (-not $appPullIdentityId) { $appPullIdentityId = "${prefix}-acr-pull-mi" }

az account show --query '{subscription:id,tenant:tenantId}' -o table
az group show --name $rg --query id -o tsv
$aca = az containerapp env show --resource-group $rg --name $environment | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $aca.id) { throw 'ACA environment lookup failed' }
$defaultDomain = $aca.properties.defaultDomain
$acr = az acr show --name $registry | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $acr.id) { throw 'ACR lookup failed' }
az acr config authentication-as-arm show --registry $registry
az containerapp list --resource-group $rg --query '[].{name:name,external:properties.configuration.ingress.external}' -o table
```

대상 구독, ACA 환경의 리전·워크로드 프로필·`defaultDomain`, ACR `loginServer`와 권한 모델, ARM audience 토큰 허용 여부를 확인합니다. `$gatewayApp`, `$dashboardApp`, `$todosApp`은 기존 앱(`ikapiclient` 등)과 겹치지 않는 새 이름이어야 합니다. ACA와 ACR은 같은 구독 안에 있어야 하지만 리소스 그룹은 달라도 됩니다. ACR 변경이 필요한 경우 공유 리소스 소유자의 승인을 받습니다. 게이트웨이는 **external** ingress이므로 인터넷 노출이 허용되지 않는 환경이면 작업을 중단하고 승인된 접근 경로를 확인합니다.

## 2. 이미지 게시

승인된 네트워크에서 `docker build`, `az acr login`, `docker push`로 첫 이미지를 게시합니다. 저장소 이름은 각 앱 이름입니다. 게이트웨이는 `gateway` 폴더가 컨텍스트이고, **정적 앱은 `packages/gateway-dev`를 복사하므로 저장소 루트가 컨텍스트**입니다(`-f apps/<앱>/Dockerfile .`). `<release-id>` 대신 재사용하지 않는 태그를 입력하세요. 명령이 실패하면 다음 단계 전에 중단합니다.

```powershell
function Publish-AcaImage([string]$Repository, [string]$Dockerfile, [string]$Context, [string]$Tag) {
  $taggedImage = "$($acr.loginServer)/${Repository}:$Tag"
  $buildArgs = @('--tag', $taggedImage, '--file', $Dockerfile)
  if ($Repository -ne $todosApp) { $buildArgs += @('--build-arg', "RELEASE_ID=$Tag") }
  docker build @buildArgs $Context
  if ($LASTEXITCODE -ne 0) { throw 'docker build failed' }
  az acr login --name $registry
  docker push $taggedImage
  if ($LASTEXITCODE -ne 0) { throw 'docker push failed' }
  $digest = az acr repository show --name $registry --image "${Repository}:$Tag" --query digest -o tsv
  if ($LASTEXITCODE -ne 0 -or $digest -notmatch '^sha256:[a-f0-9]{64}$') { throw 'Image digest lookup failed' }
  $digest
}
$gatewayDigest = Publish-AcaImage $gatewayApp gateway\Dockerfile gateway '<release-id>'
$dashboardDigest = Publish-AcaImage $dashboardApp apps\dashboard\Dockerfile . '<release-id>'
$todosDigest = Publish-AcaImage $todosApp apps\todos\Dockerfile . '<release-id>'
```

`RELEASE_ID`는 `gateway`와 `dashboard` 이미지가 받습니다(`todos` Dockerfile에는 없음). 게이트웨이의 `/healthz`는 이 값을 `release`로 반환해 CD 스모크가 새 릴리스를 확인합니다.

## 3. Key Vault와 게이트웨이 시크릿

```powershell
$kvArgs = @("prefix=$prefix", "location=$($aca.location)")
az deployment group what-if --resource-group $rg --template-file infra\keyvault.bicep --parameters @kvArgs
$vaultName = az deployment group create --resource-group $rg --template-file infra\keyvault.bicep `
  --parameters @kvArgs --query properties.outputs.vaultName.value -o tsv
```

### 프라이빗 네트워크(관리 그룹 정책이 publicNetworkAccess를 Disabled로 강제하는 경우)

ACA 환경이 Key Vault 시크릿 참조를 해석하려면 프라이빗 엔드포인트가 필요하고, 데이터 평면 쓰기는 막히므로 시크릿은 ARM(제어 평면)으로 등록합니다. `$peSubnetId`와 `$vnetId`는 ACA VNet 값입니다.

```powershell
# privatelink.vaultcore.azure.net 영역이 없을 때만 배포
$dnsZoneId = az deployment group create --resource-group $rg --template-file infra\private-dns-zone.bicep `
  --parameters zoneName=privatelink.vaultcore.azure.net vnetId=$vnetId --query properties.outputs.zoneId.value -o tsv

$kvArgs = @("prefix=$prefix", "location=$($aca.location)", "privateEndpointSubnetId=$peSubnetId", "privateDnsZoneId=$dnsZoneId")
$vaultName = az deployment group create --resource-group $rg --template-file infra\keyvault.bicep `
  --parameters @kvArgs --query properties.outputs.vaultName.value -o tsv

# 값은 화면에 출력하지 않고 메모리에서만 사용
$sec = Read-Host -Prompt 'client secret' -AsSecureString
$secret = [System.Net.NetworkCredential]::new('', $sec).Password
# 또는: $secret = az ad app credential reset --id <appId> --query password -o tsv
$clientSecretUri = az deployment group create --resource-group $rg --template-file infra\keyvault-secret.bicep `
  --parameters vaultName=$vaultName secretValue=$secret --query properties.outputs.secretUri.value -o tsv
Remove-Variable secret, sec
```

주의: 값을 셸 기록이나 파일에 남기지 마세요. `az ad app credential reset`은 `--append` 없이 실행하면 기존 자격 증명을 **모두 교체**합니다.

### 공개 Vault(데이터 평면 경로)

purge protection은 켜면 끌 수 없고, 삭제한 Vault 이름은 보존 기간 동안 재사용할 수 없습니다. 시크릿 등록은 운영자에게 Vault 범위 `Key Vault Secrets Officer`를 **임시로** 부여한 뒤 수행하고, 완료 후 회수합니다. 값이 셸 기록에 남지 않도록 파일로 전달하고 파일은 즉시 삭제합니다.

```powershell
$secretFile = New-TemporaryFile
try {
  notepad $secretFile.FullName   # 4장에서 발급한 client secret 값만 저장 후 닫기
  az keyvault secret set --vault-name $vaultName --name gateway-entra-client-secret --file $secretFile.FullName -o none
} finally {
  Remove-Item -LiteralPath $secretFile.FullName
}
$clientSecretUri = "$(az keyvault show --name $vaultName --query properties.vaultUri -o tsv)secrets/gateway-entra-client-secret"
```

버전 없는 secret URI를 사용하므로 회전 시 새 버전을 등록하면 ACA가 주기적으로 최신 값을 가져옵니다. 즉시 반영하려면 게이트웨이 revision을 재시작합니다(모든 사용자 재로그인).

## 4. Entra 작업(운영자 수동)

**게이트웨이 앱 등록(confidential client):**

1. **Authentication → Add a platform → Web**에 `https://<gateway-fqdn>/auth/callback`(운영, FQDN은 `<GATEWAY_APP_NAME>.<defaultDomain>`)과 로컬 실행용 `http://localhost:8080/auth/callback`, 그리고 로그아웃 후 돌아올 루트 주소 `https://<gateway-fqdn>/`와 `http://localhost:8080/`을 **추가**합니다. 루트 주소가 없으면 Entra 로그아웃 후 게이트웨이로 돌아오지 않습니다. 기존 URI는 유지합니다. Implicit grant는 쓰지 않습니다.
2. **API permissions**에 pgapi API와 Todo API의 **Delegated** 권한을 추가하고 조직 정책에 따라 관리자 동의를 부여합니다([클라이언트 앱 가이드 5장](../manual/client-app-gateway-token-guide.md#5-동의와-로그인-scope)). 레지스트리의 API `scopes`와 일치해야 합니다.
3. **Certificates & secrets**에서 client secret을 발급해 3장에서 Key Vault에 저장합니다. 만료일을 운영 일정에 기록하고 만료 전에 회전합니다.
4. **앱 역할 `Gateway.Admin` 정의**: 관리 화면(`/gw/admin`)과 개발 페어링 관리 권한입니다. 앱 등록의 **App roles → Create app role**에서 표시 이름 `Gateway.Admin`, 허용 멤버 유형 `Users`, 값 `Gateway.Admin`, 활성화로 만듭니다. CLI로 하려면 기존 역할을 먼저 조회해 **병합**하세요(`--app-roles`는 역할 목록을 통째로 교체하므로 기존 역할을 빠뜨리면 삭제됩니다).

   ```powershell
   az ad app show --id '<gateway-client-id>' --query appRoles -o json   # 기존 역할 확인
   # 기존 역할 + 아래 항목을 합친 배열을 appRoles.json으로 저장한 뒤:
   # { "allowedMemberTypes": ["User"], "description": "Manage the gateway app registry",
   #   "displayName": "Gateway.Admin", "id": "<새 GUID>", "isEnabled": true, "value": "Gateway.Admin" }
   az ad app update --id '<gateway-client-id>' --app-roles @appRoles.json
   ```

5. **`Gateway.Admin` 할당**: **엔터프라이즈 애플리케이션 → 게이트웨이 → 사용자 및 그룹 → 사용자/그룹 추가**에서 관리자 본인(사용자)에게 `Gateway.Admin`을 할당합니다. 이후 로그인하면 `GET /auth/me`의 `roles`에 포함됩니다.

게이트웨이 앱 등록에 **Front-channel logout URL은 필요하지 않습니다**. 로그아웃은 게이트웨이 `POST /auth/logout`이 세션을 폐기한 뒤 Entra 로그아웃으로 이동합니다. 로컬 개발(페어링)이 필요한 개발자는 레지스트리 앱의 `members`에 등록하거나 `Gateway.Admin`을 할당합니다.

**개발자 역할 `Gateway.Developer`(선택):** 개발자 페이지(`/gw/dev`)에서 개발 앱을 직접 등록하게 하려면 같은 방식으로 역할을 추가합니다.

6. **앱 역할 `Gateway.Developer` 정의**: 표시 이름·값 `Gateway.Developer`, 허용 멤버 유형 `Users`(`allowedMemberTypes`는 `["User"]`이며 그룹에 할당하는 경우도 이 값으로 허용됩니다. 그룹 할당은 Entra ID 요금제에 따라 쓸 수 없을 수 있음), 활성화. CLI는 4단계와 같이 기존 `appRoles`(`Gateway.Admin` 포함)를 조회해 **병합**한 배열로 `--app-roles`를 실행합니다. 목록을 통째로 교체하므로 기존 역할을 빠뜨리면 삭제됩니다.

   ```powershell
   # 기존 역할 + 아래 항목을 합친 배열을 appRoles.json으로 저장한 뒤 az ad app update --app-roles @appRoles.json
   # { "allowedMemberTypes": ["User"], "description": "Register and manage dev apps",
   #   "displayName": "Gateway.Developer", "id": "<새 GUID>", "isEnabled": true, "value": "Gateway.Developer" }
   ```

7. **`Gateway.Developer` 할당**: **엔터프라이즈 애플리케이션 → 게이트웨이 → 사용자 및 그룹**에서 개발자(사용자 또는 그룹)에게 할당합니다. 역할은 **로그인할 때 ID 토큰에서 읽어 세션에 저장**되므로 할당 후 **로그아웃하고 다시 로그인**해야 `GET /auth/me`의 `roles`에 나타납니다. `Gateway.Admin` 사용자는 별도 할당 없이 개발자로도 취급됩니다. 개발자가 만든 앱은 `stage: dev`로 멤버(본인 포함)와 관리자만 열 수 있고, 관리자가 `/gw/admin`의 **앱(개발)** 탭에서 **등록**(운영 전환, 승격)해야 홈에 공개됩니다.

## 5. 레지스트리 저장소와 게이트웨이 배포

게이트웨이 ID → 레지스트리 Storage(테이블 권한은 이 ID에 부여) → 게이트웨이 앱 순서로 배포합니다. `$mode`는 ACR이 RBAC이면 `rbac`, RBAC + ABAC이면 `abac`입니다(ABAC이면 해당 앱 저장소로 제한된 Repository Reader가 부여됨).

```powershell
$mode = '<rbac-or-abac>'
$gwIdentityArgs = @(
  "prefix=$prefix", "location=$($aca.location)", "registryName=$registry",
  "registryResourceGroup=$($acr.resourceGroup)", "gatewayAppName=$gatewayApp",
  "registryPermissionMode=$mode", "vaultName=$vaultName"
)
az deployment group what-if --resource-group $rg --template-file infra\gateway-identity.bicep --parameters @gwIdentityArgs
$gwOut = az deployment group create --resource-group $rg --template-file infra\gateway-identity.bicep `
  --parameters @gwIdentityArgs --query properties.outputs -o json | ConvertFrom-Json
$gatewayIdentityId = $gwOut.gatewayIdentityId.value
$gatewayClientId = $gwOut.gatewayIdentityClientId.value
$gatewayPrincipalId = $gwOut.gatewayPrincipalId.value

$flat = $prefix -replace '-', ''
$storageName = ($flat.Substring(0, [Math]::Min(18, $flat.Length)) + 'reg').ToLower()
az storage account check-name --name $storageName --query '{available:nameAvailable,reason:reason}' -o json   # 전역 고유 이름이어야 함
$registryArgs = @("prefix=$prefix", "location=$($aca.location)", "gatewayPrincipalId=$gatewayPrincipalId")

# VNet 통합 환경에서 privatelink.table.core.windows.net이 연결된 경우에만(아래 설명 참고)
$vnetName = '<vnet-name>'
$peSubnetName = 'private-endpoints'
$dnsZoneRg = $rg   # 영역이 VNet의 리소스 그룹에 있으면 해당 그룹으로 변경
$peSubnetId = az network vnet subnet show -g $rg --vnet-name $vnetName -n $peSubnetName --query id -o tsv
$dnsZoneId = az network private-dns zone show -g $dnsZoneRg -n privatelink.table.core.windows.net --query id -o tsv
$registryArgs += @("privateEndpointSubnetId=$peSubnetId", "privateDnsZoneId=$dnsZoneId")

az deployment group what-if --resource-group $rg --template-file infra\registry.bicep --parameters @registryArgs
$tableEndpoint = az deployment group create --resource-group $rg --template-file infra\registry.bicep `
  --parameters @registryArgs --query properties.outputs.tableEndpoint.value -o tsv

$gatewayFqdn = "$gatewayApp.$defaultDomain"
$gatewayArgs = @(
  "gatewayAppName=$gatewayApp", "environmentName=$environment", "location=$($aca.location)",
  "registryName=$registry", "registryResourceGroup=$($acr.resourceGroup)", "gatewayIdentityId=$gatewayIdentityId",
  "imageDigest=$gatewayDigest", "publicOrigin=https://$gatewayFqdn", "entraTenantId=$($config.ENTRA_TENANT_ID)",
  "entraClientId=<gateway-client-id>", "clientSecretUri=$clientSecretUri",
  "registryTableEndpoint=$tableEndpoint", "gatewayIdentityClientId=$gatewayClientId",
  "appPullIdentityId=$appPullIdentityId"
)
az deployment group what-if --resource-group $rg --template-file infra\gateway.bicep --parameters @gatewayArgs
az deployment group create --resource-group $rg --template-file infra\gateway.bicep --parameters @gatewayArgs `
  --query properties.outputs.fqdn.value -o tsv
```

VNet 통합 환경의 VNet이 `privatelink.table.core.windows.net` 프라이빗 DNS 영역에 연결되어 있으면, private endpoint 없는 Storage는 환경 내부에서 NXDOMAIN이 되어 게이트웨이가 레지스트리에 접근할 수 없습니다. 이 경우 위 코드 블록의 `$vnetName`~`$registryArgs +=` 줄(`registry.bicep` what-if/create 이전)로 `privateEndpointSubnetId`와 `privateDnsZoneId`를 `$registryArgs`에 추가합니다(공용 접근은 seed를 위해 유지됨). 해당 연결이 없으면 그 줄들은 건너뜁니다.

`staticUpstreamSuffix`를 생략하면 `.internal.<defaultDomain>`이 쓰입니다. 역할(ACR pull, Key Vault Secrets User, Table Data Contributor)이 전파되려면 몇 분 걸릴 수 있습니다. 출력 FQDN이 `$gatewayFqdn`과 같고 Entra Web 리디렉션 URI와 일치하는지 확인합니다. 다르면 `publicOrigin`과 리디렉션 URI를 실제 FQDN으로 맞춰 재적용합니다. 필요하면 `workloadProfileName`을 추가하고, 재적용 시 `pinnedTraffic`을 9장 규칙대로 명시합니다.

개발자 페이지의 `app.config.json` 다운로드는 이 배포의 리소스 그룹, ACA 환경, ACR 이름과 `APP_PULL_IDENTITY_ID`를 사용합니다. 1장에서 루트 `.env`의 `APP_PULL_IDENTITY_ID`(6장의 **앱 전용 이미지 풀 ID** 이름 또는 전체 리소스 ID)를 읽고, 없으면 `${prefix}-acr-pull-mi`를 사용합니다. Bicep의 `appPullIdentityId`는 필수입니다. 이후 GitHub Actions의 이미지 배포는 이 환경변수를 유지합니다.

## 6. 정적 앱 배포(dashboard, todos)

두 앱이 같은 풀 ID와 `app.bicep`을 사용합니다. ID는 `appNames`의 저장소마다 pull 권한을 받습니다.

```powershell
$identityArgs = @(
  "prefix=$prefix", "location=$($aca.location)", "registryName=$registry",
  "registryResourceGroup=$($acr.resourceGroup)", "appNames=['$dashboardApp','$todosApp']",
  "registryPermissionMode=$mode"
)
az deployment group what-if --resource-group $rg --template-file infra\identity.bicep --parameters @identityArgs
$pullIdentityId = az deployment group create --resource-group $rg --template-file infra\identity.bicep `
  --parameters @identityArgs --query properties.outputs.pullIdentityId.value -o tsv

foreach ($item in @(@($dashboardApp, $dashboardDigest), @($todosApp, $todosDigest))) {
  $appArgs = @(
    "appName=$($item[0])", "environmentName=$environment", "location=$($aca.location)",
    "registryName=$registry", "registryResourceGroup=$($acr.resourceGroup)", "pullIdentityId=$pullIdentityId",
    "imageDigest=$($item[1])"
  )
  az deployment group what-if --resource-group $rg --template-file infra\app.bicep --parameters @appArgs
  az deployment group create --resource-group $rg --template-file infra\app.bicep --parameters @appArgs `
    --query properties.outputs.fqdn.value -o tsv
}
```

출력 FQDN은 internal 주소(`<app>.internal.<defaultDomain>`)입니다. 앱은 게이트웨이를 통해서만 접근합니다.

## 7. 레지스트리 초기 데이터(seed)

게이트웨이 `registry.sample.json`을 복사해 실제 값으로 고친 뒤(API upstream, `scopes`의 API 앱 ID, 앱의 `staticUpstream`=`https://<app>.internal.<defaultDomain>`, 필요하면 `members`) Table에 upsert합니다. 스크립트는 입력을 모두 검증한 뒤 기록하고 운영자의 Azure CLI 자격증명(`DefaultAzureCredential`)을 씁니다. 운영자에게 저장소 계정 범위의 `Storage Table Data Contributor`가 임시로 필요합니다. `GATEWAY_STATIC_UPSTREAM_SUFFIX`는 게이트웨이와 같은 값으로 지정해야 seed가 `staticUpstream`을 같은 규칙으로 검증합니다. 역할은 시드 후 반드시 회수하고, 전파에는 몇 분이 걸릴 수 있습니다. 이후 변경은 관리 화면(`/gw/admin`)으로 합니다.

```powershell
$storageId = az storage account list --resource-group $rg --query "[?primaryEndpoints.table=='$tableEndpoint'].id | [0]" -o tsv
$operatorId = az ad signed-in-user show --query id -o tsv
az role assignment create --assignee-object-id $operatorId --assignee-principal-type User `
  --role 'Storage Table Data Contributor' --scope $storageId

cd gateway
npm ci
$env:REGISTRY_STORE = 'table'
$env:REGISTRY_TABLE_ENDPOINT = $tableEndpoint
$env:GATEWAY_STATIC_UPSTREAM_SUFFIX = ".internal.$defaultDomain"
node scripts/seed-registry.mjs <registry.json>
cd ..

az role assignment delete --assignee $operatorId --role 'Storage Table Data Contributor' --scope $storageId
```

확인: `node gateway\smoke.mjs "https://$gatewayFqdn"`로 `/healthz`, 미로그인 리디렉션, Entra 로그인 리디렉션을 점검합니다(기본 스모크 앱은 `todos`, `SMOKE_APP`으로 변경). 브라우저에서 `https://$gatewayFqdn/app/dashboard/`와 `/app/todos/`로 로그인 → 같은 경로 복귀 → 새로고침 → API 호출(`api/pgapi/...`, `api/todo/...`) 성공을 확인합니다. `/gw/admin`은 `Gateway.Admin` 사용자만 열 수 있어야 합니다. 로컬 todos 개발 서버 주소는 `http://localhost:5174/app/todos/`입니다(`apps/todos/vite.config.mjs`, 포트 고정).

새 앱 등록 확인(예: `todos-copy`를 `todos`와 같은 upstream으로 등록): 로그인한 브라우저에서 `/app/todos-copy/`가 todos upstream으로 프록시되면 성공입니다. 게이트웨이의 404 JSON(`{"code":"NOT_FOUND"}`)이 아니라 nginx 자체의 404 페이지가 보여도 요청이 upstream까지 도달한 것이므로 성공이며, 게이트웨이 앱 목록(홈 또는 `/gw/admin`)에 앱이 나타나야 합니다.

## 8. 새 앱 추가(재배포 없음)

> **신뢰 경계:** 등록된 모든 앱은 게이트웨이와 같은 출처에서 서빙되므로 어떤 앱의 JavaScript든 관리자의 쿠키로 `/gw/api`를 호출할 수 있습니다. 게이트웨이 관리자와 같은 수준으로 신뢰할 수 있는 코드의 앱만 등록하고, 관리자가 신뢰할 수 없는 앱을 여는 상황도 염두에 두세요.

1. `apps/<앱 이름>`에 앱을 만들어 [클라이언트 앱 가이드](../manual/client-app-gateway-token-guide.md) 계약을 따릅니다(저장소 루트 컨텍스트로 빌드하는 nginx 8080 이미지).
2. 이미지를 게시하고 `identity.bicep`의 `appNames`에 새 앱을 추가해 재적용한 뒤 `app.bicep`으로 새 Container App(internal)을 배포합니다(6장).
3. 게이트웨이 **관리 화면에서 앱을 등록**합니다(`staticUpstream`=`https://<app>.internal.<defaultDomain>`, `apis`, `access`, `members`). 필요한 API가 없으면 먼저 API 카탈로그에 추가하고, 게이트웨이 앱 등록에 해당 API의 delegated 권한을 추가·동의합니다. **게이트웨이 Bicep 재배포는 필요 없고**, 변경은 캐시 TTL(기본 30초) 안에 반영됩니다(만료 후 첫 요청은 이전 캐시로 응답하고 백그라운드에서 갱신하므로 한 번 더 요청해야 보일 수 있습니다).
4. 릴리스 자동화가 필요하면 `deploy.yml`의 `target` 선택지·이미지 빌드 분기와 `infra/release.mjs`의 `selectTarget`에 새 target과 `<APP>_APP_NAME` 변수를 추가하고 CD ID 권한(10장)을 확장합니다.

## 9. 검증한 revision 고정

각 앱(`gateway`, `dashboard`, `todos`)에서 확인한 정상 revision을 이후 배포의 기준으로 고정합니다. `$targetApp`에 대상 앱 이름을 지정합니다.

```powershell
function Set-AcaPinnedTraffic([string]$AppId, [hashtable[]]$Traffic) {
  $uri = "${AppId}?api-version=2025-01-01"
  $body = New-TemporaryFile
  try {
    @{ properties = @{ configuration = @{ ingress = @{ traffic = $Traffic } } } } |
      ConvertTo-Json -Depth 8 -Compress | Set-Content -LiteralPath $body.FullName -Encoding utf8
    az rest --method patch --url $uri --body "@$($body.FullName)" -o none
    if ($LASTEXITCODE -ne 0) { throw 'Traffic update failed' }
  } finally {
    Remove-Item -LiteralPath $body.FullName
  }
}

$targetApp = '<gateway-dashboard-or-todos-name>'
$appId = az containerapp show --resource-group $rg --name $targetApp --query id -o tsv
if ($LASTEXITCODE -ne 0 -or -not $appId) { throw 'Container App lookup failed' }
az containerapp revision list --resource-group $rg --name $targetApp -o table
$verifiedRevision = '<verified-revision-name>'
Set-AcaPinnedTraffic $appId @(@{ revisionName = $verifiedRevision; weight = 100 })
az containerapp show --resource-group $rg --name $targetApp --query properties.configuration.ingress.traffic -o json
```

조회 결과에 검증한 revision의 `100` 가중치만 있고 `latestRevision: true` 항목은 없는지 확인합니다. 미반영 시 잠시 후 재조회합니다. 위 REST 호출은 트래픽 배열을 교체하므로 CLI의 가중치 병합으로 `latestRevision` 항목이 남는 문제를 피합니다. Bicep 재적용 시에는 현재 운영 digest와 각 revision의 `revisionName`·`weight`를 `pinnedTraffic`에 명시해 운영 트래픽이 의도와 다르게 바뀌지 않게 합니다.

## 10. GitHub Actions 활성화와 변수 변경

1. 저장소에 GitHub Environment `production`을 만들고 기본 브랜치에서만 배포할 수 있도록 제한합니다. 필요한 승인 절차를 적용합니다. 사설 ACR/ACA 접근이 필요하면 전용 Linux runner를 준비하고 **저장소** 변수 `ACA_DEPLOY_RUNNER`에 label을 지정합니다.
2. 승인된 ID용 그룹에서 `infra\github-oidc.bicep`에 `prefix`, `location`, `githubRepository=<owner>/<repo>`, `githubEnvironment=production`을 전달해 `az deployment group what-if` 후 `create`로 배포하고 `clientId`와 `principalId`를 얻습니다. 이 ID는 앱 런타임 ID와 별개입니다.
3. 운영자가 CD ID의 **principal ID**에 `gateway`, `dashboard`, `todos` 각 앱 범위의 `Container Apps Contributor`, ACA 환경과 ACR 범위의 `Reader`, 기존 권한 모델에 맞는 ACR 범위의 `AcrPush` 또는 ABAC 조건이 있는 `Container Registry Repository Writer`를 부여합니다. ABAC 조건은 저장소 이름이 `GATEWAY_APP_NAME`, `DASHBOARD_APP_NAME`, `TODOS_APP_NAME` 값 중 하나인 경우로 제한합니다. CD ID에는 역할 할당 권한이나 Key Vault 권한을 부여하지 않습니다.
4. **GitHub 변수 변경:** `production` 환경에 `RESOURCE_GROUP_NAME`, `ACA_ENVIRONMENT_NAME`, `GATEWAY_APP_NAME`, **`DASHBOARD_APP_NAME`**, **`TODOS_APP_NAME`**, `CONTAINER_REGISTRY_NAME`, `PREFIX`, `AZURE_CLIENT_ID`(CD ID의 client ID), `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`를 등록합니다. 이전 `ACA_APP_NAME`과 `DASHBOARD_HTTP_SMOKE`는 더 이상 쓰이지 않으므로 삭제합니다.
5. 기본 브랜치에서 `Deploy to Azure Container Apps`를 수동 실행하고 `target`(`gateway`, `dashboard`, `todos`)을 선택합니다. 대상별로 동시 실행이 직렬화됩니다. CD는 다중 revision과 명시적 트래픽 가중치를 확인하고 `latestRevision` 추적이나 revision label이 있으면 진행하지 않습니다. 이미지는 gateway는 `gateway` 컨텍스트, dashboard·todos는 저장소 루트 컨텍스트(`-f apps/<앱>/Dockerfile .`)로 빌드합니다. 새 revision이 Healthy/Running이 되어야 전환합니다. 게이트웨이는 전환 후 스모크(`/healthz` release·미로그인 리디렉션·Entra 리디렉션·`/gw/admin` 리디렉션)를 검증하고 실패하면 이전 가중치 전체를 복구합니다. 정적 앱은 internal ingress라 HTTP 스모크를 건너뛰고 revision 상태까지만 확인합니다. CD는 이미지만 교체하므로 Bicep·환경변수 변경은 5~6장의 재적용으로 반영합니다.
6. **게이트웨이 릴리스 시 모든 사용자 세션과 개발 세션이 끊깁니다**(세션이 메모리에만 있음). 사용량이 적은 시간에 실행하세요.

CI(`ci.yml`)는 `packages/gateway-dev`, dashboard, todos, gateway 테스트와 Bicep 컴파일, 정적 앱 이미지(8080의 `/healthz`, `/app/<앱>/` 200), 게이트웨이 이미지(`REGISTRY_STORE=file`, `registry.sample.json`, 릴리스 `local`)를 검증합니다.

실행이 강제 종료되거나 Azure가 복구 요청을 거부하면, 운영자가 릴리스 로그에 기록된 이전 revision·가중치 전체를 `Set-AcaPinnedTraffic`으로 적용하고 조회 결과를 확인합니다.

## 11. MVP 제약

게이트웨이는 단일 인스턴스·메모리 세션으로 동작합니다(재시작·배포 시 재로그인, 수평 확장 불가, WebSocket 미지원 등). 상세 표와 향후 확장은 [gateway/README.md](../gateway/README.md)를 참고하세요. 레지스트리 Storage는 Entra 인증(공유 키 비활성)만 허용하며, 테이블 private endpoint는 선택 사항입니다(5장). 정책이 공용 접근을 막으면 운영자 PC에서 seed할 수 없으므로 관리 화면(`/gw/admin`)으로 등록합니다.
