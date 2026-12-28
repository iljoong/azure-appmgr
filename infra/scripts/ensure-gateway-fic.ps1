[CmdletBinding()]
param(
    [Parameter(Mandatory)][guid]$TenantId,
    [Parameter(Mandatory)][guid]$AppClientId,
    [Parameter(Mandatory)][guid]$GatewayPrincipalId,
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]{2,119}$')][string]$Name,
    [switch]$Apply
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$tenant = az account show --query tenantId -o tsv --only-show-errors
if ($LASTEXITCODE -ne 0 -or $tenant -ne $TenantId.ToString()) { throw 'Unexpected Azure tenant.' }
$app = az ad app show --id $AppClientId --query '{id:id,appId:appId}' -o json --only-show-errors | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$app -or !$app.id -or $app.appId -ne $AppClientId.ToString()) {
    throw 'Cannot verify the Gateway app registration.'
}

$trust = @{
    name = $Name
    issuer = "https://login.microsoftonline.com/$TenantId/v2.0"
    subject = $GatewayPrincipalId.ToString()
    audiences = @('api://AzureADTokenExchange')
}

function Test-GatewayTrust {
    $json = az ad app federated-credential list --id $app.id -o json --only-show-errors
    if ($LASTEXITCODE -ne 0 -or !$json) { throw 'Cannot read federated credentials.' }
    $records = $json | ConvertFrom-Json -NoEnumerate
    if ($records -isnot [array]) { throw 'Invalid federated credential response.' }
    $found = $false
    foreach ($record in $records) {
        $samePair = $record.issuer -eq $trust.issuer -and $record.subject -eq $trust.subject
        if ($record.name -ne $Name -and !$samePair) { continue }
        if ($record.name -cne $Name -or $record.issuer -cne $trust.issuer -or
            $record.subject -cne $trust.subject -or $record.audiences.Count -ne 1 -or
            $record.audiences[0] -cne $trust.audiences[0]) {
            throw 'Conflicting federated credential. No existing trust will be overwritten.'
        }
        $found = $true
    }
    return $found
}

if (Test-GatewayTrust) { return 'unchanged' }
if (!$Apply) { return 'missing' }

$file = New-TemporaryFile
try {
    $trust | ConvertTo-Json -Compress | Set-Content -LiteralPath $file.FullName -Encoding utf8NoBOM
    az ad app federated-credential create --id $app.id --parameters "@$($file.FullName)" -o none --only-show-errors
    if ($LASTEXITCODE -ne 0) { throw 'Failed to create federated credential.' }
} finally {
    Remove-Item -LiteralPath $file.FullName
}
if (!(Test-GatewayTrust)) { throw 'Creation not confirmed. Recheck after propagation before deploying.' }
'created'
