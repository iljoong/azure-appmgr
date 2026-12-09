targetScope = 'resourceGroup'

@minLength(1)
@maxLength(30)
param prefix string
param location string
param registryName string
param registryResourceGroup string = resourceGroup().name
@description('Container app (and ACR repository) names the identity may pull.')
param appNames array

@allowed(['rbac', 'abac'])
param registryPermissionMode string

resource pullIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: '${prefix}-acr-pull-mi'
  location: location
}

// Serial: in rbac mode every iteration writes the same role assignment.
@batchSize(1)
module pullRole 'acr-pull-role.bicep' = [for appName in appNames: {
  name: take('${prefix}-pull-${appName}', 64)
  scope: resourceGroup(registryResourceGroup)
  params: {
    registryName: registryName
    appName: appName
    principalId: pullIdentity.properties.principalId
    registryPermissionMode: registryPermissionMode
  }
}]

output pullIdentityId string = pullIdentity.id
