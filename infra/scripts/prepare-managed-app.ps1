#requires -Version 7.0
param(
    [Parameter(Mandatory)][string]$EnvFile,
    [Parameter(Mandatory)][string]$App,
    [Parameter(Mandatory)][string]$Image,
    [switch]$Apply,
    [switch]$SingleWriterVerified
)
. "$PSScriptRoot/verify-common.ps1"
if ($Apply -and !$SingleWriterVerified) { throw '다른 작성자를 차단한 뒤 -SingleWriterVerified로 확인하세요.' }

$cfg = @{}
foreach ($line in Get-Content -LiteralPath $EnvFile) {
    if ($line -cmatch '^\s*(TENANT_ID|SUBSCRIPTION_ID|RESOURCE_GROUP|APPS_RESOURCE_GROUP|GATEWAY_APP_NAME|DEPLOYMENT_WORKER_JOB_NAME|ACR_NAME|ACA_ENV_NAME)\s*=(.*)$') {
        $cfg.Add($Matches[1], $Matches[2].Trim().Trim('"', "'"))
    }
}
$sub = $cfg.SUBSCRIPTION_ID
$rg = $cfg.RESOURCE_GROUP
$apps = $cfg.APPS_RESOURCE_GROUP ? $cfg.APPS_RESOURCE_GROUP : $rg
Assert-Field $sub $guidPattern 'SUBSCRIPTION_ID'
Assert-Field $cfg.TENANT_ID $guidPattern 'TENANT_ID'
$folder = (Get-Item -Force -LiteralPath $EnvFile).Directory
if ($folder.Name -ne $rg -or $folder.Parent.Name -ne $sub -or $folder.Parent.Parent.Name -ne $cfg.TENANT_ID) {
    throw '환경 경로와 파일의 테넌트·구독·관리 그룹 불일치'
}
foreach ($group in $rg,$apps) { Assert-Field $group $groupPattern '리소스 그룹' }
foreach ($key in 'GATEWAY_APP_NAME','DEPLOYMENT_WORKER_JOB_NAME','ACA_ENV_NAME') {
    Assert-Field $cfg[$key] '[a-zA-Z0-9][\w-]*' $key
}
Assert-Field $App '[a-z](?![a-z0-9-]*--)[a-z0-9-]{0,29}[a-z0-9]' '앱 ID'
if ($App -in 'auth','dev','gw','api','app','healthz','ikgw-build-input',$cfg.GATEWAY_APP_NAME -or $App.EndsWith('-stage')) {
    throw '예약된 앱 ID입니다.'
}
Assert-Field $cfg.ACR_NAME '[a-z0-9]{5,50}' 'ACR_NAME'
$registry = "$($cfg.ACR_NAME).azurecr.io"
Assert-Field $Image "$([regex]::Escape($registry))/[a-z0-9][a-z0-9._/-]*@$digestPattern" '초기 이미지'

$account = Read-VerifyJson (Invoke-AzCli account show --subscription $sub -o json)
if ($account.tenantId -ne $cfg.TENANT_ID -or $account.id -ne $sub) { throw '테넌트 또는 구독 불일치' }
$root = "/subscriptions/$sub/resourceGroups"
$providers = "$root/$rg/providers"
$environment = "$providers/Microsoft.App/managedEnvironments/$($cfg.ACA_ENV_NAME)"
$group = Read-VerifyJson (Invoke-AzCli group show -n $apps --subscription $sub -o json)
$job = Read-VerifyJson (Invoke-AzCli containerapp job show -g $rg -n $cfg.DEPLOYMENT_WORKER_JOB_NAME --subscription $sub --query 'properties.template.containers[0].env' -o json)
$worker = @{}
foreach ($entry in $job) { $worker.Add($entry.name, $entry.value) }
if ($group.id -ne "$root/$apps" -or $worker.DEPLOYMENT_APPS_RESOURCE_GROUP_ID -ne $group.id -or
    $worker.DEPLOYMENT_ACA_ENVIRONMENT_ID -ne $environment -or $worker.DEPLOYMENT_ACR_LOGIN_SERVER -cne $registry) {
    throw 'Worker 대상 그룹, 환경 또는 레지스트리 불일치'
}
$pull = $worker.DEPLOYMENT_PULL_IDENTITY_ID
$domain = $worker.DEPLOYMENT_ACA_DOMAIN
Assert-Field $pull "/subscriptions/$sub/resourceGroups/$groupPattern/providers/Microsoft\.ManagedIdentity/userAssignedIdentities/[\w-]+" 'pull ID'
Assert-Field $domain '[a-z0-9.-]+\.azurecontainerapps\.io' 'ACA 도메인'
$location = ([string]$worker.DEPLOYMENT_ACA_LOCATION).Replace(' ', '').ToLowerInvariant()
Assert-Field $location '[a-z0-9]+' 'ACA 지역'

$id = "$root/$apps/providers/Microsoft.App/containerApps/$App"
$uri = "https://management.azure.com${id}?api-version=2025-01-01"
$token = Invoke-AzCli account get-access-token --subscription $sub --resource https://management.azure.com/ --query accessToken -o tsv
$headers = @{ Authorization = "Bearer $token" }
function Read-Target {
    $res = Invoke-WebRequest -Method GET -Uri $uri -Headers $headers -MaximumRedirection 0 -SkipHttpErrorCheck -TimeoutSec 45
    if ($res.StatusCode -eq 404) { return $null }
    if ($res.StatusCode -ne 200) { throw "ACA 조회 실패: HTTP $($res.StatusCode)" }
    $resource = ConvertFrom-Json -InputObject $res.Content -AsHashtable -NoEnumerate
    if ($resource -isnot [Collections.IDictionary] -or $resource.id -ne $id) {
        throw 'ACA 조회 결과에서 대상 ID를 확인할 수 없습니다.'
    }
    return $resource
}
$target = Read-Target
$generation = $target.tags.'appmgr-generation'
if ($null -eq $target) {
    if (!$Apply) { Write-Output "MISSING $id"; return }
    if ($App -in ([string]$worker.DEPLOYMENT_CLEANUP_APPS).Split(',').Trim()) {
        throw '초기 생성 전 Worker의 DEPLOYMENT_CLEANUP_APPS에서 해당 앱을 제외하고 기존 비활성화 권한을 회수하세요.'
    }
    $generation = "$App.$([guid]::NewGuid())"
    $body = @{
        location = $location
        tags = @{
            'appmgr-managed' = 'true'
            'appmgr-app' = $App
            'appmgr-generation' = $generation
            'appmgr-change' = "$generation/bootstrap"
        }
        identity = @{ type = 'UserAssigned'; userAssignedIdentities = @{ $pull = @{} } }
        properties = @{
            environmentId = $environment
            configuration = @{
                activeRevisionsMode = 'Multiple'
                registries = @(@{ server = $registry; identity = $pull })
                ingress = @{
                    external = $false; allowInsecure = $false; targetPort = 8080
                    traffic = @(@{ revisionName = "$App--bootstrap"; weight = 100 })
                }
            }
            template = @{
                revisionSuffix = 'bootstrap'
                scale = @{ minReplicas = 1; maxReplicas = 2 }
                containers = @(@{ name = $App; image = $Image; resources = @{ cpu = 0.25; memory = '0.5Gi' } })
            }
        }
    } | ConvertTo-Json -Depth 12
    if ($null -ne (Read-Target)) { throw 'UNSAFE_TARGET: 생성 직전에 동명 ACA가 확인되었습니다.' }
    $res = Invoke-WebRequest -Method PUT -Uri $uri -Headers $headers -Body $body `
        -ContentType 'application/json' -MaximumRedirection 0 -SkipHttpErrorCheck -TimeoutSec 60
    if ($res.StatusCode -notin 201,202) { throw "ACA 생성 미확인: HTTP $($res.StatusCode). 재시도 전 대조하세요." }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $settings = Get-PollSettings 300
    do {
        $target = Read-Target
        if ($target.properties.provisioningState -in 'Failed','Canceled') { throw 'ACA 생성 실패' }
        if ($target.properties.provisioningState -eq 'Succeeded' -and $target.properties.latestReadyRevisionName) { break }
        Wait-VerifyPoll $clock $settings 'ACA 생성'
    } while ($true)
}

$tags = $target.tags
if ($tags.'appmgr-managed' -cne 'true' -or $tags.'appmgr-app' -cne $App -or
    $generation -cnotmatch "^$App\.$guidPattern$" -or $tags.'appmgr-generation' -cne $generation -or
    $tags.'appmgr-change' -cne "$generation/bootstrap") {
    throw 'UNSAFE_TARGET: 초기 ACA 관리 태그 불일치. 자동 수정하지 않습니다.'
}
$p = $target.properties
$c = $p.configuration
$ing = $c.ingress
$ids = @($target.identity.userAssignedIdentities.Keys)
if (($p.environmentId ?? $p.managedEnvironmentId) -ne $environment -or
    $target.identity.type -ne 'UserAssigned' -or $ids.Count -ne 1 -or $ids[0] -ne $pull -or
    $c.registries.Count -ne 1 -or $c.registries[0].identity -ne $pull -or $c.registries[0].server -ne $registry -or
    $c.activeRevisionsMode -ne 'Multiple' -or $ing.external -ne $false -or $ing.allowInsecure -or
    $ing.targetPort -ne 8080 -or $ing.fqdn -ne "$App.internal.$domain" -or
    $p.template.containers.Count -ne 1 -or $p.template.containers[0].name -ne $App -or
    $p.template.containers[0].image -cne $Image -or $p.template.initContainers.Count -or $p.template.volumes.Count -or
    $p.provisioningState -ne 'Succeeded' -or !$p.latestReadyRevisionName -or $p.latestReadyRevisionName -ne $p.latestRevisionName -or
    $ing.traffic.Count -ne 1 -or $ing.traffic[0].weight -ne 100 -or $ing.traffic[0].latestRevision -or
    $ing.traffic[0].label -or $ing.traffic[0].revisionName -ne $p.latestReadyRevisionName) {
    throw 'UNSAFE_TARGET: 초기 ACA 설정 불일치. 자동 수정하지 않습니다.'
}
Write-Output "CONFIG_OK $id generation=$generation (소유권, 단일 작성자, 레이블 및 배포 허용은 별도 확인)"
