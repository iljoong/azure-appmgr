#Requires -Version 7.4
param(
    [Parameter(Mandatory)][guid]$SubscriptionId,
    [Parameter(Mandatory)][string]$AppsResourceGroup,
    [Parameter(Mandatory)][guid]$WorkerPrincipalId,
    [Parameter(Mandatory)][string]$ManagedApps
)
$ErrorActionPreference = 'Stop'
$group = "/subscriptions/$SubscriptionId/resourceGroups/$($AppsResourceGroup.Trim())"

# Match ARM guid(group.id, 'appmgr-app-remover') in apps-group.bicep (UUID v5).
$namespace = [guid]'11fb06fb-712d-4ddd-98c7-e71bbd588830'
$bytes = $namespace.ToByteArray($true) + [Text.Encoding]::UTF8.GetBytes("$group-appmgr-app-remover")
$hash = [Security.Cryptography.SHA1]::HashData([byte[]]$bytes)
$hash[6] = ($hash[6] -band 0x0f) -bor 0x50
$hash[8] = ($hash[8] -band 0x3f) -bor 0x80
$role = [guid]::new([byte[]]$hash[0..15], $true)
$roleId = "/subscriptions/$SubscriptionId/providers/Microsoft.Authorization/roleDefinitions/$role"

$ids = @{}
foreach ($app in $ManagedApps.Split(',').Trim()) {
    if ($app -cnotmatch '^[a-z](?![a-z0-9-]*--)[a-z0-9-]{0,29}[a-z0-9]$') { throw "Invalid app: $app" }
    $scope = "$group/providers/Microsoft.App/containerApps/$app"
    $json = az role assignment list --subscription $SubscriptionId --scope $scope `
        --fill-principal-name false --fill-role-definition-name false --only-show-errors -o json
    if ($LASTEXITCODE -ne 0 -or !$json) { throw "Cannot resolve assignments for $app" }
    $rows = ConvertFrom-Json -InputObject ($json -join "`n") -NoEnumerate
    if ($rows -isnot [array]) { throw "Cannot resolve assignments for $app" }
    $bindings = @($rows | Where-Object { $_.roleDefinitionId -eq $roleId })
    if (!$bindings.Count) { continue }
    $binding = $bindings[0]
    if ($bindings.Count -ne 1 -or $binding.scope -ne $scope -or
        $binding.principalId -ne $WorkerPrincipalId.ToString() -or $binding.condition -or
        $binding.name -notmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') {
        throw "Cannot resolve unique unconditional Worker assignment for $app"
    }
    $ids[$app] = $binding.name
}
ConvertTo-Json -InputObject $ids -Compress
