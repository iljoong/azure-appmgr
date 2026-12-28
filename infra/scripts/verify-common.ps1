#requires -Version 7.0
# Dot-sourced by the four operator verification scripts.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

function Get-EnvironmentProfile([string]$Name) {
    $root = Join-Path $PSScriptRoot '..' 'environments'
    $index = Read-VerifyJson (Get-Content -LiteralPath (Join-Path $root 'index.json') -Raw)
    if ($index.environments -isnot [array]) { throw 'environments 배열이 필요합니다.' }
    $profiles = @{}
    foreach ($entry in $index.environments) {
        Assert-Field $entry.profile '[a-zA-Z0-9][a-zA-Z0-9_-]*' 'profile'
        $profiles.Add($entry.profile, $entry)
    }
    $target = $profiles[$Name]
    if (!$target -or $target.profile -cne $Name) { throw '등록된 프로필 이름을 정확히 지정하세요.' }
    $folder = Get-Item -LiteralPath (Join-Path $root $Name)
    if (!$folder.PSIsContainer -or $folder.Name -cne $Name) { throw '프로필 폴더 불일치' }
    $cfg = @{}
    foreach ($line in Get-Content -LiteralPath (Join-Path $folder.FullName '.env')) {
        if ($line -cmatch '^\s*(TENANT_ID|SUBSCRIPTION_ID|RESOURCE_GROUP|APPS_RESOURCE_GROUP|GATEWAY_APP_NAME|DEPLOYMENT_WORKER_JOB_NAME|ACR_NAME|ACA_ENV_NAME)\s*=(.*)$') {
            $cfg.Add($Matches[1], $Matches[2].Trim().Trim('"', "'"))
        }
    }
    $history = @{}
    foreach ($line in Get-Content -LiteralPath (Join-Path $folder.FullName 'deployments.md')) {
        if ($line -match '^## ' -and $line -ne '## 환경 정보') { break }
        if ($line -cmatch '^- (프로필|Tenant ID|Subscription ID|Resource Group|Gateway):\s*(.*)$') {
            $history.Add($Matches[1], $Matches[2].Trim())
        }
    }
    $fields = @{
        '프로필' = @($Name, $target.profile)
        'Tenant ID' = @($cfg.TENANT_ID, $target.tenantId)
        'Subscription ID' = @($cfg.SUBSCRIPTION_ID, $target.subscriptionId)
        'Resource Group' = @($cfg.RESOURCE_GROUP, $target.resourceGroup)
        'Gateway' = @($cfg.GATEWAY_APP_NAME, $target.gatewayAppName)
    }
    foreach ($key in $fields.Keys) {
        $value, $registered = $fields[$key]
        if (!$value -or $registered -isnot [string] -or $value -cne $registered -or $value -cne $history[$key]) {
            throw "프로필 등록 정보, .env 또는 배포 이력 불일치: $key"
        }
    }
    return $cfg
}

function Write-VerifyLog([string]$Message) {
    [Console]::Error.WriteLine("[{0:u}] [{1}] {2}", [DateTime]::UtcNow, $MyInvocation.ScriptName.Split([IO.Path]::DirectorySeparatorChar)[-1], $Message)
}

function Invoke-Checked($Command, [string[]]$Arguments) {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command 실행 실패 (exit $LASTEXITCODE)" }
}

function Invoke-AzCli {
    Invoke-Checked az ($args + '--only-show-errors')
}

function Read-VerifyJson([string[]]$Lines) {
    if (!($Lines -join '').Trim()) { throw 'JSON 결과가 없습니다.' }
    ConvertFrom-Json -InputObject ($Lines -join "`n") -AsHashtable -NoEnumerate
}

function Assert-Field($Value, [string]$Pattern, [string]$Label) {
    if ($Value -isnot [string] -or $Value -cnotmatch "\A(?:$Pattern)\z") { throw "$Label 값이 유효하지 않습니다." }
}

$guidPattern = '[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}'
$groupPattern = '[a-zA-Z0-9_][a-zA-Z0-9_.()-]*'
$hostPattern = '[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+'
$digestPattern = 'sha256:[a-f0-9]{64}'
$runPattern = '[A-Za-z0-9][A-Za-z0-9-]*'

function Assert-AppId($App) {
    Assert-Field $App '(?!.*--)[a-z][a-z0-9-]{0,28}[a-z0-9]' '앱 ID'
    if ($App -in 'auth','dev','gw','api','app','healthz') { throw '예약된 앱 ID입니다.' }
}

function Get-PollSettings([int]$DefaultTimeout) {
    $timeout = $env:VERIFY_TIMEOUT_SECONDS ? $env:VERIFY_TIMEOUT_SECONDS : "$DefaultTimeout"
    $interval = $env:VERIFY_POLL_INTERVAL_SECONDS ? $env:VERIFY_POLL_INTERVAL_SECONDS : '10'
    Assert-Field $timeout '[1-9][0-9]{0,4}' '폴링 제한(초)'
    Assert-Field $interval '[1-9][0-9]{0,2}' '폴링 간격(초)'
    @{ Timeout = [int]$timeout; Interval = [int]$interval }
}

function Wait-VerifyPoll($Clock, $Settings, $Label) {
    $left = $Settings.Timeout * 1000 - $Clock.ElapsedMilliseconds
    if ($left -le 0) { throw "$Label 확인 시간 초과. Azure 작업은 취소되지 않았습니다." }
    Start-Sleep -Milliseconds ([int][Math]::Min([long]($Settings.Interval * 1000), $left))
}

function Assert-AcaApp($Observed, $Id, $Revision, $Image, $App) {
    $p = $Observed.properties
    $ingress = $p.configuration.ingress
    $containers = $p.template.containers
    foreach ($route in $ingress.traffic) {
        if (($route.weight -isnot [long] -and $route.weight -isnot [int]) -or $route.weight -lt 0 -or $route.weight -gt 100) {
            throw '트래픽 가중치가 유효하지 않습니다.'
        }
    }
    $routes = @($ingress.traffic | Where-Object { $_.weight -gt 0 })
    if ($Observed.id -isnot [string] -or $Observed.id -ine $Id -or !$Revision.Equals($p.latestRevisionName) -or !$Revision.Equals($p.latestReadyRevisionName) -or
        $ingress.external -isnot [bool] -or $ingress.external -ne $false -or
        $ingress.traffic -isnot [array] -or $routes.Count -ne 1 -or $routes[0].weight -ne 100 -or
        (!(($routes[0].latestRevision -is [bool]) -and $routes[0].latestRevision) -and !$Revision.Equals($routes[0].revisionName)) -or
        $containers -isnot [array] -or $containers.Count -ne 1 -or !$App.Equals($containers[0].name) -or !$Image.Equals($containers[0].image)) {
        throw 'ACA 앱 ID, 내부 ingress, 트래픽 또는 이미지 digest가 예상과 다릅니다.'
    }
}
