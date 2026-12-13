#requires -Version 7.0
<#
.SYNOPSIS
운영자 전용: -Apply로 Blob 파일명을 전용 ACR Task에 전달하고 검증된 digest를 JSON으로 출력합니다.
#>
[CmdletBinding()]
param([Parameter(Position=0,Mandatory)][string]$App, [Parameter(Position=1,Mandatory)][string]$Blob, [switch]$Apply)
. (Join-Path $PSScriptRoot 'verify-common.ps1')
if (!$Apply) { throw '빌드에는 -Apply가 필요합니다.' }
$sub = $env:AZURE_SUBSCRIPTION_ID
$registry = $env:ACR_NAME
$task = $env:ACR_TASK_NAME ? $env:ACR_TASK_NAME : 'build-private-blob'
Assert-AppId $App
Assert-Field $Blob '[a-zA-Z0-9][a-zA-Z0-9._-]*\.tar\.gz' 'Blob 파일명'
Assert-Field $sub $guidPattern 'AZURE_SUBSCRIPTION_ID'
Assert-Field $registry '[a-zA-Z0-9]{5,50}' 'ACR_NAME'
Assert-Field $env:STORAGE_ACCOUNT '[a-z0-9]{3,24}' 'STORAGE_ACCOUNT'
Assert-Field $task '[a-zA-Z0-9][a-zA-Z0-9_-]*' 'ACR_TASK_NAME'
$poll = Get-PollSettings 1800
$sourceUrl = "https://$($env:STORAGE_ACCOUNT).blob.core.windows.net/upload/$Blob"
$acr = Read-VerifyJson (Invoke-AzCli acr show --name $registry --subscription $sub -o json)
Assert-Field $acr.resourceGroup $groupPattern 'ACR 리소스 그룹'
Assert-Field $acr.loginServer $hostPattern 'ACR 로그인 서버'
$target = @('--registry', $registry, '--resource-group', $acr.resourceGroup, '--subscription', $sub)
$info = Read-VerifyJson (Invoke-AzCli acr task show @target --name $task -o json)
if (!'Enabled'.Equals($info.status) -or $info.identity.type -isnot [string] -or ($info.identity.type -split ',\s*') -cnotcontains 'SystemAssigned' -and
    ($info.identity.type -split ',\s*') -cnotcontains 'UserAssigned') { throw '활성 상태이며 관리 ID가 연결된 전용 ACR Task가 필요합니다.' }
$id = "/subscriptions/$sub/resourceGroups/$($acr.resourceGroup)/providers/Microsoft.ContainerRegistry/registries/$registry"
$request = @{ type = 'TaskRunRequest'; taskId = "$id/tasks/$task"; overrideTaskStepProperties = @{ values = @(
    @{ name = 'blob_url'; value = $sourceUrl; isSecret = $false }, @{ name = 'image_name'; value = $App; isSecret = $false }
) } }
# @file keeps JSON quoting intact through the Windows Azure CLI launcher.
$file = Join-Path $PWD "verify-task-$([guid]::NewGuid()).json"
try {
    $request | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $file -Encoding utf8NoBOM
    $run = Invoke-AzCli rest --method post --url "$id/scheduleRun?api-version=2025-03-01-preview" `
        --subscription $sub --body "@$file" --query properties.runId -o tsv
} catch { throw "ACR 실행 요청 결과를 확인할 수 없습니다. 중복 실행 전에 ACR 기록을 확인하세요. $_" }
finally { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file } }
if ($run -isnot [string] -or $run -cnotmatch "\A$runPattern\z") { throw 'ACR 실행 ID를 확인할 수 없습니다. 중복 실행 전에 ACR 기록을 확인하세요.' }
$clock = [Diagnostics.Stopwatch]::StartNew()
while ($true) {
    $result = Read-VerifyJson (Invoke-AzCli acr task show-run @target --run-id $run -o json)
    if (!$run.Equals($result.runId) -or $result.status -isnot [string] -or !$result.status) { throw "ACR run $run 상태를 확인할 수 없습니다." }
    Write-VerifyLog "ACR run ${run}: $($result.status) ($([int]$clock.Elapsed.TotalSeconds)/$($poll.Timeout)초)"
    if ($result.status -ceq 'Succeeded') { break }
    if ($result.status -cin 'Failed','Canceled','Cancelled','Error','Timeout','TimedOut') { throw "ACR run $run 실패($($result.status))." }
    Wait-VerifyPoll $clock $poll "ACR run $run"
}
$images = @($result.outputImages | Where-Object { $acr.loginServer.Equals($_.registry) -and $App.Equals($_.repository) -and $run.Equals($_.tag) })
if ($images.Count -ne 1) { throw "ACR run $run 의 실행별 이미지를 확인할 수 없습니다." }
$digest = $images[0].digest
Assert-Field $digest $digestPattern 'digest'
$published = Invoke-AzCli acr repository show --name $registry --subscription $sub --image "${App}:$run" --query digest -o tsv
if ($published -isnot [string] -or $published -cne $digest) { throw '실행 결과와 게시된 이미지 digest가 일치하지 않습니다.' }
@{ app=$App; runId=$run; sourceUrl=$sourceUrl; subscriptionId=$sub; registryName=$registry
   registryResourceGroup=$acr.resourceGroup; loginServer=$acr.loginServer; digest=$digest } | ConvertTo-Json
