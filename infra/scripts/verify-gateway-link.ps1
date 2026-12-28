#requires -Version 7.3
<#
.SYNOPSIS
운영자 전용: Gateway 연결을 미리 봅니다. -Apply는 대화형 승인 후 빈 staticUpstream만 연결합니다.
#>
[CmdletBinding()]
param(
    [Parameter(Position=0,Mandatory)][string]$AcaFile,
    [Parameter(Mandatory)][Alias('Profile')][string]$EnvironmentProfile,
    [switch]$Apply
)
. (Join-Path $PSScriptRoot 'verify-common.ps1')
Assert-Field $EnvironmentProfile '[a-zA-Z0-9][a-zA-Z0-9_-]*' 'profile'
$profileArgs = @('--profile', $EnvironmentProfile)
# gwctl's npm launcher must preserve the literal quotes in an HTTP ETag.
$PSNativeCommandArgumentPassing = $IsWindows ? 'Windows' : 'Standard'
$origin = $env:GATEWAY_ORIGIN -creplace '/\z',''
Assert-Field $origin "https://$hostPattern" 'GATEWAY_ORIGIN'
$d = Read-VerifyJson (Get-Content -Raw -LiteralPath $AcaFile)
$app = $d.app
Assert-AppId $app
Assert-Field $d.subscriptionId $guidPattern '구독'
Assert-Field $d.resourceGroup $groupPattern '리소스 그룹'
Assert-Field $d.fqdn $hostPattern 'FQDN'
Assert-Field $d.loginServer $hostPattern '로그인 서버'
Assert-Field $d.digest $digestPattern 'digest'
Assert-Field $d.revision "$app--verify-[a-z0-9]{1,16}" '리비전'
$id = "/subscriptions/$($d.subscriptionId)/resourceGroups/$($d.resourceGroup)/providers/Microsoft.App/containerApps/$app"
if (!$id.Equals($d.appResourceId) -or !"$($d.loginServer)/$app@$($d.digest)".Equals($d.image)) { throw 'ACA 검증 결과의 앱 또는 이미지가 유효하지 않습니다.' }
$observed = Read-VerifyJson (Invoke-AzCli containerapp show --subscription $d.subscriptionId --resource-group $d.resourceGroup --name $app -o json)
Assert-AcaApp $observed $id $d.revision $d.image $app
if (!$d.fqdn.Equals($observed.properties.configuration.ingress.fqdn)) { throw '현재 ACA 앱의 FQDN이 일치하지 않습니다.' }
$config = Read-VerifyJson (Invoke-Checked gwctl (@('apps','config',$app) + $profileArgs))
if (!$app.Equals($config.app) -or $config.gatewayUrl -isnot [string] -or ($config.gatewayUrl -creplace '/\z','') -cne $origin) { throw 'gwctl 프로필의 Gateway 주소 또는 앱 ID가 예상과 다릅니다.' }
$record = Read-VerifyJson (Invoke-Checked gwctl (@('apps','show',$app) + $profileArgs))
if (!$app.Equals($record.app) -or !'dev'.Equals($record.stage)) { throw '등록된 개발 앱만 검증 대상으로 사용할 수 있습니다.' }
if ($null -ne $record.staticUpstream -and $record.staticUpstream -isnot [string]) { throw '기존 staticUpstream을 확인할 수 없습니다.' }
$upstream = "https://$($d.fqdn)"
$current = $record.staticUpstream -creplace '/\z',''
if ($current -and $current -cne $upstream) { throw '기존 staticUpstream을 덮어쓰지 않습니다.' }
if (!$current) {
    Write-VerifyLog "staticUpstream 변경 미리 보기: $upstream"
    $setArgs = @('apps','set',$app,'--static-upstream',$upstream)
    $preview = Read-VerifyJson (Invoke-Checked gwctl ($setArgs + '--dry-run' + $profileArgs))
    if (!$app.Equals($preview.app) -or !$origin.Equals($preview.gatewayOrigin) -or !'PATCH'.Equals($preview.method) -or
        $preview.before -isnot [System.Collections.IDictionary] -or !$preview.before.Contains('staticUpstream') -or
        $null -ne $preview.before.staticUpstream -or $preview.body.Count -ne 1 -or $preview.body.staticUpstream -isnot [string] -or
        ($preview.body.staticUpstream -creplace '/\z','') -cne $upstream) { throw 'gwctl 미리 보기에서 예상과 다른 변경을 확인했습니다.' }
    if (!$Apply) { $preview | ConvertTo-Json -Depth 16; return }
    Assert-Field $preview.etag '(?:W/)?"[\x21\x23-\x7e]+"' '미리 보기의 ETag'
    Write-VerifyLog '승인 화면에서 Gateway와 before.staticUpstream이 null인지 다시 확인하세요.'
    Invoke-Checked gwctl ($setArgs + @('--if-match', $preview.etag) + $profileArgs) | Out-Null
    $record = Read-VerifyJson (Invoke-Checked gwctl (@('apps','show',$app) + $profileArgs))
}
if (!$app.Equals($record.app) -or !'dev'.Equals($record.stage) -or $record.staticUpstream -isnot [string] -or ($record.staticUpstream -creplace '/\z','') -cne $upstream) {
    throw 'Gateway에 연결된 주소를 확인하지 못했습니다.'
}
Write-VerifyLog '브라우저에서 검증 계정으로 로그인한 뒤 화면 및 JS·CSS를 확인하세요.'
"$origin/app/$app/"
