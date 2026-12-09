# 게이트웨이와 앱 Azure 배포 가이드

게이트웨이(BFF)와 정적 앱(`dashboard`, `todos`)을 Azure Container Apps(ACA)에 처음 배포하고, 이후 앱과 게이트웨이를 업데이트·롤백하는 절차를 단계별로 설명합니다. 실제 검증 환경에서 사용한 순서를 따르며, 관리 그룹 정책이 Key Vault·Storage의 공용 네트워크 접근을 막는 구독에서의 경로도 함께 다룹니다.

- 매개변수와 대안 경로의 상세: [infra/README.md](../infra/README.md). 이 문서는 그 내용을 따라 하기 쉬운 순서로 묶은 것입니다.
- 다음 단계: [레지스트리 API·앱 등록 가이드](registry-app-api-registration-guide.md), [로컬 개발과 개발 페어링 가이드](local-dev-pairing-guide.md)

## 1. 배포 구성

```text
브라우저 ─HTTPS·쿠키─▶ gateway (external, replica 1, 포트 3000)
                         ├─ 토큰 없음 ─▶ dashboard, todos (internal, nginx 8080)
                         ├─ Bearer ────▶ pgapi, Todo API (레지스트리 API upstream)
                         ├─ Table Storage apps/apis (게이트웨이 관리 ID)
                         └─ Key Vault gateway-entra-client-secret (게이트웨이 관리 ID)
```

| 순서 | 작업 | 템플릿·도구 |
|---|---|---|
| 1 | Entra 게이트웨이 앱 등록, `Gateway.Admin` 역할, API 위임 권한·동의 | `az ad` |
| 2 | Key Vault | `infra/keyvault.bicep` |
| 3 | 게이트웨이 관리 ID(ACR pull, Key Vault Secrets User) | `infra/gateway-identity.bicep` |
| 4 | (공용 네트워크 차단 구독) Key Vault private DNS 영역·private endpoint | `infra/private-dns-zone.bicep`, `infra/keyvault.bicep` |
| 5 | client secret을 Key Vault에 등록 | `az ad app credential reset` → `infra/keyvault-secret.bicep` |
| 6 | 이미지 빌드(ACR) | `az acr build` |
| 7 | 레지스트리 Storage(테이블 `apps`, `apis`, 필요 시 private endpoint) | `infra/registry.bicep` |
| 8 | 게이트웨이 Container App | `infra/gateway.bicep` |
| 9 | 정적 앱 풀 ID와 Container App | `infra/identity.bicep`, `infra/app.bicep` |
| 10 | 레지스트리에 API·앱 등록 | `/gw/admin` (또는 seed 스크립트) |
| 11 | 검증과 revision 고정 | `gateway/smoke.mjs`, `az containerapp revision` |

모든 Bicep 단계는 **`az deployment group what-if`로 변경 내용을 먼저 확인한 뒤** `create`로 적용합니다.

## 2. 사전 준비

| 항목 | 내용 |
|---|---|
| 도구 | Azure CLI(`az login` 완료, `az extension add --name containerapp`), Node.js 22.18 이상, Git. PowerShell에서 실행 |
| 기존 리소스 | ACA 환경, ACR(같은 구독). VNet 통합 환경이면 VNet과 private endpoint용 서브넷 |
| Azure 권한 | 리소스 그룹 `Contributor` + 역할 할당 권한(`User Access Administrator` 또는 `Owner`). Bicep이 관리 ID에 역할을 부여합니다 |
| Entra 권한 | 앱 등록 생성, 앱 역할 할당, 관리자 동의를 할 수 있는 계정(예: Cloud Application Administrator). 없으면 해당 관리자에게 4.1을 요청 |
| API 정보 | pgapi, Todo API의 Entra 앱 ID(`api://<app-id>`)와 호스트 주소 |
| 루트 `.env` | `RESOURCE_GROUP_NAME`, `ACA_ENVIRONMENT_NAME`, `GATEWAY_APP_NAME`, `DASHBOARD_APP_NAME`, `TODOS_APP_NAME`, `CONTAINER_REGISTRY_NAME`, `PREFIX`(21자 이하), `ENTRA_TENANT_ID`. 앱 이미지 풀 ID를 별도로 지정하려면 `APP_PULL_IDENTITY_ID`를 추가합니다. Git에 넣지 않습니다 |

> **예시(검증 환경, 값은 환경마다 다름):** 테넌트 `fe141c8d-d813-4b00-a1e4-4e452e872f90`, 리소스 그룹 `test-app-rg`, 리전 `koreacentral`, ACA 환경 `ikcaldova-todo-vnet-env`(VNet `ikcaldova-todo-vnet`, 서브넷 `container-apps`, `private-endpoints`), `defaultDomain` `purplewater-cc22875c.koreacentral.azurecontainerapps.io`, ACR `ikcaldovatodoacr`, 앱 이름 `dashboard`, `todos`. 이 구독은 관리 그룹 정책(`MCAPSGovDeployPolicies`)이 Key Vault와 Storage의 `publicNetworkAccess`를 `Disabled`로 강제해 4.4와 7단계의 private endpoint 경로를 사용했습니다.

## 3. 변수와 도우미 함수

프로젝트 루트에서 PowerShell을 열고 [infra/README.md 1장](../infra/README.md#1-대상-확인)의 코드를 실행해 `$rg`, `$environment`, `$gatewayApp`, `$dashboardApp`, `$todosApp`, `$registry`, `$prefix`, `$aca`, `$acr`, `$defaultDomain`을 만듭니다. 이어서 다음을 실행합니다.

```powershell
$location = $aca.location
$tenantId = $config.ENTRA_TENANT_ID
$gatewayFqdn = "$gatewayApp.$defaultDomain"
$mode = 'rbac'   # ACR 권한 모델: RBAC이면 rbac, RBAC + ABAC이면 abac

function Invoke-Bicep([string]$Template, [string[]]$Params) {
  az deployment group what-if --resource-group $rg --template-file $Template --parameters @Params
  if ($LASTEXITCODE -ne 0) { throw "what-if failed: $Template" }
  if ((Read-Host "Apply $Template? (y/N)") -ne 'y') { throw 'Cancelled' }
  $out = az deployment group create --resource-group $rg --template-file $Template --parameters @Params `
    --query properties.outputs -o json
  if ($LASTEXITCODE -ne 0) { throw "deployment failed: $Template" }
  $out | ConvertFrom-Json
}
```

**확인:** `$defaultDomain`과 `$gatewayFqdn`이 출력되고(`$gatewayFqdn`) `az account show`의 구독·테넌트가 대상과 같습니다.

what-if 결과를 읽을 때: Container App 재적용 시 `maxInactiveRevisions`, `scale.cooldownPeriod` 같은 **서버 기본값 항목이 `-`(삭제)로 표시**되는 것은 무시해도 됩니다. 그 밖의 삭제·교체(`-`, `~` 중 ingress, 이미지, 역할 할당 등)는 의도한 변경인지 확인합니다.

## 4. 최초 플랫폼 구성

### 4.1 Entra 게이트웨이 앱 등록

리디렉션 URI 2개(운영, 로컬 게이트웨이), 앱 역할 `Gateway.Admin`을 가진 Web 앱을 만듭니다. 포털 절차는 [infra/README.md 4장](../infra/README.md#4-entra-작업운영자-수동)에 있습니다.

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

   **확인:** `az ad app show --id $entraClientId --query "{redirect:web.redirectUris,roles:appRoles[].value}" -o json`에 네 리디렉션 URI와 `Gateway.Admin`이 있습니다. 루트 주소(`/`)는 로그아웃 후 돌아올 `post_logout_redirect_uri`이며, 등록되어 있지 않으면 Entra가 게이트웨이로 돌려보내지 않고 자체 로그아웃 화면에 머뭅니다. 이미 앱 등록이 있으면 새로 만들지 말고 리디렉션 URI·역할을 **추가**합니다(`--app-roles`는 목록 전체를 교체하므로 기존 역할과 병합).

   **개발자 역할(선택):** 개발자 페이지(`/gw/dev`)를 쓰려면 앱 역할 `Gateway.Developer`(`allowedMemberTypes`는 `["User"]`. 그룹에 할당하는 경우도 이 값으로 허용되며, 그룹 할당은 Entra ID 요금제에 따라 쓸 수 없을 수 있음)를 추가합니다. 위 `appRoles.json`에 같은 형식의 항목(`displayName`·`value` = `Gateway.Developer`, 새 GUID)을 **기존 역할과 병합**해 `az ad app update --id $entraClientId --app-roles '@appRoles.json'`을 실행합니다. 새로 만드는 경우에는 `$role`을 두 항목의 배열로 만듭니다. 할당은 아래 3번과 같은 `appRoleAssignedTo` 호출에서 `Gateway.Developer`의 역할 ID와 사용자·그룹 ID를 씁니다. 역할은 로그인 시 ID 토큰에서 읽으므로 **할당 후 다시 로그인**해야 합니다.

2. API 위임 권한을 추가하고 관리자 동의를 부여합니다. pgapi와 Todo API 각각에 대해 실행합니다.

   ```powershell
   $apiAppId = '<pgapi-app-id>'   # 두 번째 실행은 '<todo-api-app-id>'
   az ad sp show --id $apiAppId --query "oauth2PermissionScopes[].{id:id,value:value}" -o table
   az ad app permission add --id $entraClientId --api $apiAppId --api-permissions '<scope-id>=Scope'
   ```

   사용자 동의가 제한된 테넌트라면 로그인 scope(`openid`, `profile`, `offline_access`)도 Microsoft Graph 위임 권한으로 추가합니다.

   ```powershell
   $graph = '00000003-0000-0000-c000-000000000000'
   foreach ($scope in 'openid', 'profile', 'offline_access') {
     $id = az ad sp show --id $graph --query "oauth2PermissionScopes[?value=='$scope'].id | [0]" -o tsv
     az ad app permission add --id $entraClientId --api $graph --api-permissions "$id=Scope"
   }
   az ad app permission admin-consent --id $entraClientId
   ```

   **확인:** `az ad app permission list-grants --id $entraClientId --query "[].scope" -o tsv`에 API scope가 보입니다.

3. 관리자에게 `Gateway.Admin`을 할당합니다.

   ```powershell
   $userId = az ad signed-in-user show --query id -o tsv   # 다른 사용자: az ad user show --id <UPN> --query id -o tsv
   $roleId = az ad app show --id $entraClientId --query "appRoles[?value=='Gateway.Admin'].id | [0]" -o tsv
   @{ principalId = $userId; resourceId = $entraSp.id; appRoleId = $roleId } | ConvertTo-Json -Compress |
     Set-Content -LiteralPath role-assignment.json -Encoding ascii
   az rest --method post --url "https://graph.microsoft.com/v1.0/servicePrincipals/$($entraSp.id)/appRoleAssignedTo" `
     --headers Content-Type=application/json --body '@role-assignment.json' -o none
   Remove-Item -LiteralPath role-assignment.json
   ```

   **확인:** `az rest --method get --url "https://graph.microsoft.com/v1.0/servicePrincipals/$($entraSp.id)/appRoleAssignedTo" --query "value[].principalDisplayName" -o tsv`에 관리자 이름이 있습니다.

### 4.2 Key Vault

```powershell
$kv = Invoke-Bicep infra\keyvault.bicep @("prefix=$prefix", "location=$location")
$vaultName = $kv.vaultName.value
```

**확인:** `$vaultName`이 `<prefix>-kv`입니다. purge protection이 켜지므로 같은 이름은 삭제 후에도 보존 기간 동안 재사용할 수 없습니다.

### 4.3 게이트웨이 관리 ID

```powershell
$gwId = Invoke-Bicep infra\gateway-identity.bicep @(
  "prefix=$prefix", "location=$location", "registryName=$registry", "registryResourceGroup=$($acr.resourceGroup)",
  "gatewayAppName=$gatewayApp", "registryPermissionMode=$mode", "vaultName=$vaultName")
$gatewayIdentityId = $gwId.gatewayIdentityId.value
$gatewayIdentityClientId = $gwId.gatewayIdentityClientId.value
$gatewayPrincipalId = $gwId.gatewayPrincipalId.value
```

**확인:** 세 값이 비어 있지 않습니다(`<prefix>-gateway-mi`).

### 4.4 공용 네트워크가 차단된 구독: Key Vault private endpoint

정책이 Key Vault `publicNetworkAccess`를 `Disabled`로 강제하면 ACA가 Key Vault 참조를 해석할 수 있도록 private endpoint가 필요합니다. 공용 접근이 허용된 구독이면 이 단계를 건너뜁니다.

```powershell
$vnetName = '<vnet-name>'
$vnetId = az network vnet show -g $rg -n $vnetName --query id -o tsv
$peSubnetId = az network vnet subnet show -g $rg --vnet-name $vnetName -n private-endpoints --query id -o tsv

# privatelink.vaultcore.azure.net 영역이 없을 때만
$zone = Invoke-Bicep infra\private-dns-zone.bicep @('zoneName=privatelink.vaultcore.azure.net', "vnetId=$vnetId")
$kvZoneId = $zone.zoneId.value
# 이미 있으면: $kvZoneId = az network private-dns zone show -g <zone-rg> -n privatelink.vaultcore.azure.net --query id -o tsv

$kv = Invoke-Bicep infra\keyvault.bicep @("prefix=$prefix", "location=$location",
  "privateEndpointSubnetId=$peSubnetId", "privateDnsZoneId=$kvZoneId")
```

**확인:** `az network private-endpoint list -g $rg --query "[].name" -o tsv`에 Key Vault private endpoint가 있습니다. 데이터 평면(`az keyvault secret set`)은 막혀 있으므로 다음 단계처럼 ARM으로 시크릿을 등록합니다.

### 4.5 client secret 등록

secret을 발급해 화면이나 파일에 남기지 않고 바로 `keyvault-secret.bicep`(`@secure()` 매개변수)으로 넘깁니다. 이 방법은 공용·비공용 Vault 모두에서 동작합니다(데이터 평면 경로는 [infra/README.md 3장](../infra/README.md#3-key-vault와-게이트웨이-시크릿)).

```powershell
$secret = az ad app credential reset --id $entraClientId --display-name gateway --years 1 --query password -o tsv
$sec = Invoke-Bicep infra\keyvault-secret.bicep @("vaultName=$vaultName", "secretValue=$secret")
Remove-Variable secret
$clientSecretUri = $sec.secretUri.value
```

**확인:** `$clientSecretUri`가 `https://<prefix>-kv.vault.azure.net/secrets/gateway-entra-client-secret`입니다. `credential reset`은 `--append` 없이 실행하면 기존 secret을 **모두 교체**합니다. 만료일(`--years 1`)을 운영 일정에 기록합니다.

### 4.6 이미지 빌드

커밋된 내용만 이미지에 들어가도록 `git archive`로 빌드 컨텍스트를 만들고 ACR에서 빌드합니다(`.env` 같은 Git 제외 파일이 들어가지 않음). 저장소 이름은 Container App 이름과 같아야 합니다(`app.bicep`, `gateway.bicep`이 `<loginServer>/<앱 이름>@<digest>`를 사용).

```powershell
$commit = git rev-parse --short=12 HEAD
$tag = "$commit-$(Get-Date -Format yyyyMMddHHmm)"
$ctx = Join-Path (Split-Path (Get-Location)) "acr-ctx-$commit"
git archive --format=tar -o "$ctx.tar" $commit
New-Item -ItemType Directory -Path $ctx -Force | Out-Null
tar -xf "$ctx.tar" -C $ctx
Remove-Item -LiteralPath "$ctx.tar"

function Build-AcrImage([string]$Repository, [string]$Context, [string]$Dockerfile, [string[]]$BuildArgs = @()) {
  Push-Location $Context
  try { az acr build --registry $registry --image "${Repository}:$tag" --file $Dockerfile @BuildArgs --no-logs . -o none }
  finally { Pop-Location }
  do {
    Start-Sleep -Seconds 15
    $status = az acr task list-runs --registry $registry --image "${Repository}:$tag" --top 1 --query "[0].status" -o tsv
  } while ($status -in '', 'Queued', 'Started', 'Running')
  if ($status -ne 'Succeeded') { throw "ACR build $Repository status: $status" }
  $digest = az acr repository show --name $registry --image "${Repository}:$tag" --query digest -o tsv
  if ($digest -notmatch '^sha256:[a-f0-9]{64}$') { throw 'Image digest lookup failed' }
  $digest
}
$gatewayDigest   = Build-AcrImage $gatewayApp   (Join-Path $ctx gateway) Dockerfile @('--build-arg', "RELEASE_ID=$tag")
$dashboardDigest = Build-AcrImage $dashboardApp $ctx apps/dashboard/Dockerfile @('--build-arg', "RELEASE_ID=$tag")
$todosDigest     = Build-AcrImage $todosApp     $ctx apps/todos/Dockerfile
```

- 게이트웨이는 `gateway` 폴더, 정적 앱은 `packages/gateway-dev`를 복사하므로 **저장소 루트**가 컨텍스트입니다.
- `--no-logs`는 로그 스트리밍 오류를 피하지만 종료 코드로 빌드 성공을 판단할 수 없으므로 `az acr task list-runs`의 상태로 확인합니다. 실패하면 `az acr task logs --registry $registry --run-id <runId>`로 로그를 봅니다.

**확인:** 세 digest가 `sha256:`으로 시작합니다. `az acr task list-runs --registry $registry --top 3 -o table`의 상태가 `Succeeded`입니다. 빌드가 끝나면 `Remove-Item -Recurse -LiteralPath $ctx`로 컨텍스트를 지웁니다.

로컬 Docker로 빌드하는 방법은 [infra/README.md 2장](../infra/README.md#2-이미지-게시)을 참고하세요.

### 4.7 레지스트리 Storage

```powershell
$registryArgs = @("prefix=$prefix", "location=$location", "gatewayPrincipalId=$gatewayPrincipalId")
# VNet이 privatelink.table.core.windows.net 영역에 연결되어 있거나, 정책이 Storage 공용 접근을 막는 경우
$tableZoneId = az network private-dns zone show -g <zone-rg> -n privatelink.table.core.windows.net --query id -o tsv
# 영역이 없으면: $tableZoneId = (Invoke-Bicep infra\private-dns-zone.bicep @('zoneName=privatelink.table.core.windows.net', "vnetId=$vnetId")).zoneId.value
$registryArgs += @("privateEndpointSubnetId=$peSubnetId", "privateDnsZoneId=$tableZoneId")

$reg = Invoke-Bicep infra\registry.bicep $registryArgs
$tableEndpoint = $reg.tableEndpoint.value
```

**확인:** `$tableEndpoint`가 `https://<prefix에서 하이픈 제거·18자>reg.table.core.windows.net/`입니다. Storage 계정 이름은 전역 고유여야 합니다([infra/README.md 5장](../infra/README.md#5-레지스트리-저장소와-게이트웨이-배포)의 `check-name`). private endpoint를 쓰지 않는 환경이면 `$registryArgs +=` 줄을 건너뜁니다.

### 4.8 게이트웨이

```powershell
$gwOut = Invoke-Bicep infra\gateway.bicep @(
  "gatewayAppName=$gatewayApp", "environmentName=$environment", "location=$location",
  "registryName=$registry", "registryResourceGroup=$($acr.resourceGroup)", "gatewayIdentityId=$gatewayIdentityId",
  "imageDigest=$gatewayDigest", "publicOrigin=https://$gatewayFqdn", "entraTenantId=$tenantId",
  "entraClientId=$entraClientId", "clientSecretUri=$clientSecretUri",
  "registryTableEndpoint=$tableEndpoint", "gatewayIdentityClientId=$gatewayIdentityClientId",
  "appPullIdentityId=$appPullIdentityId")
$gwOut.fqdn.value
```

**확인:**

- 출력 FQDN이 `$gatewayFqdn`과 같습니다. 다르면 `publicOrigin`과 Entra 리디렉션 URI를 실제 FQDN으로 맞춰 다시 적용합니다.
- `Invoke-RestMethod "https://$gatewayFqdn/healthz"`가 `status: ok`, `release: <$tag>`, `registry: ok`입니다. 역할 전파에 몇 분 걸릴 수 있으므로 `registry: unavailable`이면 잠시 후 다시 확인합니다.

`staticUpstreamSuffix`를 생략하면 `.internal.<defaultDomain>`이 쓰입니다. 전용 워크로드 프로필이면 `workloadProfileName=<name>`을 추가합니다.

### 4.9 정적 앱

```powershell
$idOut = Invoke-Bicep infra\identity.bicep @(
  "prefix=$prefix", "location=$location", "registryName=$registry", "registryResourceGroup=$($acr.resourceGroup)",
  "appNames=['$dashboardApp','$todosApp']", "registryPermissionMode=$mode")
$pullIdentityId = $idOut.pullIdentityId.value

foreach ($item in @(@($dashboardApp, $dashboardDigest), @($todosApp, $todosDigest))) {
  $appOut = Invoke-Bicep infra\app.bicep @(
    "appName=$($item[0])", "environmentName=$environment", "location=$location",
    "registryName=$registry", "registryResourceGroup=$($acr.resourceGroup)",
    "pullIdentityId=$pullIdentityId", "imageDigest=$($item[1])")
  $appOut.fqdn.value
}
```

**확인:** 출력 FQDN이 `<앱 이름>.internal.<defaultDomain>`(internal)입니다. 이 주소는 다음 단계의 `staticUpstream` 값입니다.

### 4.10 레지스트리에 API와 앱 등록

`https://$gatewayFqdn/gw/admin`에서 API(`pgapi`, `todo`)를 먼저, 앱(`dashboard`, `todos`)을 다음에 등록합니다. 편집 패널에 입력할 값은 [레지스트리 등록 가이드 4~5장](registry-app-api-registration-guide.md#4-api-등록)에 있습니다.

Storage 공용 접근이 허용된 환경에서는 JSON 파일로 한 번에 넣는 seed 스크립트도 쓸 수 있습니다([infra/README.md 7장](../infra/README.md#7-레지스트리-초기-데이터seed)). 공용 네트워크가 차단된 구독에서는 운영자 PC가 Table에 접근할 수 없으므로 관리 화면으로 등록합니다.

**확인:** 관리 화면의 앱·API 표에 네 항목이 보입니다.

### 4.11 검증

1. 스모크 테스트를 실행합니다.

   ```powershell
   node gateway\smoke.mjs "https://$gatewayFqdn"
   ```

   **확인:** 출력 없이 종료 코드 0으로 끝납니다(`/healthz`, `/app/todos/` 미로그인 302·401, `/gw/admin` 302, Entra 로그인 302 점검). 다른 앱으로 점검하려면 `$env:SMOKE_APP = 'dashboard'`.

2. 브라우저에서 `https://$gatewayFqdn/app/dashboard/`와 `/app/todos/`를 엽니다.

   **확인:** Entra 로그인 후 같은 경로로 돌아오고, 새로고침해도 로그인이 유지되며, 데이터 조회와 Todo 추가·수정·삭제가 됩니다. 홈(`/`)에 앱 카드와 **관리자** 링크가 보이고, 프로필 메뉴에서 로그아웃한 뒤 다시 앱을 열면 로그인으로 이동합니다.

3. `Gateway.Admin`이 없는 계정으로 `/gw/admin`을 열면 403 `ADMIN_REQUIRED`인지 확인합니다.

### 4.12 revision 고정

정상 확인한 revision을 각 앱(게이트웨이, dashboard, todos)의 기준으로 고정합니다. [infra/README.md 9장](../infra/README.md#9-검증한-revision-고정)의 `Set-AcaPinnedTraffic` 함수를 정의하고 실행합니다.

**확인:** `az containerapp show -g $rg -n <앱> --query properties.configuration.ingress.traffic -o json`에 검증한 revision의 `weight: 100`만 있고 `latestRevision: true` 항목이 없습니다. GitHub Actions CD는 이 상태를 전제로 합니다.

## 5. 정적 앱 업데이트

예: todos. dashboard도 같은 방법이며 `RELEASE_ID` 빌드 인자를 넘깁니다.

1. 변경을 커밋하고 4.6 방법으로 새 이미지를 빌드합니다.

   ```powershell
   $todosDigest = Build-AcrImage $todosApp $ctx apps/todos/Dockerfile
   ```

2. 현재 트래픽을 받는 revision을 확인합니다.

   ```powershell
   az containerapp revision list -g $rg -n $todosApp `
     --query "[].{name:name,active:properties.active,health:properties.healthState,traffic:properties.trafficWeight}" -o table
   $current = az containerapp revision list -g $rg -n $todosApp --query '[?properties.trafficWeight > `0`].name | [0]' -o tsv
   ```

3. 트래픽을 현재 revision에 둔 채 새 digest로 다시 적용합니다. 새 revision은 트래픽 0으로 만들어집니다.

   ```powershell
   Invoke-Bicep infra\app.bicep @(
     "appName=$todosApp", "environmentName=$environment", "location=$location",
     "registryName=$registry", "registryResourceGroup=$($acr.resourceGroup)",
     "pullIdentityId=$pullIdentityId", "imageDigest=$todosDigest",
     "pinnedTraffic=[{'revisionName':'$current','weight':100}]") | Out-Null
   ```

   `$pullIdentityId`가 없는 새 셸이면 `az identity show -g $rg -n "$prefix-acr-pull-mi" --query id -o tsv`로 구합니다.

4. 새 revision 상태를 확인합니다.

   **확인:** 2단계의 목록 명령에서 새 revision이 `Healthy`, 트래픽 0입니다.

5. 트래픽을 새 revision으로 전환합니다.

   ```powershell
   $appId = az containerapp show -g $rg -n $todosApp --query id -o tsv
   Set-AcaPinnedTraffic $appId @(@{ revisionName = '<new-revision>'; weight = 100 })
   ```

   **확인:** `https://$gatewayFqdn/app/todos/`에서 변경 내용이 보입니다(HTML은 `no-store`라 새로고침이면 충분). 게이트웨이와 레지스트리는 바꿀 필요가 없습니다.

6. **롤백:** 문제가 있으면 이전 revision으로 되돌립니다.

   ```powershell
   Set-AcaPinnedTraffic $appId @(@{ revisionName = $current; weight = 100 })
   ```

`pinnedTraffic`을 비우면 `latestRevision: true`(새 revision이 준비되는 즉시 100%)로 바뀌므로, 고정한 뒤에는 재적용할 때마다 현재 가중치를 명시합니다.

## 6. 게이트웨이 업데이트

5장과 같은 순서로 `gateway.bicep`에 새 `imageDigest`와 `pinnedTraffic`을 넣어 적용하고 전환합니다(4.8의 매개변수 전체 + `pinnedTraffic`).

- 세션·MSAL 토큰 캐시·개발 세션은 게이트웨이 프로세스 메모리에만 있어 **트래픽이 새 revision으로 넘어가면 모든 사용자가 다시 로그인하고, 개발자는 다시 페어링**해야 합니다. 사용량이 적은 시간에 진행합니다.
- 레지스트리 데이터(Table Storage)는 그대로 유지됩니다.
- 전환 후 `node gateway\smoke.mjs "https://$gatewayFqdn" --configured <release-id>`처럼 세 번째 인자로 release를 주면 `/healthz`의 `release`가 새 태그인지도 확인합니다(두 번째 인자는 `--unconfigured`가 아니면 무시됨).
- 레지스트리·앱 변경만 필요하면 게이트웨이를 다시 배포하지 않습니다([레지스트리 등록 가이드](registry-app-api-registration-guide.md)).

## 7. 새 앱 배포

1. 4.6 방법으로 `apps/<app>` 이미지를 빌드합니다(저장소 이름 = 새 Container App 이름).
2. `identity.bicep`의 `appNames`에 새 앱을 **추가**해 재적용합니다. 기존 앱을 빠뜨리면 그 앱의 pull 권한이 사라집니다.

   ```powershell
   Invoke-Bicep infra\identity.bicep @(
     "prefix=$prefix", "location=$location", "registryName=$registry", "registryResourceGroup=$($acr.resourceGroup)",
     "appNames=['$dashboardApp','$todosApp','<app>']", "registryPermissionMode=$mode") | Out-Null
   ```

3. 4.9의 `app.bicep` 명령을 `appName=<app>`, 새 digest로 실행합니다.

   **확인:** FQDN이 `<app>.internal.<defaultDomain>`입니다.

4. [레지스트리 등록 가이드 7장](registry-app-api-registration-guide.md#7-새-앱을-처음부터-추가하기)대로 관리 화면에서 앱을 등록합니다. 게이트웨이 재배포는 필요 없습니다.
5. CD로 릴리스하려면 `deploy.yml`의 `target` 선택지와 빌드 분기, `infra/release.mjs`의 `selectTarget`, GitHub 변수 `<APP>_APP_NAME`, CD ID 권한을 추가합니다([infra/README.md 8장](../infra/README.md#8-새-앱-추가재배포-없음)).

## 8. GitHub Actions로 릴리스

처음 구성과 revision 고정이 끝나면 이후 이미지 릴리스는 `.github/workflows/deploy.yml`(**Deploy to Azure Container Apps**)로 합니다.

1. [infra/README.md 10장](../infra/README.md#10-github-actions-활성화와-변수-변경)대로 `production` 환경, CD용 OIDC ID(`infra/github-oidc.bicep`), 역할, 변수를 준비합니다.
2. 기본 브랜치에서 워크플로를 수동 실행하고 `target`(`gateway`, `dashboard`, `todos`)을 고릅니다.

   **확인:** CI(`ci.yml`) 통과 → 이미지 빌드·게시 → 새 revision Healthy → 트래픽 전환. 게이트웨이는 전환 후 스모크가 실패하면 이전 가중치로 자동 복구합니다. 정적 앱은 internal이라 HTTP 스모크 없이 revision 상태까지만 확인합니다.

CD는 이미지만 바꿉니다. Bicep 매개변수나 환경 변수 변경은 4장 명령으로 다시 적용합니다.

## 9. 문제 해결

| 증상 | 원인과 조치 |
|---|---|
| `az acr build`가 바로 끝났는데 이미지가 없음 | `--no-logs`는 빌드를 큐에 넣고 반환합니다. `az acr task list-runs`로 상태를 확인하고 실패하면 `az acr task logs --run-id`로 로그 확인 |
| revision이 `Provisioning`에서 멈추거나 이미지 pull 실패 | 관리 ID의 ACR pull 역할 전파 대기(몇 분), `identity.bicep`의 `appNames`에 앱이 있는지, 저장소 이름이 앱 이름과 같은지 확인 |
| 게이트웨이 revision이 시작 실패, 로그에 Key Vault 참조 오류 | Key Vault private endpoint·DNS(4.4), 게이트웨이 ID의 `Key Vault Secrets User`, `clientSecretUri` 확인 |
| `/healthz`의 `registry`가 `unavailable`, 앱 503 `REGISTRY_UNAVAILABLE` | Table private endpoint와 `privatelink.table.core.windows.net` 영역의 VNet 연결, 게이트웨이 ID의 `Storage Table Data Contributor`(전파 대기), `REGISTRY_TABLE_ENDPOINT` 확인 |
| 로그인 후 400 `{"code":"LOGIN_FAILED"}` | 게이트웨이 로그에서 원인을 봅니다. 리디렉션 URI가 `https://<gateway-fqdn>/auth/callback`인지, `GATEWAY_PUBLIC_ORIGIN`(=`publicOrigin`)과 같은 주소로 게이트웨이를 열었는지, 10분 안에 로그인을 마쳤는지 확인 |
| 홈 로그아웃이나 페어링 **연결 승인**이 403 `{"code":"ORIGIN_NOT_ALLOWED"}` | 게이트웨이 이미지가 커밋 `4c40157` 이전입니다(`Referrer-Policy: no-referrer` 페이지의 form은 `Origin: null`을 보냄). 최신 커밋으로 이미지를 다시 빌드해 6장대로 업데이트 |
| API 403 `CONSENT_REQUIRED` | 게이트웨이 앱 등록의 API 위임 권한·관리자 동의(4.1 2단계)와 레지스트리 `scopes` 확인 |
| 앱 503 `APP_NOT_DEPLOYED` | 레지스트리 앱의 `staticUpstream`이 비어 있음. internal FQDN 입력 |
| 앱 502 `UPSTREAM_UNAVAILABLE` | internal 앱 revision 상태와 `staticUpstream` 주소 확인 |
| what-if에 `-` 항목이 많이 보임 | Container App 서버 기본값(`maxInactiveRevisions`, `cooldownPeriod` 등)은 무시. 그 밖의 삭제는 적용 전에 원인 확인 |
| 배포 후 모든 사용자가 로그아웃됨 | 게이트웨이 revision 교체의 정상 동작(메모리 세션). 다시 로그인 |
