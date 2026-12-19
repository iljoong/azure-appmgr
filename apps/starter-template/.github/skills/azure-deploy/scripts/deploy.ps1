param(
    [string]$Tag,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$RepositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')).Path
$ConfigTool = Join-Path $RepositoryRoot 'scripts\app-config.mjs'

function Get-Config([string]$Path) {
    $value = node $ConfigTool get $Path
    if ($LASTEXITCODE -ne 0) { throw "Failed to read $Path from app.config.json." }
    if ($null -eq $value) { return '' }
    return ([string]$value).Trim()
}

node $ConfigTool validate
if ($LASTEXITCODE -ne 0) { throw 'app.config.json validation failed.' }

$AppName = Get-Config 'app'
$ResourceGroup = Get-Config 'deploy.resourceGroup'
$EnvironmentName = Get-Config 'deploy.environmentName'
$EnvironmentResourceGroup = Get-Config 'deploy.environmentResourceGroup'
if (-not $EnvironmentResourceGroup) { $EnvironmentResourceGroup = $ResourceGroup }
$RegistryName = Get-Config 'deploy.registryName'
$PullIdentityId = Get-Config 'deploy.pullIdentityId'
$PullIdentityResourceGroup = Get-Config 'deploy.pullIdentityResourceGroup'
$WorkloadProfileName = Get-Config 'deploy.workloadProfileName'
$Fqdn = Get-Config 'deploy.fqdn'

$missing = @()
if (-not $ResourceGroup) { $missing += 'resourceGroup' }
if (-not $EnvironmentName) { $missing += 'environmentName' }
if (-not $RegistryName) { $missing += 'registryName' }
if (-not $PullIdentityId) { $missing += 'pullIdentityId' }
if ($missing) { throw "Missing deploy settings in app.config.json: $($missing -join ', ')" }
if (-not $PullIdentityResourceGroup) { $PullIdentityResourceGroup = $ResourceGroup }
if (-not $Tag) { $Tag = "$AppName-" + [DateTime]::UtcNow.ToString('yyyyMMddHHmmssfff') }

if ($PullIdentityId -notmatch '^/subscriptions/') {
    $PullIdentityId = az identity show --name $PullIdentityId --resource-group $PullIdentityResourceGroup --query id -o tsv
    if ($LASTEXITCODE -ne 0 -or -not $PullIdentityId) { throw 'Managed Identity lookup failed.' }
}

$Location = az containerapp env show --name $EnvironmentName --resource-group $EnvironmentResourceGroup --query location -o tsv
if ($LASTEXITCODE -ne 0 -or -not $Location) { throw 'ACA environment lookup failed.' }
$RegistryResourceGroup = az acr show --name $RegistryName --query resourceGroup -o tsv
if ($LASTEXITCODE -ne 0 -or -not $RegistryResourceGroup) { throw 'ACR lookup failed.' }

if (-not $Force) {
    # Windows PowerShell 5.1 turns native stderr into a terminating error under 'Stop', even with 2>$null.
    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $existingFqdn = az containerapp show --name $AppName --resource-group $ResourceGroup --query properties.configuration.ingress.fqdn -o tsv 2>$null
    } finally {
        $ErrorActionPreference = $previousPreference
    }
    if ($LASTEXITCODE -eq 0) {
        $existingFqdn = ([string]$existingFqdn).Trim()
        if (-not $Fqdn) {
            throw "Container App '$AppName' already exists and was not deployed from this project. Use -Force if it is yours."
        }
        if ($existingFqdn -ne $Fqdn) {
            throw "Container App '$AppName' already exists with FQDN '$existingFqdn' which does not match deploy.fqdn '$Fqdn'. Use -Force if it is yours."
        }
    }
    $global:LASTEXITCODE = 0
}

az acr build --registry $RegistryName --image "${AppName}:$Tag" --file Dockerfile --target runtime --platform linux $RepositoryRoot
if ($LASTEXITCODE -ne 0) { throw 'ACR build failed.' }
$Digest = az acr repository show --name $RegistryName --image "${AppName}:$Tag" --query digest -o tsv
if ($LASTEXITCODE -ne 0 -or $Digest -notmatch '^sha256:[a-f0-9]{64}$') { throw 'Image digest lookup failed.' }

$Fqdn = az deployment group create --resource-group $ResourceGroup --mode Incremental `
    --template-file (Join-Path $PSScriptRoot '..\assets\app.bicep') `
    --parameters "appName=$AppName" "environmentName=$EnvironmentName" "location=$Location" `
        "environmentResourceGroup=$EnvironmentResourceGroup" `
        "registryName=$RegistryName" "registryResourceGroup=$RegistryResourceGroup" `
        "pullIdentityId=$PullIdentityId" "imageDigest=$Digest" "workloadProfileName=$WorkloadProfileName" `
    --query properties.outputs.fqdn.value -o tsv
if ($LASTEXITCODE -ne 0 -or -not $Fqdn) { throw 'Container App deployment failed.' }
$Fqdn = ([string]$Fqdn).Trim()

# JSON is written by node so formatting is identical on Windows PowerShell 5.1 and PowerShell 7.
node $ConfigTool set deploy.fqdn $Fqdn
if ($LASTEXITCODE -ne 0) { throw 'Failed to write deploy.fqdn to app.config.json.' }

Write-Host "Deployed: https://$Fqdn"
Write-Host "Next: gwctl apps set $AppName --static-upstream https://$Fqdn --dry-run"
Write-Host 'Without gwctl, update staticUpstream on /gw/dev.'
