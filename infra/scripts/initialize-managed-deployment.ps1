#requires -Version 7.0
param(
    [Parameter(Mandatory)][Alias('Profile')][string]$EnvironmentProfile,
    [Parameter(Mandatory)][string]$WorkerImage,
    [Parameter(Mandatory)][string]$PullIdentityId,
    [Parameter(Mandatory)][switch]$SingleWriterConfirmed
)
. (Join-Path $PSScriptRoot 'verify-common.ps1')
if (!$SingleWriterConfirmed) { throw '다른 작성자를 차단한 뒤 -SingleWriterConfirmed로 확인하세요.' }

$cfg = Get-EnvironmentProfile $EnvironmentProfile
$sub = $cfg.SUBSCRIPTION_ID
$rg = $cfg.RESOURCE_GROUP
$apps = $cfg.APPS_RESOURCE_GROUP
$registry = $cfg.ACR_NAME
$server = "$registry.azurecr.io"
Assert-Field $cfg.TENANT_ID $guidPattern 'TENANT_ID'
Assert-Field $sub $guidPattern 'SUBSCRIPTION_ID'
Assert-Field $registry '[a-z0-9]{5,50}' 'ACR_NAME'
foreach ($key in 'GATEWAY_APP_NAME','ACA_ENV_NAME') {
    Assert-Field $cfg[$key] '[a-zA-Z0-9][\w-]*' $key
}
Assert-Field $WorkerImage "$([regex]::Escape($server))/[a-z0-9][a-z0-9._/-]*@$digestPattern" 'Worker 이미지'
$workerRef = $WorkerImage.Substring($server.Length + 1)
$workerRepo, $workerDigest = $workerRef.Split('@')
Assert-Field $PullIdentityId "(?i:/subscriptions/$sub/resourceGroups/$groupPattern/providers/Microsoft\.ManagedIdentity/userAssignedIdentities/[\w-]+)" 'pull ID'

# A reused ACR can be in a different resource group from the Gateway.
$envFile = Join-Path $PSScriptRoot '..' 'environments' $EnvironmentProfile '.env'
foreach ($line in Get-Content -LiteralPath $envFile) {
    if ($line -cmatch '^\s*ACR_RESOURCE_GROUP\s*=(.*)$') {
        $cfg.Add('ACR_RESOURCE_GROUP', $Matches[1].Trim().Trim('"', "'"))
    }
}
$acrGroup = $cfg.ACR_RESOURCE_GROUP ? $cfg.ACR_RESOURCE_GROUP : $rg
foreach ($group in $rg,$apps,$acrGroup) { Assert-Field $group $groupPattern '리소스 그룹' }
if ($apps -in $rg,$acrGroup) { throw '신규 설치에는 별도의 빈 APPS_RESOURCE_GROUP이 필요합니다.' }

function Assert-Target($Resource, [string]$ExpectedId) {
    if ($Resource -isnot [Collections.IDictionary] -or $Resource.id -isnot [string] -or $Resource.id -ine $ExpectedId) {
        throw "Azure 대상 ID 불일치: $ExpectedId"
    }
}

$account = Read-VerifyJson (Invoke-AzCli account show --subscription $sub -o json)
if ($account -isnot [Collections.IDictionary] -or !$cfg.TENANT_ID.Equals($account.tenantId) -or !$sub.Equals($account.id)) {
    throw '테넌트 또는 구독 불일치'
}
$root = "/subscriptions/$sub/resourceGroups"
foreach ($group in ($rg,$apps,$acrGroup | Sort-Object -Unique)) {
    Assert-Target (Read-VerifyJson (Invoke-AzCli group show --name $group --subscription $sub -o json)) "$root/$group"
}
$resources = Read-VerifyJson (Invoke-AzCli resource list --resource-group $apps --subscription $sub -o json)
if ($resources -isnot [array] -or $resources.Count) { throw 'APPS_RESOURCE_GROUP이 비어 있지 않거나 조회할 수 없습니다.' }
$platform = Read-VerifyJson (Invoke-AzCli resource list --resource-group $rg --subscription $sub -o json)
if ($platform -isnot [array]) { throw '플랫폼 리소스를 확인할 수 없습니다.' }
foreach ($resource in $platform) {
    if (!$resource.type -or !$resource.name -or $resource.type -eq 'Microsoft.App/jobs' -or
        ($resource.type -eq 'Microsoft.App/containerApps' -and $resource.name -eq $cfg.GATEWAY_APP_NAME)) {
        throw '신규 설치 전용입니다. 기존 Gateway 또는 Job과 설치 상태를 확인하세요.'
    }
}
$environment = Read-VerifyJson (Invoke-AzCli containerapp env show --name $cfg.ACA_ENV_NAME --resource-group $rg --subscription $sub -o json)
Assert-Target $environment "$root/$rg/providers/Microsoft.App/managedEnvironments/$($cfg.ACA_ENV_NAME)"
Assert-Target (Read-VerifyJson (Invoke-AzCli identity show -g $PullIdentityId.Split('/')[4] -n $PullIdentityId.Split('/')[-1] --subscription $sub -o json)) $PullIdentityId
$acr = Read-VerifyJson (Invoke-AzCli acr show --name $registry --resource-group $acrGroup --subscription $sub -o json)
Assert-Target $acr "$root/$acrGroup/providers/Microsoft.ContainerRegistry/registries/$registry"
if (!$server.Equals($acr.loginServer)) { throw 'ACR 로그인 서버 불일치' }

function Get-ImageDigest([string]$Image) {
    $digest = Invoke-AzCli acr repository show --subscription $sub --name $registry --image $Image --query digest -o tsv
    Assert-Field $digest $digestPattern 'ACR digest'
    return $digest
}
if ((Get-ImageDigest $workerRef) -cne $workerDigest) { throw 'Worker 이미지 digest 불일치' }

$tag = "bootstrap:$([guid]::NewGuid())"
$context = Join-Path $PWD "bootstrap-$([guid]::NewGuid())"
try {
    $repo = Invoke-Checked git @('-C', $PSScriptRoot, 'rev-parse', '--show-toplevel')
    Invoke-Checked git @('-C', $repo, 'archive', '--format=zip', '-o', "$context.zip", 'HEAD:infra/bootstrap')
    Expand-Archive -LiteralPath "$context.zip" -DestinationPath $context
    Invoke-AzCli acr build --subscription $sub --registry $registry --resource-group $acrGroup `
        --image $tag --file (Join-Path $context 'Dockerfile') $context | Out-Null
} finally {
    foreach ($path in $context,"$context.zip") {
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
    }
}
$bootstrap = "$server/bootstrap@$(Get-ImageDigest $tag)"
$repositories = Read-VerifyJson (Invoke-AzCli acr repository list --subscription $sub --name $registry -o json)
if ($repositories -isnot [array] -or !$repositories.Count) { throw 'ACR 저장소 목록을 확인할 수 없습니다.' }
$reserved = foreach ($name in ($repositories + @($workerRepo, 'bootstrap'))) {
    Assert-Field $name '[a-zA-Z0-9][a-zA-Z0-9._/-]*' 'ACR 저장소 이름'
    $name.ToLowerInvariant()
}

$verified = & (Join-Path $PSScriptRoot 'verify-install-aca.ps1') -Profile $EnvironmentProfile `
    -WorkerImage $WorkerImage -BootstrapImage $bootstrap -PullIdentityId $PullIdentityId -SingleWriterConfirmed
if ($verified -is [array] -or $verified.AcaTagsVerified -isnot [bool] -or !$verified.AcaTagsVerified -or
    $verified.SingleWriterVerified -isnot [bool] -or !$verified.SingleWriterVerified) {
    throw 'ACA 태그 및 단일 작성자 검증 실패'
}
[pscustomobject]@{
    BootstrapImage = $bootstrap
    ReservedRepositories = ($reserved | Sort-Object -Unique) -join ','
    AcaTagsVerified = $verified.AcaTagsVerified
    SingleWriterVerified = $verified.SingleWriterVerified
}
