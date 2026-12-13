#requires -Version 7.0
<#
.SYNOPSIS
운영자 전용: 신규 내부 앱의 what-if를 확인합니다. 적용에는 환경별 조건부 생성 검증과 -Apply -ConditionalCreateVerified가 필요합니다.
#>
[CmdletBinding()]
param([Parameter(Position=0,Mandatory)][string]$BuildFile, [switch]$Apply, [switch]$ConditionalCreateVerified)
. (Join-Path $PSScriptRoot 'verify-common.ps1')
$poll = Get-PollSettings 480
$build = Read-VerifyJson (Get-Content -Raw -LiteralPath $BuildFile)
$app = $build.app
$sub = $build.subscriptionId
Assert-AppId $app
Assert-Field $sub $guidPattern '구독'
Assert-Field $build.registryResourceGroup $groupPattern 'ACR 리소스 그룹'
Assert-Field $build.registryName '[a-zA-Z0-9]{5,50}' 'ACR'
Assert-Field $build.loginServer $hostPattern '로그인 서버'
Assert-Field $build.digest $digestPattern 'digest'
Assert-Field $build.runId $runPattern 'run ID'
$group = $env:ACA_RESOURCE_GROUP
$environment = $env:ACA_ENVIRONMENT
Assert-Field $group $groupPattern 'ACA_RESOURCE_GROUP'
Assert-Field $environment $runPattern 'ACA_ENVIRONMENT'
Assert-Field $env:APP_PULL_IDENTITY_ID "/subscriptions/$guidPattern/resourceGroups/$groupPattern/providers/Microsoft\.ManagedIdentity/userAssignedIdentities/[a-zA-Z0-9_-]+" 'APP_PULL_IDENTITY_ID'
$target = @('--subscription', $sub, '--resource-group', $group)
$apps = Read-VerifyJson (Invoke-AzCli containerapp list @target -o json)
if ($apps -isnot [array] -or @($apps | Where-Object { $_.name -isnot [string] -or !$_.name -or $_.name -ieq $app }).Count) {
    throw '기존 Container App을 덮어쓰지 않습니다. 새 검증 앱 ID를 사용하세요.'
}
$envInfo = Read-VerifyJson (Invoke-AzCli containerapp env show @target --name $environment -o json)
Assert-Field $envInfo.location '[A-Za-z0-9-]+' 'ACA 위치'
$shortRun = $build.runId.Replace('-', '').ToLowerInvariant()
$suffix = 'verify-' + $shortRun.Substring(0, [Math]::Min(16, $shortRun.Length))
$revision = "$app--$suffix"
$image = "$($build.loginServer)/$app@$($build.digest)"
$id = "/subscriptions/$sub/resourceGroups/$group/providers/Microsoft.App/containerApps/$app"
$deployment = @('--name', "$app-$suffix") + $target + @('--mode', 'Incremental', '--template-file',
    (Join-Path $PSScriptRoot '../app.bicep'), '--parameters', "appName=$app", "environmentName=$environment",
    "location=$($envInfo.location)", "registryName=$($build.registryName)", "registryResourceGroup=$($build.registryResourceGroup)",
    "pullIdentityId=$env:APP_PULL_IDENTITY_ID", "imageDigest=$($build.digest)", "workloadProfileName=$env:ACA_WORKLOAD_PROFILE", "revisionSuffix=$suffix")
$preview = Read-VerifyJson (Invoke-AzCli deployment group what-if @deployment --no-pretty-print --result-format FullResourcePayloads -o json)
$changes = $preview.changes ?? $preview.properties.changes
$changed = @($changes | Where-Object { $_.changeType -cnotin 'Ignore','NoChange' })
Write-VerifyLog ("ACA what-if: " + (($changed | ForEach-Object { "$($_.changeType) $($_.resourceId)" }) -join '; '))
if (!'Succeeded'.Equals($preview.status) -or $changes -isnot [array] -or $changed.Count -ne 1 -or
    !'Create'.Equals($changed[0].changeType) -or $changed[0].resourceId -isnot [string] -or $changed[0].resourceId -ine $id) {
    throw 'what-if에서 지정한 테스트 앱 생성 외의 변경이 감지됐거나 결과를 확인할 수 없습니다.'
}
if (!$Apply) { return }
if (!$ConditionalCreateVerified) { throw '조건부 생성 보장이 확인되지 않았습니다. -ConditionalCreateVerified 없이는 적용하지 않습니다.' }
$apiVersion = '2025-01-01'
$after = $changed[0].after
$environmentId = "/subscriptions/$sub/resourceGroups/$group/providers/Microsoft.App/managedEnvironments/$environment"
$p = $after.properties
$containers = $p.template.containers
$identities = $after.identity.userAssignedIdentities
$registries = $p.configuration.registries
$ingress = $p.configuration.ingress
if (($after.apiVersion -and $after.apiVersion -cne $apiVersion) -or
    !$envInfo.location.Equals($after.location) -or $p.environmentId -isnot [string] -or $p.environmentId -ine $environmentId -or
    !'UserAssigned'.Equals($after.identity.type) -or $identities -isnot [System.Collections.IDictionary] -or
    $identities.Count -ne 1 -or $identities.Keys -notcontains $env:APP_PULL_IDENTITY_ID -or
    $registries -isnot [array] -or $registries.Count -ne 1 -or !$build.loginServer.Equals($registries[0].server) -or
    $registries[0].identity -isnot [string] -or $registries[0].identity -ine $env:APP_PULL_IDENTITY_ID -or
    $ingress.external -isnot [bool] -or $ingress.external -or !$suffix.Equals($p.template.revisionSuffix) -or
    $containers -isnot [array] -or $containers.Count -ne 1 -or !$app.Equals($containers[0].name) -or !$image.Equals($containers[0].image)) {
    throw 'what-if에서 실제 생성 본문(환경, ID, 내부 ingress, 리비전, 이미지)을 확인하지 못했습니다. PUT하지 않습니다.'
}
# Use the resolved resource from the Bicep preview, not a second hand-maintained template.
$body = @{ location=$after.location; identity=$after.identity; properties=$p } | ConvertTo-Json -Depth 100 -Compress
$attemptPath = (Get-Item -LiteralPath $BuildFile).FullName + '.aca-create-attempt'
if (Test-Path -LiteralPath $attemptPath) { throw "이미 생성 시도가 기록되었습니다: $attemptPath. 재실행 금지." }
$arm = 'https://management.azure.com'
$accessToken = Invoke-AzCli account get-access-token --subscription $sub --resource "$arm/" --query accessToken -o tsv
if ($accessToken -isnot [string] -or !$accessToken.Trim()) { throw 'ARM 액세스 토큰을 확인하지 못했습니다.' }
$token = ConvertTo-SecureString -String $accessToken -AsPlainText -Force
Remove-Variable accessToken
$reason = '시도 기록을 만들 수 없습니다.'
try {
    # Keep the receipt even after a crash. CreateNew prevents two uses of the same handoff.
    $receipt = [IO.File]::Open($attemptPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes("$([DateTime]::UtcNow.ToString('o')) $id $revision $image")
        $receipt.Write($bytes, 0, $bytes.Length)
        $receipt.Flush($true)
    } finally { $receipt.Dispose() }
    $reason = '응답을 확인하지 못했습니다.'
    $response = Invoke-WebRequest -Method Put -Uri "$arm${id}?api-version=$apiVersion" -Authentication Bearer -Token $token `
        -Headers @{ 'If-None-Match' = '*' } -ContentType 'application/json; charset=utf-8' -Body $body `
        -MaximumRetryCount 0 -MaximumRedirection 0 -TimeoutSec 120 -SkipHttpErrorCheck
    $reason = "HTTP $($response.StatusCode)"
    if ($response.StatusCode -ne 201) { throw $reason }
    $reason = '201 응답의 대상이 불명확합니다.'
    $created = Read-VerifyJson $response.Content
    if ($created.id -isnot [string] -or $created.id -ine $id) { throw '생성 응답의 대상이 불명확합니다.' }
} catch {
    throw "조건부 생성 거부 또는 결과 불명: 재실행 금지. Azure Activity Log와 $id 상태를 대조하세요. ($reason)"
} finally {
    $token.Dispose()
}
Write-VerifyLog "조건부 생성 접수(201): $id. 이후 확인에 실패해도 PUT을 재실행하지 마세요."
$clock = [Diagnostics.Stopwatch]::StartNew()
while ($true) {
    $revisions = Read-VerifyJson (Invoke-AzCli containerapp revision list @target --name $app --all -o json)
    if ($revisions -isnot [array]) { throw 'ACA 리비전 목록을 확인할 수 없습니다.' }
    $candidate = $revisions | Where-Object { $revision.Equals($_.name) } | Select-Object -First 1
    $p = $candidate.properties
    Write-VerifyLog "ACA 리비전 ${revision}: health=$($p.healthState), provisioning=$($p.provisioningState), running=$($p.runningState), active=$($p.active)"
    if ($p.active -is [bool] -and $p.active -and 'Healthy'.Equals($p.healthState) -and
        'Provisioned'.Equals($p.provisioningState) -and $p.runningState -cin 'Running','RunningAtMaxScale') { break }
    if ($p.provisioningState -cin 'Failed','ProvisioningFailed' -or $p.runningState -cin 'Failed','ActivationFailed') {
        throw "ACA 후보 리비전 $revision 준비 실패. Gateway 연결은 변경하지 않았습니다."
    }
    Wait-VerifyPoll $clock $poll "ACA 후보 리비전 $revision"
}
$observed = Read-VerifyJson (Invoke-AzCli containerapp show @target --name $app -o json)
Assert-AcaApp $observed $id $revision $image $app
$fqdn = $observed.properties.configuration.ingress.fqdn
Assert-Field $fqdn $hostPattern 'ACA FQDN'
$build.resourceGroup = $group
$build.appResourceId = $id
$build.revision = $revision
$build.fqdn = $fqdn
$build.image = $image
$build | ConvertTo-Json -Depth 10
