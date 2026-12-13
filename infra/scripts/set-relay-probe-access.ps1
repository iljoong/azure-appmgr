#requires -Version 7.0
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$ResourceGroup,
    [Parameter(Mandatory)][string]$StorageAccount,
    [Parameter(Mandatory)][string]$GatewayIdentity,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{12}$')][string]$ProbeId
)
. "$PSScriptRoot\verify-common.ps1"
Assert-Field $ProbeId '[0-9a-f]{12}' 'probe ID'
$principal = Invoke-AzCli identity show -g $ResourceGroup -n $GatewayIdentity --query principalId -o tsv
Assert-Field $principal $guidPattern 'gateway principal ID'
$store = Invoke-AzCli storage account show -g $ResourceGroup -n $StorageAccount --query id -o tsv
foreach ($entry in @(
    @{ Path = "tableServices/default/tables/relay$ProbeId"; Role = 'Storage Table Data Contributor' }
    @{ Path = "queueServices/default/queues/relay-$ProbeId"; Role = 'Storage Queue Data Message Sender' }
)) {
    $scope = "$store/$($entry.Path)"
    Invoke-AzCli rest --method get --url "https://management.azure.com/${scope}?api-version=2024-01-01" -o none
    $roles = Invoke-AzCli role assignment list --assignee-object-id $principal --scope $scope --include-inherited -o json
    $existing = @((Read-VerifyJson $roles) | Where-Object { $_.roleDefinitionName -eq $entry.Role -and !$_.condition })
    if ($existing.Count) { Write-Output "Existing: $($entry.Role) on $scope"; continue }
    if ($PSCmdlet.ShouldProcess($scope, "Grant $($entry.Role) to $GatewayIdentity")) {
        $assignment = Invoke-AzCli role assignment create --assignee-object-id $principal --assignee-principal-type ServicePrincipal --role $entry.Role --scope $scope --query id -o tsv
        Write-Output "Created: $assignment"
    }
}
