# 게이트웨이와 앱 Azure 배포 가이드

게이트웨이(BFF)와 [스타터 기반 정적 앱](../apps/starter-template/README.md)을 Azure Container Apps(ACA)에 배포하고 업데이트·롤백하는 절차입니다. 게이트웨이 운영자는 1~6장을, 기존 게이트웨이에 앱만 추가하는 개발자는 [7장](#7-새-앱-배포)을 따릅니다.

- 인프라 구성과 Bicep 모듈: [인프라 README](../infra/README.md). 실제 리비전·트래픽과 변경 이력은 로컬 [환경별 `deployments.md`](../infra/environments/README.md)에서만 관리합니다.
- 관련 문서: [매뉴얼 목차](README.md), [레지스트리 API·앱 등록](registry-app-api-registration-guide.md), [클라이언트 앱 개발과 페어링](client-app-development-guide.md)

## 1. 배포 구성

```text
브라우저 ─HTTPS·쿠키─▶ gateway (external, replica 1, 포트 3000)
                         ├─ 토큰 없음 ─▶ 스타터 기반 정적 앱 (internal, nginx 8080)
                         ├─ Bearer ────▶ 등록된 백엔드 API (있는 경우)
                         ├─ Table Storage apps/apis (게이트웨이 관리 ID)
                         └─ Gateway 전용 UAMI → Entra Web 앱 FIC (secret 호환 시 Key Vault)
```

| 순서 | 작업 | 템플릿·도구 |
|---|---|---|
| 1 | Entra 게이트웨이 앱 등록, `Gateway.Admin` 역할, API 위임 권한·동의 | `az ad` |
| 2 | `secret` 전용 Key Vault | `infra/keyvault.bicep` |
| 3 | 게이트웨이 관리 ID와 Web 앱 FIC | `infra/gateway-identity.bicep`, `infra/scripts/ensure-gateway-fic.ps1` |
| 4 | Vault 사용 시 필요한 private DNS 영역·private endpoint | `infra/private-dns-zone.bicep`, `infra/keyvault.bicep` |
| 5 | `secret` 전용 client secret 등록 | `az ad app credential reset` → `infra/keyvault-secret.bicep` |
| 6 | 이미지 빌드(ACR) | `az acr build` |
| 7 | 레지스트리 Storage(테이블 `apps`, `apis`, 기본 NSP, 선택: Table private endpoint·소스 업로드 Blob) | `infra/registry.bicep` |
| 8 | 게이트웨이 Container App | `infra/gateway.bicep` |
| 9 | 정적 앱 이미지 pull 권한과 Container App | `infra/identity.bicep`(또는 기존 ID), 스타터 `scripts/deploy.ps1` |
| 10 | 레지스트리에 API·앱 등록 | `/gw/admin` (또는 seed 스크립트) |
| 11 | 검증과 revision 고정 | `gateway/smoke.mjs`, `az containerapp revision` |

운영자가 직접 실행하는 Bicep 단계는 **`az deployment group what-if`로 변경 내용을 먼저 확인한 뒤** `create`로 적용합니다. 스타터 배포 스크립트는 자체 Bicep을 적용하므로 실행 전에 앱 설정의 배포 대상을 확인합니다.

## 2. 사전 준비

신규 환경은 [배포 전 결정표와 권한 기준](../infra/SETUP-GUIDE.md#1-배포-전에-결정할-사항)을 먼저 작성합니다. 기존 환경은 현재 트래픽을 받는 리비전을 기준으로 설정과 선택 기능을 대조합니다.

| 항목 | 내용 |
|---|---|
| 도구 | Azure CLI(`az login` 완료, `az extension add --name containerapp`), Node.js 22.18 이상, Git, PowerShell 7(`pwsh`) |
| 기존 리소스 | ACA 환경, ACR(같은 구독). VNet 통합 환경이면 VNet과 private endpoint용 서브넷 |
| Azure 권한 | 리소스 그룹 `Contributor` + 역할 할당 권한(`User Access Administrator` 또는 `Owner`). Bicep이 관리 ID에 역할을 부여합니다 |
| Entra 권한 | 앱 등록 생성, 앱 역할 할당, 관리자 동의를 할 수 있는 계정(예: Cloud Application Administrator). 없으면 해당 관리자에게 4.1을 요청 |
| API 정보(선택) | 백엔드 API를 연결할 때만 대상 API의 Entra 앱 ID, 위임 scope, 호스트 주소 필요 |
| 배포 설정 | 대상 리소스 그룹, ACA 환경, 게이트웨이 앱 이름, ACR, 이름 접두사(21자 이하), Entra 테넌트 ID |

## 3. 변수와 도우미 함수

[환경 선택 규칙](../infra/environments/README.md)에 따라 프로필을 명시하고 `index.json`과 `infra/environments/<profile>/`의 `.env`·`deployments.md`를 대조합니다. 저장소 루트에서 PowerShell을 열고 아래 자리표시자를 해당 환경 값으로 바꿉니다. 자동 로드되지 않습니다. 기본 구성은 로그인용 Entra 앱과 Azure 구독의 테넌트가 같습니다.

```powershell
$environmentProfile = '<profile>'        # index.json에 등록한 프로필 이름
$rg = '<resource-group>'
$environment = '<aca-environment>'
$gatewayApp = '<gateway-container-app>'
$registry = '<acr-name>'
$prefix = '<resource-name-prefix>'
$tenantId = '<tenant-id>'
$authMode = 'fic'                         # ENTRA_CLIENT_AUTH_MODE. 호환 설치만 secret
$subscriptionId = '<subscription-id>'
$appPullIdentityId = "$prefix-acr-pull-mi" # 앱 배포용 ID 이름 또는 리소스 ID
$mode = 'rbac'                            # RBAC + ABAC이면 abac
$managementEnabled = 'true'              # MANAGEMENT_API_ENABLED
$cliClientId = ''                        # MANAGEMENT_CLI_CLIENT_ID (gwctl 사용 시 필수)
$deploymentsEnabled = 'true'             # DEPLOYMENTS_ENABLED (플랫폼 구성)
$appsResourceGroup = '<apps-resource-group>' # APPS_RESOURCE_GROUP (웹 전용이면 빈 문자열 가능)
$appsRg = if ($appsResourceGroup.Trim()) { $appsResourceGroup.Trim() } else { $rg }
$autoDelete = 'false'                    # DEPLOYMENT_AUTO_DELETE (전용 그룹의 관리자 삭제)
$graphEnabled = 'false'                  # REGISTRY_MEMBER_GRAPH_ENABLED
$workloadProfile = ''                    # 지정 시 실제 프로필 이름 (예: Consumption)
$peSubnetId = $null                      # PE를 사용할 때만 4.4에서 설정
$tableZoneId = $null                     # Table PE를 사용할 때만 4.7에서 설정
$enableStorageNsp = 'true'               # ENABLE_STORAGE_NSP (기본값; 대상 구독 인바운드 허용 승인 확인)

$account = az account show --query '{subscription:id,tenant:tenantId}' -o json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $account.tenant -ne $tenantId -or $account.subscription -ne $subscriptionId) {
    throw 'Azure tenant or subscription mismatch'
}
$groupId = az group show --subscription $subscriptionId -n $rg --query id -o tsv
if ($LASTEXITCODE -ne 0 -or $groupId -ne "/subscriptions/$subscriptionId/resourceGroups/$rg") {
    throw 'Resource group lookup failed or target mismatch'
}
$aca = az containerapp env show -g $rg -n $environment | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $aca.id) { throw 'ACA environment lookup failed' }
$acr = az acr show -n $registry | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $acr.id) { throw 'ACR lookup failed' }
$defaultDomain = $aca.properties.defaultDomain
$location = $aca.location
$gatewayFqdn = "$gatewayApp.$defaultDomain"

function Invoke-Bicep([string]$Template, [string[]]$Params, [string]$TargetGroup = $rg) {
  az deployment group what-if --resource-group $TargetGroup --template-file $Template --parameters @Params | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "what-if failed: $Template" }
  if ((Read-Host "Apply $Template? (y/N)") -ne 'y') { throw 'Cancelled' }
  $out = az deployment group create --resource-group $TargetGroup --template-file $Template --parameters @Params `
    --query properties.outputs -o json
  if ($LASTEXITCODE -ne 0) { throw "deployment failed: $Template" }
  $out | ConvertFrom-Json
}
```

**확인:** `$defaultDomain`과 `$gatewayFqdn`이 출력되고(`$gatewayFqdn`) `az account show`의 구독·테넌트가 대상과 같습니다.

what-if 결과를 읽을 때: Container App 재적용 시 `maxInactiveRevisions`, `scale.cooldownPeriod` 같은 **서버 기본값 항목이 `-`(삭제)로 표시**되는 것은 무시해도 됩니다. 그 밖의 삭제·교체(`-`, `~` 중 ingress, 이미지, 역할 할당 등)는 의도한 변경인지 확인합니다.

## 4. 최초 플랫폼 구성

### 4.1 Entra 게이트웨이 앱 등록

운영 콜백 URI와 로그아웃 후 돌아올 루트 URI를 등록합니다. 아래 신규 생성 예시는 로컬 개발도 포함합니다. 운영 전용이면 `localhost:8080` URI 두 개를 제외하세요. **재사용 시** `$entraClientId`를 `ENTRA_CLIENT_ID` 값으로 설정하고 신규 생성 대신 기존 Web 앱의 URI와 `Gateway.Admin` 역할을 확인·병합합니다. [Entra 앱 등록과 역할](../infra/README.md#entra-앱-등록과-역할)을 참고하세요.

1. 앱 등록과 서비스 주체를 만듭니다.

   ```powershell
   $role = @{ allowedMemberTypes = @('User'); description = 'Manage the gateway app registry'
              displayName = 'Gateway.Admin'; id = [guid]::NewGuid().ToString(); isEnabled = $true; value = 'Gateway.Admin' }
   ConvertTo-Json -InputObject @($role) -Depth 4 | Set-Content -LiteralPath appRoles.json -Encoding ascii
   $entraApp = az ad app create --display-name "$prefix-gateway" --sign-in-audience AzureADMyOrg `
     --web-redirect-uris "https://$gatewayFqdn/auth/callback" "http://localhost:8080/auth/callback" `
       "https://$gatewayFqdn/" "http://localhost:8080/" `
     --app-roles '@appRoles.json' | ConvertFrom-Json
   Remove-Item -LiteralPath appRoles.json
   $entraClientId = $entraApp.appId
   $entraSp = az ad sp create --id $entraClientId | ConvertFrom-Json
   ```

   **확인:** `az ad app show --id $entraClientId --query "{redirect:web.redirectUris,roles:appRoles[].value}" -o json`에 운영 URI 2개(로컬 포함 시 4개)와 `Gateway.Admin`이 있습니다. 루트 주소(`/`)는 로그아웃 후 돌아올 `post_logout_redirect_uri`입니다. 기존 앱을 재사용하면 `--app-roles`가 목록 전체를 교체하므로 기존 역할과 병합하고, `$entraSp = az ad sp show --id $entraClientId | ConvertFrom-Json`으로 같은 테넌트의 서비스 주체를 조회합니다. 조회 실패 시 할당을 중단합니다.

   **개발자 역할(선택):** 개발자 페이지(`/gw/dev`)를 쓰려면 앱 역할 `Gateway.Developer`(`allowedMemberTypes`는 `["User"]`. 그룹에 할당하는 경우도 이 값으로 허용되며, 그룹 할당은 Entra ID 요금제에 따라 쓸 수 없을 수 있음)를 추가합니다. 위 `appRoles.json`에 같은 형식의 항목(`displayName`·`value` = `Gateway.Developer`, 새 GUID)을 **기존 역할과 병합**해 `az ad app update --id $entraClientId --app-roles '@appRoles.json'`을 실행합니다. 새로 만드는 경우에는 `$role`을 두 항목의 배열로 만듭니다. 할당은 아래 3번과 같은 `appRoleAssignedTo` 호출에서 `Gateway.Developer`의 역할 ID와 사용자·그룹 ID를 씁니다. 역할은 로그인 시 ID 토큰에서 읽으므로 **할당 후 다시 로그인**해야 합니다.

2. 연결할 API가 있을 때만 [대상 API의 Entra 위임 권한과 동의](registry-app-api-registration-guide.md#8-새-api의-entra-위임-권한과-동의)를 설정합니다. 기본 스타터는 API 권한이 필요하지 않습니다.

   사용자 동의가 제한된 테넌트에서 로그인 scope(`openid`, `profile`, `offline_access`)에 조직 동의가 필요하다면 Microsoft Graph 위임 권한도 추가합니다. 권한을 검토한 뒤 `admin-consent`를 실행합니다.

   ```powershell
   $graph = '00000003-0000-0000-c000-000000000000'
   foreach ($scope in 'openid', 'profile', 'offline_access') {
     $id = az ad sp show --id $graph --query "oauth2PermissionScopes[?value=='$scope'].id | [0]" -o tsv
     az ad app permission add --id $entraClientId --api $graph --api-permissions "$id=Scope"
   }
   az ad app permission admin-consent --id $entraClientId
   ```

   **확인:** 조직 동의를 부여했다면 `az ad app permission list-grants --id $entraClientId --query "[].scope" -o tsv`에 동의한 scope가 보입니다.

3. 운영자가 승인한 사용자에게 `Gateway.Admin`을 할당합니다. 기존 할당이 있으면 중복 생성하지 않습니다.

   ```powershell
   $userId = az ad user show --id '<승인된 관리자 UPN>' --query id -o tsv
   $roleId = az ad app show --id $entraClientId --query "appRoles[?value=='Gateway.Admin'].id | [0]" -o tsv
   if (!$userId -or !$roleId -or !$entraSp.id -or $entraSp.appId -ne $entraClientId) { throw 'Check admin, role and enterprise application' }
   @{ principalId = $userId; resourceId = $entraSp.id; appRoleId = $roleId } | ConvertTo-Json -Compress |
     Set-Content -LiteralPath role-assignment.json -Encoding ascii
   az rest --method post --url "https://graph.microsoft.com/v1.0/servicePrincipals/$($entraSp.id)/appRoleAssignedTo" `
     --headers Content-Type=application/json --body '@role-assignment.json' -o none
   Remove-Item -LiteralPath role-assignment.json
   ```

   **확인:** `az rest --method get --url "https://graph.microsoft.com/v1.0/servicePrincipals/$($entraSp.id)/appRoleAssignedTo" --query "value[].principalDisplayName" -o tsv`에 관리자 이름이 있습니다.

### 4.2 Key Vault

**신규 `fic`는 4.2, Vault용 4.4, 4.5를 실행하지 않습니다.** Table의 네트워크 준비는 별개입니다. 기존 설치는 [FIC 전환과 복귀](#fic-전환과-복귀)를 먼저 확인하세요.

```powershell
$kv = Invoke-Bicep infra\keyvault.bicep @("prefix=$prefix", "location=$location")
$vaultName = $kv.vaultName.value
```

**확인:** `$vaultName`이 `<prefix>-kv`입니다. purge protection이 켜지므로 같은 이름은 삭제 후에도 보존 기간 동안 재사용할 수 없습니다.

Vault는 `publicNetworkAccess: 'Enabled'`, Storage는 기본 [NSP 구성](../infra/README.md#storage-nsp와-구독-규칙)의 `SecuredByPerimeter`를 사용합니다. Private endpoint를 추가해도 이 값들은 바뀌지 않습니다. 사설 전용 정책이면 기본 템플릿 적용을 중단하고, 승인된 `Disabled` 및 private endpoint/DNS를 별도 구성합니다.

### 4.3 게이트웨이 관리 ID

```powershell
if ($authMode -cnotin 'fic','secret') { throw 'Invalid Gateway authentication mode' }
$identityArgs = @(
  "prefix=$prefix", "location=$location", "registryName=$registry", "registryResourceGroup=$($acr.resourceGroup)",
  "gatewayAppName=$gatewayApp", "registryPermissionMode=$mode")
if ($authMode -ceq 'secret') { $identityArgs += "vaultName=$vaultName" }
$gwId = Invoke-Bicep infra\gateway-identity.bicep $identityArgs
$gatewayIdentityId = $gwId.gatewayIdentityId.value
$gatewayIdentityClientId = $gwId.gatewayIdentityClientId.value
$gatewayPrincipalId = $gwId.gatewayPrincipalId.value
```

**확인:** 세 값이 비어 있지 않습니다(`<prefix>-gateway-mi`).

`fic`에서는 Web 앱과 UAMI가 같은 테넌트이고 UAMI가 이 Gateway 전용인지 운영자가 확인합니다. 공유되거나 확인할 수 없으면 중단합니다. Web 앱 자격 증명 관리 권한으로 **앱 등록에** 신뢰를 추가합니다. 런타임은 UAMI client ID, 신뢰의 subject는 UAMI principal ID입니다. 이름은 Web 앱 내 환경별로 고유하게 정합니다.

```powershell
if ($authMode -ceq 'fic') {
  $fic = @{ TenantId=$tenantId; AppClientId=$entraClientId; GatewayPrincipalId=$gatewayPrincipalId; Name="$gatewayApp-fic" }
  & .\infra\scripts\ensure-gateway-fic.ps1 @fic
}
```

`unchanged`면 재등록하지 않습니다. `missing`일 때만 대상을 대조하고 승인 후 `& .\infra\scripts\ensure-gateway-fic.ps1 @fic -Apply`를 실행합니다. `created` 또는 재조회 `unchanged`를 확인합니다. 권한 부족·충돌은 중단합니다. 생성 직후 조회되지 않으면 전파를 기다렸다가 **조회부터** 반복합니다. issuer는 `https://login.microsoftonline.com/{tenantId}/v2.0`, audience는 `api://AzureADTokenExchange`입니다. API 권한이나 동의를 자동 부여하지 않습니다.

Graph 자동 조회를 선택한 경우 이 시점에 `$gatewayPrincipalId`에 [Graph 앱 역할](registry-member-migration.md)을 별도 승인·할당합니다. 앱 이미지 pull용 ID는 위 모듈이 만들지 않습니다. 기존 ID가 없으면 [7장](#7-새-앱-배포)의 `identity.bicep` 절차로 준비하세요.

### 4.4 공용 네트워크가 차단된 구독: Key Vault private endpoint

Key Vault를 사설 경로로 연결할 때 실행합니다. VNet과 private endpoint 서브넷은 실제 리소스 이름을 사용합니다. Table에만 사설 경로가 필요하면 아래에서 `$vnetId`, `$peSubnetId`까지만 준비하고 Key Vault 배포는 건너뜁니다.

```powershell
$vnetName = '<vnet-name>'
$vnetId = az network vnet show -g $rg -n $vnetName --query id -o tsv
$peSubnetId = az network vnet subnet show -g $rg --vnet-name $vnetName -n '<PE 서브넷 이름>' --query id -o tsv
if ($LASTEXITCODE -ne 0 -or !$peSubnetId) { throw 'PE subnet lookup failed' }

# privatelink.vaultcore.azure.net 영역이 없을 때만
$zone = Invoke-Bicep infra\private-dns-zone.bicep @('zoneName=privatelink.vaultcore.azure.net', "vnetId=$vnetId")
$kvZoneId = $zone.zoneId.value
# 이미 있으면: $kvZoneId = az network private-dns zone show -g <zone-rg> -n privatelink.vaultcore.azure.net --query id -o tsv

$kv = Invoke-Bicep infra\keyvault.bicep @("prefix=$prefix", "location=$location",
  "privateEndpointSubnetId=$peSubnetId", "privateDnsZoneId=$kvZoneId")
```

**확인:** `az network private-endpoint list -g $rg --query "[].name" -o tsv`에 Key Vault private endpoint가 있습니다. 데이터 평면(`az keyvault secret set`)은 막혀 있으므로 다음 단계처럼 ARM으로 시크릿을 등록합니다.

### 4.5 client secret 등록

**`secret` 호환 설치 전용입니다. `fic`이면 4.6으로 이동합니다.**

secret을 화면에 출력하거나 파일에 저장하지 않고 `keyvault-secret.bicep`의 `@secure()` 매개변수로 넘깁니다. 아래 명령은 값이 프로세스 인수에 전달되므로 승인된 운영 환경에서만 실행하고, CLI 디버그 출력·명령 추적은 켜지 않습니다. 이 단계에는 `what-if`를 사용하지 않습니다.

```powershell
$secret = az ad app credential reset --id $entraClientId --append --display-name gateway --years 1 --query password -o tsv
if ($LASTEXITCODE -ne 0 -or -not $secret) { throw 'Could not create the Entra client secret' }
try {
  $clientSecretUri = az deployment group create -g $rg --template-file infra\keyvault-secret.bicep `
    --parameters "vaultName=$vaultName" "secretValue=$secret" --query properties.outputs.secretUri.value -o tsv
  if ($LASTEXITCODE -ne 0 -or -not $clientSecretUri) { throw 'Key Vault secret deployment failed' }
} finally {
  Remove-Variable secret
}
```

**확인:** `$clientSecretUri`가 `https://<prefix>-kv.vault.azure.net/secrets/gateway-entra-client-secret`입니다. `credential reset`은 `--append` 없이 실행하면 기존 secret을 **모두 교체**합니다. 만료일(`--years 1`)을 운영 일정에 기록합니다.

### 4.6 이미지 빌드

게이트웨이 이미지는 커밋된 `gateway` 트리만 `git archive`로 내보내 ACR에서 빌드합니다. 스타터 이미지는 [7장](#7-새-앱-배포)의 스크립트로 앱 프로젝트를 컨텍스트로 하여 따로 빌드합니다. ACR 저장소 이름은 Container App 이름과 같아야 합니다.

```powershell
$commit = git rev-parse --short=12 HEAD
$tag = "$commit-$(Get-Date -Format yyyyMMddHHmmss)"
$ctx = Join-Path ([IO.Path]::GetTempPath()) ("gateway-acr-" + [guid]::NewGuid())
try {
  New-Item -ItemType Directory -Path $ctx | Out-Null
  git archive --format=tar -o "$ctx.tar" HEAD:gateway
  if ($LASTEXITCODE -ne 0) { throw 'Gateway archive failed' }
  tar -xf "$ctx.tar" -C $ctx
  if ($LASTEXITCODE -ne 0) { throw 'Gateway archive extraction failed' }
  az acr build --registry $registry --image "${gatewayApp}:$tag" --file Dockerfile `
    --build-arg "RELEASE_ID=$tag" $ctx
  if ($LASTEXITCODE -ne 0) { throw 'Gateway image build failed' }
  $gatewayDigest = az acr repository show -n $registry --image "${gatewayApp}:$tag" --query digest -o tsv
  if ($LASTEXITCODE -ne 0 -or $gatewayDigest -notmatch '^sha256:[a-f0-9]{64}$') { throw 'Image digest lookup failed' }
} finally {
  if (Test-Path -LiteralPath "$ctx.tar") { Remove-Item -LiteralPath "$ctx.tar" }
  if (Test-Path -LiteralPath $ctx) { Remove-Item -Recurse -LiteralPath $ctx }
}
```

**확인:** `$gatewayDigest`가 `sha256:`으로 시작합니다. ACR Tasks를 사용할 수 없다면 `docker build --build-arg "RELEASE_ID=$tag" --tag "<acr-login-server>/${gatewayApp}:$tag" .\gateway`로 빌드한 후 승인된 경로로 이미지를 게시하고 digest를 조회합니다.

### 4.7 레지스트리 Storage

```powershell
$registryArgs = @("prefix=$prefix", "location=$location", "gatewayPrincipalId=$gatewayPrincipalId", "enableStorageNsp=$enableStorageNsp")
# 기본 배포의 Blob·Queue·배포 Table은 다음 deployment.bicep 단계에서 구성합니다.
# enableSourceUploads는 레거시 운영자 업로드 전용이며 여기서는 사용하지 않습니다.
# Private endpoint가 필요할 때만 $peSubnetId와 VNet에 연결된 Table DNS 영역의 ID를 준비
if ($peSubnetId -and $tableZoneId) {
  $registryArgs += @("privateEndpointSubnetId=$peSubnetId", "privateDnsZoneId=$tableZoneId")
}

$reg = Invoke-Bicep infra\registry.bicep $registryArgs
$tableEndpoint = $reg.tableEndpoint.value
```

사설 경로라면 `$peSubnetId`는 4.4대로 조회하고, `$tableZoneId`는 기존 `privatelink.table.core.windows.net` 영역의 리소스 ID를 사용합니다. 영역이 없다면 `Invoke-Bicep infra\private-dns-zone.bicep @('zoneName=privatelink.table.core.windows.net', "vnetId=$vnetId")`의 `zoneId.value`를 사용합니다. 이 두 값은 배포 명령 전에 준비하세요.

**확인:** `$tableEndpoint`는 `https://<storage-account>.table.core.windows.net/`입니다. 계정 이름은 접두사에서 하이픈을 뺀 뒤 최대 18자로 자르고 `reg`를 붙인 소문자이며, 전역에서 고유해야 합니다.

기본값 `ENABLE_STORAGE_NSP=true`로 설치했다면 `SecuredByPerimeter`, `default` 프로필의 대상 구독 인바운드 규칙 및 `Enforced` 연결을 함께 확인합니다. NSP 없이 신규 설치하려면 조직 정책에서 `Enabled`를 허용하는 경우에만 `false`를 지정합니다. 기존 Storage에 전환을 적용할 때는 [기존 계정 NSP 절차](../infra/README.md#storage-nsp와-구독-규칙)를 사용합니다.

소스 업로드 옵션을 사용했다면 `$reg.uploadContainerUrl.value`가 `https://<storage-account>.blob.core.windows.net/upload`인지 확인합니다. 이미 생성된 Storage 계정에 추가하려면 기존 계정 설정을 재적용하지 않는 [소스 업로드 스토리지 절차](../infra/README.md#소스-업로드-스토리지)를 사용하세요.

### 4.7.1 기본 개발 앱 배포 플랫폼

기본 설치에는 **ACA Worker Job, 고정 ACR Task, Storage Queue `deployments`, 비공개 Blob 컨테이너 `upload`, Table `deployments`와 필요한 관리 ID·RBAC**를 포함합니다. 기존 `apps`, `apis` Table과 ACA 환경·ACR은 재사용합니다. 웹 전용 설치는 `$deploymentsEnabled='false'`로 설정하고 이 단계를 건너뜁니다.

**신규 설치 전용입니다.** 같은 구독의 빈 앱 전용 그룹에서 Registry 정책을 사용합니다. 앱 등록만으로는 ACA를 만들지 않습니다. 최초 배포 요청 시 Worker가 고정 ACA와 대기 리비전을 만들며 빌드 실패 후에도 비용이 발생할 수 있습니다. 관리자 수동 리비전 비활성화 권한은 기본 포함되지만 자동 정리와 앱 삭제는 별도입니다. 그룹 범위 권한과 비용을 승인한 뒤 진행합니다.

기존 환경에서는 이 절차를 다시 실행하지 않습니다. [작업 배출](gateway-worker-guide.md#기존-설치-이관)과 [정책 이관](gateway-worker-guide.md#관리-앱-정책-이관과-원복) 전에는 기존 `deploymentPolicySource=env`, `deploymentAutoPrepare=false` 등 실제 값을 명시합니다. 이미 자동 준비 중이면 **이미지만 바꾸지 말고** 새 템플릿과 함께 [예약 정보도 이전](gateway-worker-guide.md#자동-준비-전환과-중단)합니다.

1. `infra/build-input/`와 `gateway-worker/`를 **각각 커밋된 트리에서** 빌드합니다. 기존 승인된 digest가 있으면 재빌드 대신 `.env`의 `DEPLOYMENT_HELPER_IMAGE`, `DEPLOYMENT_WORKER_IMAGE`를 사용합니다. 두 값은 태그가 아닌 전체 `@sha256:...` 참조여야 합니다.

   ```powershell
   $images = @{}
   $buildTag = "$(git rev-parse --short=12 HEAD)-$(Get-Date -Format yyyyMMddHHmmss)"
   foreach ($build in @(
     @{ key='helper'; tree='infra/build-input'; repository='ikgw-build-input' },
     @{ key='worker'; tree='gateway-worker'; repository="$prefix-deployment-worker" }
   )) {
     $ctx = Join-Path ([IO.Path]::GetTempPath()) ("appmgr-build-" + [guid]::NewGuid())
     try {
       New-Item -ItemType Directory -Path $ctx | Out-Null
       git archive --format=tar -o "$ctx.tar" "HEAD:$($build.tree)"
       if ($LASTEXITCODE -ne 0) { throw 'Platform image archive failed' }
       tar -xf "$ctx.tar" -C $ctx
       if ($LASTEXITCODE -ne 0) { throw 'Platform image extraction failed' }
       $tagged = "$($build.repository):$buildTag"
       az acr build --subscription $subscriptionId --registry $registry --image $tagged `
         --file (Join-Path $ctx 'Dockerfile') $ctx
       if ($LASTEXITCODE -ne 0) { throw 'Platform image build failed' }
       $digest = az acr repository show --subscription $subscriptionId -n $registry `
         --image $tagged --query digest -o tsv
       if ($LASTEXITCODE -ne 0 -or $digest -notmatch '^sha256:[a-f0-9]{64}$') { throw 'Platform digest lookup failed' }
       $images[$build.key] = "$($acr.loginServer)/$($build.repository)@$digest"
     } finally {
       if (Test-Path -LiteralPath "$ctx.tar") { Remove-Item -LiteralPath "$ctx.tar" }
       if (Test-Path -LiteralPath $ctx) { Remove-Item -Recurse -LiteralPath $ctx }
     }
   }
   $helperImage = $images.helper
   $workerImage = $images.worker
   ```

2. 앱 pull ID를 먼저 준비합니다(없으면 [7장](#7-새-앱-배포)의 `identity.bicep`). 별도 앱 그룹이 없으면 `apps-group.bicep`에 Worker principal ID를 생략해 **구독 배포**로 그룹과 전용 역할을 준비합니다. `what-if` 후 변경을 승인하고 `create`를 실행합니다. 기존 그룹은 위치·태그를 변경하지 않습니다.

   ```powershell
   az deployment sub what-if --subscription $subscriptionId --location $location `
     --template-file infra\apps-group.bicep --parameters "location=$location" "appsResourceGroupName=$appsRg"
   # 검토·승인 후
   az deployment sub create --subscription $subscriptionId --location $location `
     --template-file infra\apps-group.bicep --parameters "location=$location" "appsResourceGroupName=$appsRg"
   if ($LASTEXITCODE -ne 0) { throw 'App group preparation failed' }
   ```

3. 기본 플랫폼을 적용합니다. `DEPLOYMENT_WORKER_JOB_NAME`, `DEPLOYMENT_WORKER_IDENTITY_NAME`, `DEPLOYMENT_TASK_NAME`을 별도 지정했다면 아래 인수에 각각 `jobName`, `workerIdentityName`, `taskName`으로 추가합니다. 생략 시 `<prefix>-deployment-worker`, `<prefix>-worker-mi`, `<prefix>-app-build`입니다. 접두사가 14자 이상이면 Job 이름만 `<앞10자>-worker-<환경·접두사 hash13자>`로 생성해 31자 제한과 이름 충돌을 처리합니다. 명시적 Job 이름도 소문자 영문자로 시작하는 2~31자여야 합니다.

   ```powershell
   $storageAccountName = ([uri]$tableEndpoint).Host.Split('.')[0]
   $pull = if ($appPullIdentityId.StartsWith('/subscriptions/')) {
     az identity show --ids $appPullIdentityId -o json | ConvertFrom-Json
   } else {
     az identity show --subscription $subscriptionId -g $rg -n $appPullIdentityId -o json | ConvertFrom-Json
   }
   if ($LASTEXITCODE -ne 0 -or !$pull.id) { throw 'App pull identity lookup failed' }
   $workerName = "$prefix-worker-mi" # 별도 지정 시 실제 DEPLOYMENT_WORKER_IDENTITY_NAME
   . .\infra\scripts\verify-common.ps1
   $cfg = Get-EnvironmentProfile $environmentProfile
   if ($cfg.SUBSCRIPTION_ID -ne $subscriptionId -or $cfg.TENANT_ID -ne $tenantId -or
       $cfg.RESOURCE_GROUP -ne $rg -or $cfg.APPS_RESOURCE_GROUP -ne $appsRg -or
       $cfg.ACA_ENV_NAME -ne $environment -or $cfg.GATEWAY_APP_NAME -ne $gatewayApp -or
       $cfg.ACR_NAME -ne $registry) { throw 'Installation target mismatch' }
   if ((Read-Host 'Portal 직접 쓰기 금지 및 외부 CI/CD·IaC 제외를 확인했습니까? (y/N)') -ne 'y') {
     throw 'Single writer not confirmed'
   }
   $install = & .\infra\scripts\initialize-managed-deployment.ps1 -Profile $environmentProfile `
     -WorkerImage $workerImage -PullIdentityId $pull.id -SingleWriterConfirmed
   if ($install.AcaTagsVerified -isnot [bool] -or !$install.AcaTagsVerified -or
       $install.SingleWriterVerified -isnot [bool] -or !$install.SingleWriterVerified) {
     throw 'Installation verification failed'
   }
   $policyArgs = @("deploymentAutoDelete=$autoDelete",
     "deploymentAcaTagsVerified=$($install.AcaTagsVerified.ToString().ToLowerInvariant())",
     "deploymentSingleWriterVerified=$($install.SingleWriterVerified.ToString().ToLowerInvariant())")
   $platformArgs = @(
     "workerIdentityName=$workerName",
     "prefix=$prefix", "location=$location", "environmentName=$environment",
     "storageAccountName=$storageAccountName", "registryName=$registry",
     "registryResourceGroup=$($acr.resourceGroup)", "registryPermissionMode=$mode",
     "gatewayPrincipalId=$gatewayPrincipalId", "pullIdentityId=$($pull.id)",
     "gatewayAppName=$gatewayApp", "appsResourceGroupName=$appsRg",
     "reservedRepositories=$($install.ReservedRepositories)",
     "deploymentBootstrapImage=$($install.BootstrapImage)",
     "helperImage=$helperImage", "workerImage=$workerImage")
   $platform = Invoke-Bicep infra\deployment.bicep ($platformArgs + $policyArgs)
   ```

   [설치 스크립트](../infra/scripts/initialize-managed-deployment.ps1)는 Bicep 미리 보기 **전에** Bootstrap 이미지를 빌드하고, [검증 스크립트](../infra/scripts/verify-install-aca.ps1)로 임시 내부 ACA·Job·관리 ID·역할을 사용합니다. 비용과 임시 쓰기를 사전 승인하고 앱 pull ID에 Bootstrap과 Worker 이미지 읽기 권한을 먼저 준비합니다. 검증은 내부 주소·두 레이블·태그 왕복과 복원, 그룹 및 역할을 확인합니다. [단일 작성자](gateway-worker-guide.md#단일-작성자-운영-규칙)는 외부 쓰기 금지에 대한 운영자 확인도 필요합니다. 실패하면 남은 임시 리소스를 확인하고 중단합니다. 결과와 승인 근거, digest, 예약 저장소 스냅샷을 프로필 이력에 남기고 다른 환경에 복사하지 않습니다.

   기존 수동 앱 재배포 시에는 PowerShell 7.4 이상에서 `.\infra\scripts\resolve-delete-assignments.ps1 -SubscriptionId $subscriptionId -AppsResourceGroup $appsRg -WorkerPrincipalId $workerOid -ManagedApps $managedApps`로 실제 Worker 역할 할당 ID를 조회합니다. 조회 실패·중복·불일치 시 빈 값으로 우회하지 않습니다. `deployment.bicep`, `deployment-platform.bicep`, `apps-group.bicep`, `app-writer-assignment.bicep`에 같은 `existingDeleteAssignmentIds`를 전달합니다.

   중첩 What-If가 관리 ID의 principal ID를 해석하지 못해 `Unsupported`를 표시하면 **적용을 중단**합니다. Worker ID와 `deployment-task.bicep`의 Task를 먼저 준비한 뒤 실제 principal ID로 `deployment-acr-access.bicep`, `deployment-pull-access.bicep`, `deployment-platform.bicep`을 개별 미리 보기합니다. 앱 그룹 역할도 남으면 `app-writer-assignment.bicep`에 실제 역할 ID·Worker principal ID를 전달해 별도 확인합니다. 확인한 범위만 통합 모듈로 적용합니다.

4. Job의 이미지 digest, `DEPLOYMENT_APPS_RESOURCE_GROUP_ID`(선택한 그룹 전체 ARM ID), Registry 정책·검증 값, 큐·Table·Task를 대조합니다. Gateway만 고정 ACR Task에 제출하고 Worker는 결과를 읽습니다. Gateway·Worker·Task의 Storage 및 ACR 접근 경로와 RBAC를 확인합니다. Table PE는 Blob·Queue에 적용되지 않습니다. 사설 전용 Storage는 Blob·Queue DNS/PE 및 Task 실행 네트워크도 준비해야 합니다.

`$platform.deploymentEndpoints.value`, `$platform.gatewayBuild.value`의 URL·Task ID·ACR 리전과 두 이미지 digest를 환경별 `.env`에 기록합니다. Task의 리전은 ACA 리전이 아니라 실제 ACR 리전입니다. 공유 ACR 모드에서 Worker·앱 pull ID에는 레지스트리 읽기, Task에는 이미지 읽기/쓰기, Gateway에는 지정 Task 제출에 필요한 관리 평면 권한만 부여합니다. 신규 환경의 ABAC 역할도 동적 앱 저장소를 위해 레지스트리 전체 데이터 범위이며 앱별 격리가 아닙니다.

### 4.8 게이트웨이

아래 코드는 **최초 설치 전용**입니다. 3절의 네 변수에 환경별 선택을 반영합니다. `gwctl`은 [관리 API 권한과 동의](gateway-management-cli.md#운영자-web과-cli의-관리-권한-공유하기), Graph는 [관리 ID 역할 할당](registry-member-migration.md)이 각각 필요합니다. `.env`에만 기록하면 적용되지 않습니다.

```powershell
if ($managementEnabled -cnotin 'true','false' -or $graphEnabled -cnotin 'true','false') {
  throw 'Feature flags must be lowercase true or false'
}
$gatewayArgs = @(
  "gatewayAppName=$gatewayApp", "environmentName=$environment", "location=$location",
  "appsResourceGroupName=$appsRg",
  "registryName=$registry", "registryResourceGroup=$($acr.resourceGroup)", "gatewayIdentityId=$gatewayIdentityId",
  "imageDigest=$gatewayDigest", "publicOrigin=https://$gatewayFqdn", "entraTenantId=$tenantId",
  "entraClientId=$entraClientId", "entraClientAuthMode=$authMode",
  "registryTableEndpoint=$tableEndpoint", "gatewayIdentityClientId=$gatewayIdentityClientId",
  "appPullIdentityId=$appPullIdentityId", "managementApiEnabled=$managementEnabled",
  "registryMemberGraphEnabled=$graphEnabled")
if ($authMode -ceq 'secret') { $gatewayArgs += "clientSecretUri=$clientSecretUri" }
if ($managementEnabled -ceq 'true') {
  if (!$cliClientId -or $cliClientId -eq $entraClientId) { throw 'Separate CLI client ID required' }
  $gatewayArgs += "managementCliClientId=$cliClientId"
}
if ($workloadProfile) { $gatewayArgs += "workloadProfileName=$workloadProfile" }
if ($deploymentsEnabled -ceq 'true') {
  if (!$platform.deploymentEndpoints.value -or !$platform.gatewayBuild.value) {
    throw 'Prepare and validate the deployment platform before opening Gateway submissions'
  }
  $endpoints = ConvertTo-Json $platform.deploymentEndpoints.value -Compress
  $build = ConvertTo-Json $platform.gatewayBuild.value -Compress
  $gatewayArgs += @("deploymentEndpoints=$endpoints", "gatewayBuild=$build") + $policyArgs
} elseif ($deploymentsEnabled -cne 'false') {
  throw 'DEPLOYMENTS_ENABLED must be lowercase true or false'
}
$gwOut = Invoke-Bicep infra\gateway.bicep $gatewayArgs
$gwOut.fqdn.value
```

**확인:**

- 출력 FQDN이 `$gatewayFqdn`과 같습니다. 다르면 `publicOrigin`과 Entra 리디렉션 URI를 실제 FQDN으로 맞춰 다시 적용합니다.
- `Invoke-RestMethod "https://$gatewayFqdn/healthz"`가 `status: ok`, `release: <$tag>`, `registry: ok`입니다. 역할 전파에 몇 분 걸릴 수 있으므로 `registry: unavailable`이면 잠시 후 다시 확인합니다.

`staticUpstreamSuffix`를 생략하면 `.internal.<defaultDomain>`이 쓰입니다. 전용 워크로드 프로필이면 `workloadProfileName=<name>`을 추가합니다.

### 4.9 정적 앱

필요한 앱만 [7장](#7-새-앱-배포)에 따라 등록하고 배포합니다. 게이트웨이만 배포할 때는 건너뜁니다.

### 4.10 레지스트리에 API와 앱 등록

`https://$gatewayFqdn/gw/admin`에서 앱 레코드를 등록하거나 기존 앱의 `staticUpstream`을 배포된 주소로 갱신합니다. 백엔드를 연결할 때만 API 카탈로그를 먼저 등록하고 앱의 `apis`에 해당 이름을 추가합니다. [레지스트리 등록 가이드 4~5장](registry-app-api-registration-guide.md#4-api-등록)

운영 실행 환경에서 Table에 도달할 수 있고 데이터 쓰기 권한이 있으면 JSON 파일로 한 번에 넣는 [seed 스크립트](../infra/README.md#레지스트리-초기-데이터)도 쓸 수 있습니다. Table에 도달할 수 없으면 관리 화면으로 등록합니다.

**확인:** 관리 화면에 앱과 연결한 API(있는 경우)가 표시됩니다.

### 4.11 검증

`fic`는 아래 스모크 외에도 [실제 로그인과 위임 갱신](#fic-전환과-복귀)을 확인합니다.

1. 스모크 테스트를 실행합니다.

   ```powershell
   $env:SMOKE_APP = 'starter' # 실제 앱 ID로 교체
   node gateway\smoke.mjs "https://$gatewayFqdn"
   Remove-Item Env:SMOKE_APP
   ```

   **확인:** 출력 없이 종료 코드 0으로 끝납니다(`/healthz`, 앱 경로의 미로그인 302·401, `/gw/admin` 및 Entra 로그인 302). 스모크는 인증 전 검사이므로 정적 앱 배포나 API 연결 성공까지 확인하지는 않습니다.

2. 앱을 등록·배포했다면 브라우저에서 `https://<gateway-fqdn>/app/<app>/`을 엽니다.

   **확인:** Entra 로그인 후 앱으로 돌아오고, 스타터의 프로필과 카운터가 동작합니다. 운영 앱 카드는 접근 권한이 있는 사용자에게만 보이고 개발 앱은 홈 목록에 나오지 않습니다. 백엔드 API를 추가한 경우에만 해당 기능도 확인합니다.

3. `Gateway.Admin`이 없는 계정으로 `/gw/admin`을 열면 403 `ADMIN_REQUIRED`인지 확인합니다.

### 4.12 revision 고정

고정 revision 방식으로 운영할 앱은 정상 확인한 revision을 기준으로 고정합니다. [리비전 고정과 롤백](../infra/README.md#리비전-고정과-롤백)의 `Set-AcaPinnedTraffic`을 사용합니다. 스타터의 `deploy.ps1`은 `pinnedTraffic`을 전달하지 않으므로 이 방식의 후속 배포에는 사용하지 않습니다.

**확인:** `az containerapp show -g $rg -n <앱> --query properties.configuration.ingress.traffic -o json`에 검증한 revision의 `weight: 100`만 있고 `latestRevision: true` 항목이 없습니다.

## 5. 정적 앱 업데이트

이 절은 **직접 배포 앱**용입니다. 관리 앱에는 수동 업데이트를 적용하지 마세요. `gwctl`로 STAGE를 갱신한 뒤 관리자가 승인·롤백합니다. 아래 앱 대상은 `$appsRg`이며 6장에서 Gateway에 응용할 때는 반드시 플랫폼 그룹 `$rg`를 사용합니다.

고정 revision을 운영하지 않는 앱은 [7장](#7-새-앱-배포)의 스크립트로 업데이트할 수 있습니다. 고정 revision을 쓰는 운영 앱은 아래처럼 트래픽을 유지한 채 새 revision을 검증합니다. `$targetApp`에 실제 Container App 이름을 넣습니다.

1. 앱 프로젝트 루트에서 새 이미지를 빌드하고 digest를 조회합니다. `app.config.json`의 `app` 값과 `$targetApp`이 같아야 합니다.

   ```powershell
   $targetApp = '<app>'
   $appTag = "$targetApp-$(Get-Date -Format yyyyMMddHHmmss)"
   az acr build --registry $registry --image "${targetApp}:$appTag" --file Dockerfile --target runtime --platform linux .
   if ($LASTEXITCODE -ne 0) { throw 'App image build failed' }
   $appDigest = az acr repository show -n $registry --image "${targetApp}:$appTag" --query digest -o tsv
   if ($LASTEXITCODE -ne 0 -or $appDigest -notmatch '^sha256:[a-f0-9]{64}$') { throw 'Image digest lookup failed' }
   ```

2. 게이트웨이 저장소 루트로 돌아와 현재 트래픽을 받는 revision을 확인합니다. 예시는 기존 단일 revision이 100%를 받는 경우입니다. 트래픽이 분할된 경우에는 적용 전 가중치 전체를 보관하고 그대로 전달합니다.

   ```powershell
   az containerapp revision list -g $appsRg -n $targetApp `
     --query "[].{name:name,active:properties.active,health:properties.healthState,traffic:properties.trafficWeight}" -o table
   $current = az containerapp revision list -g $appsRg -n $targetApp --query '[?properties.trafficWeight == `100`].name | [0]' -o tsv
   if (-not $current) { throw 'Expected one live revision with 100 percent traffic' }
   ```

3. 트래픽을 현재 revision에 둔 채 새 digest로 다시 적용합니다. 새 revision은 트래픽 0으로 만들어집니다.

   ```powershell
   $traffic = ConvertTo-Json -InputObject @(@{ revisionName = $current; weight = 100 }) -Compress
   Invoke-Bicep infra\app.bicep @(
     "appName=$targetApp", "environmentName=$environment", "location=$location",
     "environmentResourceGroup=$rg",
     "registryName=$registry", "registryResourceGroup=$($acr.resourceGroup)",
     "pullIdentityId=$pullIdentityId", "imageDigest=$appDigest",
     "pinnedTraffic=$traffic") $appsRg | Out-Null
   ```

   `$pullIdentityId`는 현재 앱이 쓰는 이미지 pull 관리 ID의 전체 리소스 ID입니다. 전용 워크로드 프로필을 사용하면 기존 `workloadProfileName`도 전달합니다.

4. 새 revision 상태를 확인합니다.

   **확인:** 2단계의 목록 명령에서 새 revision이 `Healthy`, 트래픽 0입니다.

5. 트래픽을 새 revision으로 전환합니다.

   ```powershell
   $appId = az containerapp show -g $appsRg -n $targetApp --query id -o tsv
   Set-AcaPinnedTraffic $appId @(@{ revisionName = '<new-revision>'; weight = 100 })
   ```

   **확인:** 게이트웨이를 통해 `/app/<app>/`을 열어 변경 내용이 보이는지 확인합니다. 앱 FQDN이 같으면 게이트웨이와 레지스트리는 바꿀 필요가 없습니다.

6. **롤백:** 문제가 있으면 이전 revision으로 되돌립니다.

   ```powershell
   Set-AcaPinnedTraffic $appId @(@{ revisionName = $current; weight = 100 })
   ```

`pinnedTraffic`을 비우면 `latestRevision: true`(새 revision이 준비되는 즉시 100%)로 바뀌므로, 고정한 뒤에는 재적용할 때마다 현재 가중치를 명시합니다.

## 6. 게이트웨이 업데이트

**기존 인증 설정을 먼저 확인합니다.** 새 기본값은 `fic`입니다. 기존 secret 방식을 유지하려면 `entraClientAuthMode=secret`과 기존 `clientSecretUri`를 모두 전달합니다. 롤백용 Secret이 남은 `fic`도 기존 URI를 전달합니다.

소스가 변경된 경우에만 4.6에서 이미지를 빌드합니다. 설정만 바꾸면 운영 이미지 digest를 재사용합니다. 5장 2~6단계를 게이트웨이 대상으로 진행하되, `gateway.bicep`에 4.8의 매개변수와 대상 `imageDigest`, **기존 `pinnedTraffic` 전체**를 함께 전달합니다. 4.8의 최초 설치 명령을 그대로 실행하지 마세요. 기존 `managementApiEnabled`, `managementCliClientId`, `registryMemberGraphEnabled`, `workloadProfileName`과 Worker·디렉터리 등 선택 설정을 누락하면 기본값으로 돌아갈 수 있습니다.

- 세션·MSAL 토큰 캐시·개발 세션은 게이트웨이 프로세스 메모리에만 있어 **트래픽이 새 revision으로 넘어가면 모든 사용자가 다시 로그인하고, 개발자는 다시 페어링**해야 합니다. 사용량이 적은 시간에 진행합니다.
- 레지스트리 데이터(Table Storage)는 그대로 유지됩니다.
- 전환 후 `node gateway\smoke.mjs "https://$gatewayFqdn" --configured <release-id>`처럼 세 번째 인자로 release를 주면 `/healthz`의 `release`가 새 태그인지도 확인합니다(두 번째 인자는 `--unconfigured`가 아니면 무시됨).
- 레지스트리·앱 변경만 필요하면 게이트웨이를 다시 배포하지 않습니다([레지스트리 등록 가이드](registry-app-api-registration-guide.md)).

### FIC 전환과 복귀

1. [환경 선택](../infra/environments/README.md) 후 비운영부터 진행합니다. 이미지 CD를 중지하고 기존 digest·설정·리비전·고정 트래픽·버전 없는 Vault URI와 역할을 보존합니다. 기존 앱 공통 Secret 목록도 확인합니다. 다른 Secret까지 사라질 변경이면 중단합니다.
2. 4.3의 기존 UAMI 출력과 Web 앱을 대조하고 신뢰를 등록합니다. 기존 이미지에 먼저 `secret`을 명시하거나 FIC 지원 이미지와 `entraClientAuthMode=fic`를 한 번의 `gateway.bicep` 배포로 적용합니다. **기존 `clientSecretUri`를 유지**하고 `what-if`에서 이전 리비전 100% 고정과 권한 보존을 확인합니다. 빈 URI는 앱 공통 Secret을 제거할 수 있습니다.
3. 후보의 `AZURE_CLIENT_ID`와 `ENTRA_CLIENT_AUTH_MODE=fic`, `ENTRA_CLIENT_SECRET` 미주입, replica 1개를 확인합니다. 0% 후보의 상태 확인은 예비 검사입니다. 별도 비운영 Gateway 또는 승인된 100% 전환을 사용합니다. 메모리 세션 때문에 트래픽을 분할하지 않고 등록된 같은 origin에서 로그인과 callback을 완료합니다.
4. 새 로그인 → 사용자 OID·역할 확인 → 허용된 위임 API 두 번 호출(캐시 확인) → 실제 refresh token 교환을 확인합니다. 비운영에서만 동일 세션의 `acquireTokenSilent({ account, scopes, forceRefresh: true })`를 검증용으로 실행하거나 캐시 만료 후 갱신합니다. 요청 종류·성공 여부와 동일 사용자·위임 scope만 확인합니다. `/healthz`, 로그인 302, assertion 콜백 호출만으로는 불충분합니다. 검증용 코드를 운영에 남기지 않습니다.
5. Table, 관리 ID API, 활성화된 Graph·배포·관리 API와 로컬 재페어링·위임 호출을 확인합니다. 비운영에서 복귀를 연습한 뒤 운영은 별도 승인 후 진행합니다. 실패 시 이전 리비전으로 100% 복귀하고 로그인과 위임 호출을 재확인합니다. 라우팅만 되돌려도 최신 템플릿은 바뀌지 않으므로 기존 digest·모드·URI 등 설정까지 복원·대조한 뒤 CD를 재개합니다.
6. 롤백 기간 종료 후 별도 승인을 받습니다. 이전 참조 리비전과 로컬·타 서비스 의존성을 정리한 뒤에만 URI 생략으로 ACA Secret을 제거하고 해당 Entra secret·Vault secret·불필요한 역할을 개별 회수합니다. `vaultName` 생략만으로 기존 역할은 회수되지 않습니다. 공유 Vault는 삭제하지 않습니다. 새 로그인과 갱신을 재확인합니다.

배포·전환·복귀마다 검증 후 로컬 `deployments.md`에 이력을 누적하고 현재 상태와 Pending Updates(`UPD-20261228-01`)를 갱신합니다.

## 7. 새 앱 배포

클라우드 배포가 활성화된 환경에서 **개발자**는 앱 폴더에서 [`gwctl apps deploy <app>`](gateway-management-cli.md#선택-기능-클라우드-배포)를 사용합니다. 이 경로에는 개발자의 Azure 구독 로그인이나 `infra/scripts` 실행이 필요하지 않습니다.

이 경로를 활성화하거나 ACA Job을 업데이트·복구하는 **플랫폼 운영자**는 [gateway-worker 개발·운영 가이드](gateway-worker-guide.md)를 따르세요. 아래 직접 배포나 7.1의 수동 검증은 Job을 설치하거나 테스트하는 절차가 아닙니다.

개발 PC에서 Blob에 직접 접근할 수 있으면 기본 SAS 방식을 사용합니다. 방화벽으로 직접 접근이 막히고 Gateway에서는 Blob에 접근할 수 있는 경우 `gwctl apps deploy <앱 ID> --upload-mode gateway`를 사용하세요. 이 모드는 SAS URL을 발급하지 않으며 실패 시 다른 방식으로 자동 재시도하지 않습니다.

클라우드 배포 대상은 `app.config.json`이 아닌 **서버가 정한 그룹의 내부 ACA**입니다. 수동 대상은 미리 준비하며, 자동 모드는 명시 목록 밖의 신규 앱만 Worker가 최초 생성합니다. 앱 ID와 이름이 같고 `Multiple`에서 특정 리비전에 100% 고정되어야 합니다. 앱 OID 멤버만 STAGE를 배포해 `/app/<앱 ID>-stage/`에서 확인합니다. `/app/<앱 ID>/` 게시 승인과 직전 운영본 롤백은 관리자만 요청합니다.

아래 1~4단계는 **Azure 권한이 있는 운영자의 직접 배포**입니다. 스타터의 `scripts/deploy.ps1`로 직접 빌드·배포할 환경에서만 사용하세요. [7.1](#71-blob-소스-클라우드-배포-검증)은 운영자가 Blob 경로를 단계별로 검증할 때만 사용하며, 두 절차를 이어서 실행하지 않습니다.

1. [스타터 README](../apps/starter-template/README.md)에 따라 앱을 설정·등록하고 페어링으로 확인합니다. 개발 앱을 쓴다면 배포와 검토 후 관리자가 운영으로 승격할 수 있습니다.
2. 사용할 관리 ID에 새 앱의 ACR 저장소를 pull할 권한이 있는지 확인합니다. 공유 앱 pull ID를 새로 준비하거나 권한을 추가하는 운영자는 `infra/identity.bicep`의 `appNames`에 권한을 줄 앱 이름을 지정합니다(ACR 저장소 이름 = 앱 ID = Container App 이름).

   ```powershell
   $appNames = ConvertTo-Json -InputObject @('<app>') -Compress
   Invoke-Bicep infra\identity.bicep @(
     "prefix=$prefix", "location=$location", "registryName=$registry", "registryResourceGroup=$($acr.resourceGroup)",
     "appNames=$appNames", "registryPermissionMode=$mode")
   ```

3. 앱 프로젝트의 `app.config.json`에 대상 `deploy.resourceGroup`, `deploy.environmentName`, `deploy.registryName`, `deploy.pullIdentityId`를 설정합니다. 설정 파일에 이전 환경 값이 있다면 덮어쓰기 전에 확인합니다. 앱 디렉터리에서 다음을 실행합니다.

   ```powershell
   npm run verify
   # verify가 성공한 경우에만 실행
   pwsh scripts/deploy.ps1
   ```

   스크립트가 앱 디렉터리에서 ACR 이미지를 빌드하고 internal Container App으로 배포한 뒤 `deploy.fqdn`에 주소를 씁니다. 설정과 제한은 [스타터 배포 절차](../apps/starter-template/.github/skills/azure-deploy/SKILL.md)를 참고하세요.
4. 배포 스크립트가 출력한 `gwctl apps set <app> --static-upstream https://<deploy.fqdn> --dry-run`을 확인하고, `--dry-run` 없이 실행해 승인합니다. CLI가 없으면 `/gw/dev`에서, 운영 앱이면 관리자가 `/gw/admin`에서 주소를 갱신합니다. 게이트웨이를 다시 배포할 필요는 없습니다.

### 7.1 Blob 소스 클라우드 배포 검증

이 절차는 **운영자가 PowerShell 7(`pwsh`)에서 직접 실행하는 검증**입니다. 앱 소스 `tar.gz`를 Blob에 업로드한 뒤 ACR Task 빌드 → ACA 신규 배포 → Gateway 연결을 확인합니다. 이미 업로드한 소스가 있으면 Blob 파일명을 직접 지정해 빌드부터 시작할 수 있습니다. 이 스크립트를 개발자용 배포 명령, 서버 API 또는 작업자에서 호출하지 마세요. 같은 이름의 `.sh`와 `verify-common.sh`는 **역사 참고 전용**입니다. `verify-aca-deploy.sh --apply`는 Azure 호출 없이 중단하고 PowerShell 경로를 안내합니다. 이전 일반 증분 배포로 우회하지 마세요.

- PowerShell 7.3 이상(인용 부호가 포함된 ETag 인수 전달), Azure CLI와 Bicep, [`apps set --if-match`를 지원하는 로그인된 gwctl](gateway-management-cli.md#사람이-변경을-적용할-때)이 필요합니다. 이 절차에는 Bash나 `jq`가 필요하지 않습니다. 소스를 직접 묶으려면 Git과 `tar`도 필요합니다. Azure 운영자 계정은 대상 Task 실행·조회, ACR 이미지 메타데이터 조회, ACA 배포 및 pull ID 연결 권한이 있어야 합니다. 스크립트는 Azure 로그인이나 기본 구독을 바꾸지 않습니다.
- 운영자 PC에서 Blob 엔드포인트에 도달할 수 있어야 하며, 업로드에는 로그인 계정의 `upload` 컨테이너 Blob 쓰기 권한(예: `Storage Blob Data Contributor`)이 필요합니다. 스크립트는 SAS 없이 Entra 로그인으로 새 Blob을 만들고 기존 Blob을 덮어쓰지 않습니다.
- 사전 등록한 전용 ACR Task는 `blob_url`과 `image_name`을 받고 `:<runId>` 태그를 push해야 합니다. Task 자체 관리 ID에 `$env:STORAGE_ACCOUNT`의 `upload` 컨테이너 범위 `Storage Blob Data Reader`와 Storage 접근 경로가 있어야 합니다. Gateway에 부여한 Blob 역할은 Task에 공유되지 않습니다. 재빌드에는 같은 ACR 저장소를 사용할 수 있습니다. Task가 `:latest`도 push하면 그 태그가 갱신되므로 운영 이미지 저장소는 검증에 사용하지 마세요.
- 전체 경로를 검증할 때는 아직 ACA 앱이 없는 검증 ID를 사용하고, 해당 ID를 **주소가 비어 있는 개발 앱**으로 Gateway에 미리 등록합니다. ACA는 대상 Gateway가 도달할 수 있는 환경에 배포합니다. 앱 pull 관리 ID에는 해당 ACR 저장소에 대한 pull 권한이 필요합니다. 같은 ID로 다른 배포나 레지스트리 변경을 동시에 진행하지 마세요.

#### 앱 Git 저장소와 커밋 준비

`$app_repo`에는 `Dockerfile`과 `app.config.json`이 있는 **실제 앱 디렉터리**를 지정합니다.

```powershell
$app = 'verify-spa-01'
$app_repo = Join-Path $HOME 'projects/verify-spa-01'
git -C "$app_repo" rev-parse --show-toplevel
```

ZIP을 풀었거나 `gwctl apps create`로 만든 독립 앱 폴더에 Git 저장소가 없다면 `git -C "$app_repo" init`으로 `.git`을 만듭니다. 이미 기존 저장소의 일부라면 다시 초기화하지 않습니다. 커밋 작성자 정보가 없는 경우에만 아래 예시를 실제 값으로 바꿔 설정하세요. 원격 저장소를 만들거나 `git push`할 필요는 없습니다.

```powershell
git -C "$app_repo" config --local user.name 'Your Name'
git -C "$app_repo" config --local user.email 'you@example.com'
```

`app.config.json`의 `app` 값을 위 `app`과 일치시키세요. `.gitignore`를 확인하고, 아래 예시처럼 필요한 경로를 지정해서 스테이징합니다. `Dockerfile`과 `app.config.json`뿐 아니라 앱 소스, 빌드 스크립트, 설정 및 잠금 파일도 포함하세요. 스타터에서 로컬에 설정한 `gatewayUrl`과 `deploy.*`는 커밋 시 빈 문자열로 둡니다.

```powershell
git -C "$app_repo" status --short --untracked-files=all
git -C "$app_repo" add -- Dockerfile app.config.json
# 나머지 빌드 입력과 .gitignore도 검토한 경로를 지정해 추가합니다.
git --no-pager -C "$app_repo" diff --cached
```

커밋은 저장소 전체의 스테이징 내용을 포함합니다. 앱 디렉터리 밖의 다른 작업, 자격 증명, 로컬 산출물이 들어 있지 않은지 확인한 뒤 커밋합니다. 필요한 파일이 이미 `HEAD`에 있으면 다시 커밋하지 않아도 됩니다.

```powershell
git -C "$app_repo" commit -m "Prepare app source for Blob build"
```

업로드 전에 작업 트리가 아닌 **커밋된** 파일을 점검합니다. 첫 명령으로 앱 디렉터리의 추적 파일을 확인하고, `Dockerfile`과 앱 ID 검사까지 성공한 뒤 진행하세요.

```powershell
git -C "$app_repo" ls-tree -r --name-only HEAD -- .
git -C "$app_repo" cat-file -e 'HEAD:./Dockerfile'
if ($LASTEXITCODE -ne 0) { throw 'HEAD에 Dockerfile이 없습니다.' }
$config = git -C "$app_repo" show 'HEAD:./app.config.json' | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $config.app -cne $app) { throw '커밋의 앱 ID를 확인하세요.' }
```

[업로드 스크립트](../infra/scripts/verify-blob-upload.ps1)는 Git `HEAD`의 앱 디렉터리만 아카이브 루트로 묶습니다. `.git`, 미커밋 변경 및 추적되지 않은 파일은 포함하지 않습니다. `.env*`, `node_modules/`, `dist/`, `.vite/`, `registration/`, `_test.md`도 제외하지만, `.gitignore`에 추가한 것만으로 이미 추적 중인 다른 비밀 파일이 제외되지는 않습니다. 컨테이너는 포트 `8080`에서 `/healthz`와 `/app/<앱 ID>/`를 제공해야 합니다.

#### 업로드·빌드·배포 실행

`pwsh`를 열고 앱 매니저 저장소 루트에서 실행합니다. 먼저 `az bicep build --file infra/app.bicep --stdout > $null`과 `gwctl apps set --help`로 도구를 확인하세요. 오래된 Bicep이 사용자 정의 타입을 컴파일하지 못하면 `az bicep upgrade` 후 다시 확인합니다. `gwctl`이 없으면 [설치·설정 절차](gateway-management-cli.md#개발자-설치와-설정)를 따릅니다.

아래 값은 실제 환경에 맞게 바꾸세요. Git 준비를 건너뛰고 기존 Blob을 사용한다면 `app`도 지정합니다. 진행 로그(UTC)와 ACA `what-if` 결과는 표준 오류로 출력되며, JSON은 해당 단계가 성공한 경우에만 다음 단계에 사용합니다.

```powershell
$ErrorActionPreference = 'Stop'
$env:AZURE_SUBSCRIPTION_ID = '<subscription-guid>'
$env:ACR_NAME = '<acr-name>'
$env:ACR_TASK_NAME = 'build-private-blob'
$env:STORAGE_ACCOUNT = '<storage-account>'
$env:ACA_RESOURCE_GROUP = '<aca-resource-group>'
$env:ACA_ENVIRONMENT = '<aca-environment>'
$env:APP_PULL_IDENTITY_ID = '/subscriptions/<guid>/resourceGroups/<rg>/providers/Microsoft.ManagedIdentity/userAssignedIdentities/<name>'
$env:GATEWAY_ORIGIN = 'https://<gateway-host>'
$results = New-Item -ItemType Directory -Path (Join-Path $HOME "verify-$([guid]::NewGuid())")
$buildFile = Join-Path $results.FullName 'build.json'
$acaFile = Join-Path $results.FullName 'aca.json'
"검증 결과 경로: $results"
```

1. **업로드와 ACR 빌드.** 업로드가 성공하면 반환된 Blob 파일명으로 빌드를 요청합니다. 이미 올린 아카이브를 쓸 때는 아카이브 안의 앱 ID와 `app`이 일치하는지 확인하고 `blob`에 기존 파일명만 지정한 뒤 빌드 명령만 실행하세요.

   ```powershell
   $blob = ./infra/scripts/verify-blob-upload.ps1 -Apply -SourceDir $app_repo -App $app
   ./infra/scripts/verify-acr-blob-build.ps1 -Apply -App $app -Blob $blob | Set-Content -LiteralPath $buildFile -Encoding utf8
   ```

2. **ACA 신규 배포.** 먼저 `what-if`에서 변경이 대상 테스트 앱 한 개의 `Create`뿐인지 확인합니다. 이미 배포된 앱은 이 스크립트로 덮어쓰지 않고 [정적 앱 업데이트 절차](#5-정적-앱-업데이트)를 따릅니다.

   ```powershell
   ./infra/scripts/verify-aca-deploy.ps1 -BuildFile $buildFile
   ```

   **what-if는 잠금이 아닙니다.** `Create`를 본 직후 다른 운영자가 같은 이름의 앱을 만들 수 있습니다. 적용하려면 대상 구독·리전의 ACA API `2025-01-01`이 기존 대상의 `If-None-Match: *` PUT을 실제 `412 Precondition Failed`로 거절하고, 대상 앱 구성·리비전·트래픽이 그대로임을 폐기 가능한 비운영 앱에서 별도 확인한 기록이 필요합니다. 환경이나 API 버전이 바뀌면 다시 검증합니다. 이 근거가 없으면 미리 보기에서 중단하세요. `-Apply` 단독으로는 쓰지 않습니다.

   근거가 있는 운영자만 아래 옵션을 명시합니다. 스크립트는 Azure 공용 클라우드에서 what-if의 생성 본문과 대상을 확인한 뒤, 그 앱 ID에만 조건부 PUT을 한 번 보냅니다. 일반 증분 배포로 대체하지 않습니다.

   ```powershell
   ./infra/scripts/verify-aca-deploy.ps1 -Apply -ConditionalCreateVerified -BuildFile $buildFile | Set-Content -LiteralPath $acaFile -Encoding utf8
   ```

   **412·응답 유실·시간 초과·예상 밖의 응답이면 재실행 금지입니다.** PUT 직전에 결과 폴더에 `build.json.aca-create-attempt`를 배타적으로 생성해 같은 빌드 파일의 중복 적용을 막습니다. 이 기록은 분산 잠금이 아니므로 삭제하거나 파일을 복사해 우회하지 마세요. `201 Created`와 동일한 리소스 ID를 확인한 후에도 후보 리비전의 준비 상태·내부 ingress·트래픽·digest가 검증되어야 `aca.json`이 출력됩니다. 실패하면 Gateway 연결로 진행하지 말고 Activity Log와 실제 앱 ID·리비전·이미지·트래픽을 대조하세요. 같은 이름에 재시도하거나 앱을 삭제해서 해결하지 않습니다.

3. **Gateway 연결.** 개발 앱의 `staticUpstream`이 비어 있을 때만 설정합니다. 동일한 주소가 이미 연결돼 있으면 변경하지 않습니다.

   ```powershell
   $infraProfile = 'team-dev' # gwctl과 동일한 환경 프로필
   ./infra/scripts/verify-gateway-link.ps1 -Profile $infraProfile -AcaFile $acaFile
   ```

   이미 같은 주소가 연결되어 URL이 출력되면 적용을 생략합니다. 그 외에는 미리 보기에서 대상 Gateway와 `before.staticUpstream: null`을 확인한 뒤 대화형 터미널에서 실행하고 승인합니다.

   ```powershell
   ./infra/scripts/verify-gateway-link.ps1 -Profile $infraProfile -Apply -AcaFile $acaFile
   ```

ACA에 워크로드 프로필이 필요하면 `ACA_WORKLOAD_PROFILE`을 지정합니다. 상태 조회는 기본 10초 간격이며, ACR 실행 접수와 ACA 조건부 생성 접수 이후 각각 최대 30분과 8분간 상태를 확인합니다(`VERIFY_POLL_INTERVAL_SECONDS`, `VERIFY_TIMEOUT_SECONDS`로 조정). 폴링이 종료되어도 Azure 작업을 자동 취소하거나 이미 만든 리소스를 삭제하지 않습니다. 출력된 run ID와 Azure 리소스 상태를 확인하세요.

ACR 실행 ID를 받지 못했어도 빌드가 이미 접수됐을 수 있습니다. 다시 실행하기 전에 `az acr task list-runs --subscription $env:AZURE_SUBSCRIPTION_ID --registry $env:ACR_NAME --name $env:ACR_TASK_NAME --top 5 --output table`로 해당 시각의 실행을 확인하세요.

Gateway 적용에는 `allowApply: true`가 필요합니다. 승인 프롬프트를 위해 표준 오류는 리디렉션하지 마세요. 미리 보기의 ETag와 적용할 앱 버전이 다르면 중단합니다. 출력된 `/app/<앱 ID>/`를 로그인한 브라우저에서 열어 화면과 JS·CSS 요청까지 확인합니다.

실제 배포·연결 및 브라우저 확인 결과는 Git에 포함하지 않는 [환경별 `deployments.md`](../infra/environments/README.md)에 기록합니다. 검증을 마치면 [Gateway의 검증 앱 등록](registry-app-api-registration-guide.md#9-활성화비활성화삭제와-접근-제어)을 먼저 정리하고, 다른 배포에서 사용하지 않는 검증용 ACA 앱·실행별 이미지·Blob만 정리합니다.

### 7.2 개발자 네트워크의 업로드 전용 SAS 검증

7.1의 `--auth-mode login` 검증과 달리, 이 절차는 **개발자 PC의 Node 프로세스가 Azure 로그인 없이** `upload` 컨테이너에 접근하는지 확인합니다. 운영자가 승인한 Azure 공용 클라우드의 테스트 Storage만 사용하세요. 소스 대신 고정된 짧은 문자열을 전송하며 빌드·배포를 시작하지 않습니다.

운영자는 Azure CLI로 **새 일회용 이름**의 user delegation SAS를 만듭니다(PowerShell). `$storage`와 `$subscription`은 테스트 계정 이름과 해당 구독 ID입니다. 토큰을 화면·로그·셸 기록에 남기지 말고, 승인된 일회용 비밀 전달 수단으로 개발자에게 전달합니다.

```powershell
$probe = 'probe-' + [guid]::NewGuid().ToString('N')
$expiry = [DateTime]::UtcNow.AddMinutes(10).ToString('yyyy-MM-ddTHH:mm:ssZ')
$probeUrl = az storage blob generate-sas --account-name $storage --subscription $subscription `
  --container-name upload --name $probe --permissions c --expiry $expiry `
  --auth-mode login --as-user --https-only --full-uri --only-show-errors -o tsv
if ($LASTEXITCODE -ne 0 -or -not $probeUrl) { throw '검증 SAS 발급 실패' }
```

개발자는 실제 배포에 사용할 네트워크에서 실행합니다(PowerShell 7+, Node 22.18+). URL을 명령 인수에 넣지 않습니다.

```powershell
Read-Host '일회용 SAS URL' -MaskInput | node infra/scripts/verify-upload-sas.mjs --apply
```

성공하려면 순서대로 **새 Blob 생성 허용**, **같은 Blob 재작성 권한 거부**, **같은 서명으로 이웃 테스트 Blob 생성 거부**여야 합니다. 타임아웃·일반 403은 성공이 아닙니다. 첫 요청부터 실패하면 만료·IP 규칙·Private Endpoint/DNS를 확인하고 새 이름과 SAS로 재시도합니다. 검증 후 운영자가 `$probe`를 삭제하고, 마지막 거부 검사가 실패했다면 `"$probe-control"`도 확인해 정리합니다. SAS는 기록하지 않습니다.

이 검사는 Gateway가 SAS를 발급하는 제품 경로나 **ACR Task의 빌드 격리**를 검증하지 않습니다. 기능 활성화 전 운영자는 실제 등록한 Task에서 다운로드 단계와 제출 코드 실행 단계의 ID·네트워크·볼륨 경계를 확인해야 합니다. 빌드가 확정된 Blob만 사용하고, 제출 코드에서 다운로드 ID·토큰 캐시·다른 앱의 입력에 접근할 수 없다는 근거가 없으면 다중 사용자 빌드를 열지 않습니다.

## 8. GitHub Actions로 릴리스

이미지 CD는 인증 방식을 변경하지 않습니다. 게시 전에 명시적 모드와 `fic`의 UAMI GUID·secret 미주입 또는 `secret`의 `secretRef`를 확인합니다. 미설정·불일치 시 [6장](#fic-전환과-복귀)의 Bicep 절차로 먼저 이관합니다. GitHub OIDC 로그인은 런타임 FIC 검증이 아닙니다.

[CI](../.github/workflows/ci.yml)는 앱 매니저와 독립 스타터의 테스트·린트·컨테이너 스모크 및 Bicep 컴파일을 수행합니다. [CD](../.github/workflows/deploy.yml)는 기본 브랜치에서 수동 실행할 때만 기존 앱 매니저를 업데이트합니다. 최초 설치, 인프라 설정 변경, 클라이언트 앱 배포에는 4~7장의 절차를 사용합니다.

1. GitHub에 `production` Environment를 만들고 배포 허용 브랜치를 기본 브랜치로 제한합니다. [`infra/github-oidc.bicep`](../infra/github-oidc.bicep)의 `githubSubject`는 [GitHub가 발급하는 `sub` 값](https://docs.github.com/actions/reference/security/oidc#example-subject-claims)과 정확히 일치해야 합니다. 새 저장소의 기본 형식은 `repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:production`이며, 기존 저장소는 ID 없는 형식을 사용할 수 있습니다. `gh api repos/<owner>/<repo> --jq '{ownerId: .owner.id, repoId: .id}'`로 ID를 확인하고 `what-if` 후 적용합니다. 게이트웨이의 런타임 관리 ID나 사용자 로그인용 Entra 앱 등록을 재사용하지 않습니다.
2. 배포 관리 ID에 앱 매니저 리소스의 `Container Apps Contributor`, 대상 ACA 환경과 ACR의 `Reader`, 일반 RBAC 모드 ACR의 `AcrPush`를 각 리소스 범위로 부여합니다. ABAC 모드 ACR이라면 레지스트리 권한 모델에 맞는 이미지 쓰기 권한을 사용합니다. GitHub CLI의 `gh secret set <이름> --env production --repo <owner>/<repo>`로 `AZURE_CLIENT_ID`(배포 관리 ID의 client ID), `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `RESOURCE_GROUP_NAME`, `ACA_ENVIRONMENT_NAME`, `GATEWAY_APP_NAME`, `CONTAINER_REGISTRY_NAME`을 등록합니다. Azure 클라이언트 시크릿은 필요하지 않습니다.
3. `gh workflow run deploy.yml -f deploy=false`로 OIDC 로그인과 대상 읽기 권한을 확인합니다. 운영 전환이 필요할 때만 `gh workflow run deploy.yml -f deploy=true`를 실행하세요. 기존 리비전에 트래픽이 고정되어 있어야 합니다. [`infra/release.mjs`](../infra/release.mjs)는 digest로 새 리비전을 만들어 상태를 확인한 뒤 트래픽을 전환하고, 스모크가 실패하면 이전 트래픽 비율을 복구합니다. 전환 후 로그인과 앱 접근을 브라우저에서 확인하고 로컬 [환경별 `deployments.md`](../infra/environments/README.md)를 갱신합니다.

## 9. 문제 해결

| 증상 | 원인과 조치 |
|---|---|
| `az acr build`가 바로 끝났는데 이미지가 없음 | `--no-logs`는 빌드를 큐에 넣고 반환합니다. `az acr task list-runs`로 상태를 확인하고 실패하면 `az acr task logs --run-id`로 로그 확인 |
| revision이 `Provisioning`에서 멈추거나 이미지 pull 실패 | 관리 ID의 ACR pull 역할 전파 대기(몇 분), `identity.bicep`의 `appNames`에 앱이 있는지, 저장소 이름이 앱 이름과 같은지 확인 |
| 게이트웨이 revision이 시작 실패, 로그에 Key Vault 참조 오류 | Key Vault private endpoint·DNS(4.4), 게이트웨이 ID의 `Key Vault Secrets User`, `clientSecretUri` 확인 |
| `/healthz`의 `registry`가 `unavailable`, 앱 503 `REGISTRY_UNAVAILABLE` | Table private endpoint와 `privatelink.table.core.windows.net` 영역의 VNet 연결, 게이트웨이 ID의 `Storage Table Data Contributor`(전파 대기), `REGISTRY_TABLE_ENDPOINT` 확인 |
| 로그인 후 400 `{"code":"LOGIN_FAILED"}` | 게이트웨이 로그에서 원인을 봅니다. 리디렉션 URI가 `https://<gateway-fqdn>/auth/callback`인지, `GATEWAY_PUBLIC_ORIGIN`(=`publicOrigin`)과 같은 주소로 게이트웨이를 열었는지, 10분 안에 로그인을 마쳤는지 확인 |
| 홈 로그아웃이나 페어링 **연결 승인**이 403 `ORIGIN_NOT_ALLOWED` | 공개 주소(`GATEWAY_PUBLIC_ORIGIN`)로 다시 시도합니다. `Origin`이 없거나 `null`이면 게이트웨이는 `Sec-Fetch-Site: same-origin`을 요구하므로 프록시가 해당 헤더를 제거하는지 확인 |
| API 403 `CONSENT_REQUIRED` | 게이트웨이 앱 등록의 API 위임 권한·관리자 동의(4.1 2단계)와 레지스트리 `scopes` 확인 |
| 내부 리비전이 준비됐고 `staticUpstream`도 맞지만 `/app/<앱 ID>/`가 404 | 스타터가 빌드한 경로가 다를 수 있습니다. [커밋된 앱 설정](#앱-git-저장소와-커밋-준비)의 `app`을 대상 ID와 맞춰 업로드·빌드하세요. 이미 배포된 앱은 [정적 앱 업데이트 절차](#5-정적-앱-업데이트)로 새 digest를 적용합니다. |
| 앱 503 `APP_NOT_DEPLOYED` | 레지스트리 앱의 `staticUpstream`이 비어 있음. internal FQDN 입력 |
| 앱 502 `UPSTREAM_UNAVAILABLE` | internal 앱 revision 상태와 `staticUpstream` 주소 확인 |
| what-if에 `-` 항목이 많이 보임 | Container App 서버 기본값(`maxInactiveRevisions`, `cooldownPeriod` 등)은 무시. 그 밖의 삭제는 적용 전에 원인 확인 |
| 배포 후 모든 사용자가 로그아웃됨 | 게이트웨이 revision 교체의 정상 동작(메모리 세션). 다시 로그인 |
