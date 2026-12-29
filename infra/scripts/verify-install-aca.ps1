#requires -Version 7.0
<#
.SYNOPSIS
신규 설치 전용: 빈 앱 그룹에서 폐기용 ACA와 일회성 Job으로 태그 왕복을 검증합니다.
.PARAMETER SingleWriterConfirmed
상속 권한 보유자와 직접 변경 금지를 합의하고 CI/CD, IaC, 정책 보정 및 예약 작업을
제외했으며 검증 중 다른 작성자가 없음을 운영자가 확인합니다. RBAC 강제 격리가 아닙니다.
#>
param(
    [Parameter(Mandatory)][Alias('Profile')][string]$EnvironmentProfile,
    [Parameter(Mandatory)][string]$WorkerImage,
    [Parameter(Mandatory)][string]$BootstrapImage,
    [Parameter(Mandatory)][string]$PullIdentityId,
    [Parameter(Mandatory)][switch]$SingleWriterConfirmed
)
. (Join-Path $PSScriptRoot 'verify-common.ps1')
if (!$SingleWriterConfirmed) { throw '단일 작성자 운영 규칙을 확인한 뒤 -SingleWriterConfirmed를 지정하세요.' }
$cfg = Get-EnvironmentProfile $EnvironmentProfile
$envFile = Join-Path $PSScriptRoot '..' 'environments' $EnvironmentProfile '.env'
foreach ($line in Get-Content -LiteralPath $envFile) {
    if ($line -cmatch '^\s*(LOCATION|RESOURCE_PREFIX|ACR_RESOURCE_GROUP|APP_PULL_IDENTITY_ID)\s*=(.*)$') {
        $cfg.Add($Matches[1], $Matches[2].Trim().Trim('"', "'"))
    }
}
$sub = $cfg.SUBSCRIPTION_ID
$platform = $cfg.RESOURCE_GROUP
$apps = $cfg.APPS_RESOURCE_GROUP
$acrGroup = $cfg.ACR_RESOURCE_GROUP ? $cfg.ACR_RESOURCE_GROUP : $platform
Assert-Field $sub $guidPattern 'SUBSCRIPTION_ID'
Assert-Field $cfg.TENANT_ID $guidPattern 'TENANT_ID'
foreach ($rg in $platform,$apps,$acrGroup) { Assert-Field $rg $groupPattern '리소스 그룹' }
if ($apps -in $platform,$acrGroup) { throw '전용 앱 그룹이 필요합니다.' }
foreach ($key in 'ACA_ENV_NAME','GATEWAY_APP_NAME') {
    Assert-Field $cfg[$key] $runPattern $key
}
Assert-Field $cfg.LOCATION '[a-z0-9]+' 'LOCATION'
Assert-Field $cfg.ACR_NAME '[a-z0-9]{5,50}' 'ACR_NAME'
$registry = "$($cfg.ACR_NAME).azurecr.io"
$server = [regex]::Escape($registry)
Assert-Field $WorkerImage "$server/[a-z0-9][a-z0-9._/-]*@$digestPattern" 'WorkerImage'
Assert-Field $BootstrapImage "$server/bootstrap@$digestPattern" 'BootstrapImage'
if ($WorkerImage -eq $BootstrapImage) { throw '별도 Worker 이미지가 필요합니다.' }

$root = "/subscriptions/$sub/resourceGroups"
$group = "$root/$apps"
$providers = "$root/$platform/providers"
$environment = "$providers/Microsoft.App/managedEnvironments/$($cfg.ACA_ENV_NAME)"
$expectedPull = $cfg.APP_PULL_IDENTITY_ID
if (!$expectedPull) {
    Assert-Field $cfg.RESOURCE_PREFIX $runPattern 'RESOURCE_PREFIX'
    $expectedPull = "$providers/Microsoft.ManagedIdentity/userAssignedIdentities/$($cfg.RESOURCE_PREFIX)-acr-pull-mi"
} elseif (!$expectedPull.StartsWith('/')) {
    $expectedPull = "$providers/Microsoft.ManagedIdentity/userAssignedIdentities/$expectedPull"
}
Assert-Field $PullIdentityId "(?i:/subscriptions/$sub/resourceGroups/$groupPattern/providers/Microsoft\.ManagedIdentity/userAssignedIdentities/[\w-]+)" 'PullIdentityId'
if ($PullIdentityId -ne $expectedPull) { throw '프로필의 pull ID와 다릅니다.' }
$poll = Get-PollSettings 600
function Read-Azure {
    Read-VerifyJson (Invoke-AzCli @args --subscription $sub -o json)
}
function Read-Resources($GroupName) {
    $items = Read-Azure resource list -g $GroupName
    if ($items -isnot [array]) { throw '리소스 목록을 확인하지 못했습니다.' }
    foreach ($item in $items) {
        if ($item.id -isnot [string] -or !$item.id.StartsWith("$root/$GroupName/providers/", 'OrdinalIgnoreCase')) {
            throw '리소스 목록의 대상이 잘못되었습니다.'
        }
    }
    return ,$items
}
$account = Read-Azure account show
if ($account.id -ne $sub -or $account.tenantId -ne $cfg.TENANT_ID) { throw '구독 또는 테넌트 불일치' }
foreach ($rg in $platform,$apps) {
    if ((Read-Azure group show -n $rg).id -ne "$root/$rg") { throw '리소스 그룹 불일치' }
}
$envInfo = Read-Azure containerapp env show -g $platform -n $cfg.ACA_ENV_NAME
$acr = Read-Azure acr show -g $acrGroup -n $cfg.ACR_NAME
$pull = Read-Azure identity show -g $PullIdentityId.Split('/')[4] -n $PullIdentityId.Split('/')[-1]
if ($envInfo.id -ne $environment -or $envInfo.properties.provisioningState -ne 'Succeeded' -or
    ([string]$envInfo.location).Replace(' ', '') -ne $cfg.LOCATION -or
    $acr.id -ne "$root/$acrGroup/providers/Microsoft.ContainerRegistry/registries/$($cfg.ACR_NAME)" -or
    $acr.loginServer -cne $registry -or $pull.id -ne $PullIdentityId -or $pull.tenantId -ne $cfg.TENANT_ID) {
    throw 'ACA 환경, 지역, ACR 또는 pull ID 불일치'
}
$resources = Read-Resources $platform
if ($resources.id -contains "$providers/Microsoft.App/containerApps/$($cfg.GATEWAY_APP_NAME)" -or
    ($resources.id -like "$providers/Microsoft.App/jobs/*")) {
    throw '기존 Gateway 또는 Worker에는 신규 설치 검증을 사용할 수 없습니다.'
}

# Match guid(group.id, 'appmgr-app-writer') from apps-group.bicep, including on PS 7.0.
$namespace = [byte[]](0x11,0xfb,0x06,0xfb,0x71,0x2d,0x4d,0xdd,0x98,0xc7,0xe7,0x1b,0xbd,0x58,0x88,0x30)
$sha = [Security.Cryptography.SHA1]::Create()
try {
    $hash = $sha.ComputeHash([byte[]]($namespace + [Text.Encoding]::UTF8.GetBytes("$group-appmgr-app-writer")))
} finally { $sha.Dispose() }
$hash[6] = ($hash[6] -band 0x0f) -bor 0x50
$hash[8] = ($hash[8] -band 0x3f) -bor 0x80
$roleGuid = [guid]([BitConverter]::ToString($hash, 0, 16).Replace('-', ''))
$roleId = "/subscriptions/$sub/providers/Microsoft.Authorization/roleDefinitions/$roleGuid"
$roles = Read-Azure role definition list --scope $group --name $roleGuid
if ($roles -isnot [array]) { throw '역할 정의 조회 실패' }
$writers = @($roles | Where-Object {
    $_.id -eq $roleId -and $_.roleName -like 'App Manager app writer *' -and $_.roleType -eq 'CustomRole' -and
    $_.assignableScopes.Count -eq 1 -and $_.assignableScopes[0] -eq $group
})
if ($writers.Count -ne 1) { throw '앱 그룹 전용 writer 역할이 필요합니다.' }
$writer = $writers[0]
$permission = $writer.permissions[0]
$required = 'Microsoft.App/containerApps/read','Microsoft.App/containerApps/revisions/read','Microsoft.App/containerApps/write'
if ($writer.permissions.Count -ne 1 -or $permission.actions -isnot [array] -or
    $permission.actions.Count -ne 3 -or (Compare-Object $required $permission.actions) -or
    $permission.notActions.Count -or $permission.dataActions.Count -or $permission.notDataActions.Count) {
    throw '앱 그룹 전용 writer 역할의 권한을 확인하지 못했습니다.'
}
function Assert-SingleWriter {
    $assignments = Read-Azure role assignment list --scope $group --include-inherited --fill-principal-name false
    if ($assignments -isnot [array]) { throw '상속 역할 조회 실패' }
    foreach ($entry in $assignments) {
        Assert-Field $entry.principalId $guidPattern 'principal ID'
        if (!$entry.scope -or !$entry.roleDefinitionId -or !$entry.roleDefinitionName -or
            $entry.roleDefinitionId -eq $writer.id -or
            ($entry.scope -eq $group -and $entry.roleDefinitionName -notin 'Reader','Monitoring Reader')) {
            throw '앱 그룹의 기존 역할 할당을 확인하세요.'
        }
    }
    if ((Read-Resources $apps).Count) { throw '비어 있는 전용 앱 그룹이 필요합니다.' }
}
Assert-SingleWriter

$nonce = [guid]::NewGuid().ToString('N')
$name = 'probe-' + $nonce.Substring(0, 12)
$tags = @{ 'appmgr-disposable' = $name; 'appmgr-install-run' = $nonce }
$appId = "$group/providers/Microsoft.App/containerApps/$name"
$jobName = "$name-job"
$jobId = "$group/providers/Microsoft.App/jobs/$jobName"
$identityId = "$group/providers/Microsoft.ManagedIdentity/userAssignedIdentities/$name-mi"
$grantId = "$appId/providers/Microsoft.Authorization/roleAssignments/$([guid]::NewGuid())"
$versions = @{ $appId='2025-01-01'; $jobId='2025-01-01'; $identityId='2023-01-31'; $grantId='2022-04-01' }
$attempted = @{}
function Invoke-ProbeArm($Method, $Id, $Body) {
    if (!$versions.ContainsKey($Id)) { throw '폐기용 대상이 아닙니다.' }
    $url = "https://management.azure.com${Id}?api-version=$($versions[$Id])"
    $params = @('rest','--method',$Method,'--url',$url)
    if ($Method -eq 'delete') { $null = Invoke-AzCli @params --subscription $sub -o none; return }
    if (!$Body) { return Read-Azure @params }
    if ($Method -eq 'put') {
        $params += '--headers','If-None-Match=*'
        $attempted[$Id] = $true
    }
    # Pass JSON as a file to preserve quotes through Windows az.cmd.
    $path = Join-Path $PWD "$nonce.json"
    $file = [IO.File]::Open($path, 'CreateNew', 'Write', 'None')
    try {
        try {
            $bytes = [Text.Encoding]::UTF8.GetBytes(($Body | ConvertTo-Json -Depth 20 -Compress))
            $file.Write($bytes, 0, $bytes.Length)
        } finally { $file.Dispose() }
        $null = Invoke-AzCli @params --body "@$path" --subscription $sub -o none
    } finally { Remove-Item -LiteralPath $path -Force }
}
function Read-Owned($Id) {
    $resource = Invoke-ProbeArm get $Id
    if ($resource.id -ne $Id -or $resource.tags.'appmgr-disposable' -cne $name -or
        $resource.tags.'appmgr-install-run' -cne $nonce) { throw "폐기용 리소스 소유권 불일치: $Id" }
    return $resource
}
function Wait-Probe($Id, $Revision) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $resource = Read-Owned $Id
        $p = $resource.properties
        if ($p.provisioningState -in 'Failed','Canceled') { throw "폐기용 리소스 생성 실패: $Id" }
        if ($p.provisioningState -eq 'Succeeded' -and (!$Revision -or
            ($p.latestRevisionName -eq $Revision -and $p.latestReadyRevisionName -eq $Revision))) {
            if ($p.environmentId -ne $environment) { throw '폐기용 ACA 환경 불일치' }
            return
        }
        Wait-VerifyPoll $clock $poll $Id
    } while ($true)
}
function Read-Grant {
    $list = Read-Azure role assignment list --scope $appId --fill-principal-name false
    if ($list -isnot [array]) { throw '폐기용 역할 할당 조회 실패' }
    foreach ($grant in $list) {
        if ($grant.id -ne $grantId) { throw '폐기용 ACA에 다른 역할 할당이 있습니다.' }
        if ($grant.scope -ne $appId -or $grant.principalId -ne $principal -or $grant.roleDefinitionId -ne $writer.id) {
            throw '폐기용 역할 소유권 불일치'
        }
        $grant
    }
}
function Remove-Probe($Id) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    if ($Id -eq $grantId) {
        if (!(Read-Grant)) { return }
    } else {
        $null = Read-Owned $Id
        if ($Id -eq $appId -and (Read-Grant)) { throw '역할 할당이 남아 있습니다.' }
    }
    Invoke-ProbeArm delete $Id
    do {
        if ($Id -eq $grantId) {
            if (!(Read-Grant)) { return }
        } elseif ((Read-Resources $apps).id -notcontains $Id) { return }
        Wait-VerifyPoll $clock $poll "삭제 $Id"
    } while ($true)
}

$registryConfig = @(@{ server=$registry; identity=$PullIdentityId })
$size = @{ cpu=0.25; memory='0.5Gi' }
$template = @{
    revisionSuffix='prod'; scale=@{ minReplicas=1; maxReplicas=1 }
    containers=@(@{ name=$name; image=$BootstrapImage; resources=$size })
}
$configuration = @{
    activeRevisionsMode='Multiple'; registries=$registryConfig
    ingress=@{
        external=$false; allowInsecure=$false; targetPort=8080
        traffic=@(@{ revisionName="$name--prod"; label='prod'; weight=100 })
    }
}
try {
    Invoke-ProbeArm put $identityId @{ location=$cfg.LOCATION; tags=$tags }
    $mi = (Read-Owned $identityId).properties
    $principal = $mi.principalId
    Assert-Field $principal $guidPattern 'probe principal'
    Assert-Field $mi.clientId $guidPattern 'probe client'
    Invoke-ProbeArm put $appId @{
        location=$cfg.LOCATION; tags=$tags
        identity=@{ type='UserAssigned'; userAssignedIdentities=@{ $PullIdentityId=@{} } }
        properties=@{ environmentId=$environment; configuration=$configuration; template=$template }
    }
    Wait-Probe $appId "$name--prod"
    $template.revisionSuffix = 'stage'
    Invoke-ProbeArm patch $appId @{ properties=@{ template=$template } }
    Wait-Probe $appId "$name--stage"
    $configuration.ingress.traffic += @{ revisionName="$name--stage"; label='stage'; weight=0 }
    Invoke-ProbeArm patch $appId @{ properties=@{ configuration=$configuration } }
    Wait-Probe $appId "$name--stage"
    Invoke-ProbeArm put $grantId @{
        properties=@{ roleDefinitionId=$writer.id; principalId=$principal; principalType='ServicePrincipal' }
    }
    $grantClock = [Diagnostics.Stopwatch]::StartNew()
    Invoke-ProbeArm put $jobId @{
        location=$cfg.LOCATION; tags=$tags
        identity=@{ type='UserAssigned'; userAssignedIdentities=@{ $PullIdentityId=@{}; $identityId=@{} } }
        properties=@{
            environmentId=$environment
            configuration=@{
                triggerType='Manual'; replicaTimeout=420; replicaRetryLimit=0; registries=$registryConfig
                manualTriggerConfig=@{ parallelism=1; replicaCompletionCount=1 }
            }
            template=@{ containers=@(@{
                name='probe'; image=$WorkerImage; resources=$size
                command=@('node'); args=@('preflight.mjs',$appId,'--apply-disposable',$appId)
                env=@(@{ name='AZURE_CLIENT_ID'; value=$mi.clientId })
            }) }
        }
    }
    Wait-Probe $jobId
    # Allow RBAC propagation before the one and only Job execution.
    if ($grantClock.Elapsed.TotalSeconds -lt 60) { Start-Sleep -Seconds (60 - $grantClock.Elapsed.TotalSeconds) }
    if (!(Read-Grant)) { throw '폐기용 역할 할당 미확인' }
    $null = Read-Owned $appId
    $jobArgs = @('-g',$apps,'-n',$jobName)
    $execution = Read-Azure containerapp job start @jobArgs
    Assert-Field $execution.name "$jobName-[a-z0-9-]+" 'Job execution'
    $executionId = "$jobId/executions/$($execution.name)"
    if ($execution.id -ne $executionId) { throw 'Job 실행 ID 불일치' }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $run = Read-Azure containerapp job execution show @jobArgs --job-execution-name $execution.name
        if ($run.id -ne $executionId -or $run.properties.status -notin 'Running','Processing','Pending','Succeeded') {
            throw '폐기용 Job 실행 실패 또는 대상 불일치'
        }
        if ($run.properties.status -eq 'Succeeded') { break }
        Wait-VerifyPoll $clock $poll '폐기용 Job'
    } while ($true)
    $logs = Invoke-AzCli containerapp job logs show @jobArgs --subscription $sub --execution $execution.name --container probe --format json --tail 100
    $verified = $false
    foreach ($line in $logs) {
        if (!$line) { continue }
        $message = (Read-VerifyJson $line).Log
        if ($message -is [string] -and $message -cmatch '^(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z )?TAGS_OK\z') {
            $verified = $true
        }
    }
    if (!$verified) { throw '폐기용 Job에서 TAGS_OK를 확인하지 못했습니다.' }
} finally {
    $failed = @()
    foreach ($id in $jobId,$grantId,$appId,$identityId) {
        if (!$attempted[$id]) { continue }
        try { Remove-Probe $id } catch { $failed += $id }
    }
    if ($failed.Count) { throw "폐기용 리소스 정리 미확인: $($failed -join ', ')" }
}
Assert-SingleWriter
[pscustomobject]@{ AcaTagsVerified=$true; SingleWriterVerified=$true }
