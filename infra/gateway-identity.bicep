targetScope = 'resourceGroup'

@minLength(1)
@maxLength(30)
param prefix string
param location string
param registryName string
param registryResourceGroup string = resourceGroup().name
param gatewayAppName string
param vaultName string = ''

@allowed(['rbac', 'abac'])
param registryPermissionMode string

resource gatewayIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: '${prefix}-gateway-mi'
  location: location
}

module pullRole 'acr-pull-role.bicep' = {
  name: '${prefix}-gateway-acr-pull-role'
  scope: resourceGroup(registryResourceGroup)
  params: {
    registryName: registryName
    appName: gatewayAppName
    principalId: gatewayIdentity.properties.principalId
    registryPermissionMode: registryPermissionMode
  }
}

resource vault 'Microsoft.KeyVault/vaults@2024-11-01' existing = if (!empty(vaultName)) {
  name: vaultName
}

var secretsUserRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')

resource secretsUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(vaultName)) {
  name: guid(vault!.id, gatewayIdentity.id, secretsUserRoleId)
  scope: vault!
  properties: {
    principalId: gatewayIdentity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: secretsUserRoleId
  }
}

output gatewayIdentityId string = gatewayIdentity.id
output gatewayIdentityClientId string = gatewayIdentity.properties.clientId
output gatewayPrincipalId string = gatewayIdentity.properties.principalId
