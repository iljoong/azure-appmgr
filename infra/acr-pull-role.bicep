targetScope = 'resourceGroup'

param registryName string
@minLength(2)
@maxLength(32)
param appName string
param principalId string

@allowed(['rbac', 'abac'])
param registryPermissionMode string

resource registry 'Microsoft.ContainerRegistry/registries@2025-11-01' existing = {
  name: registryName
}

var abac = registryPermissionMode == 'abac'
var roleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', abac
  ? 'b93aa761-3e63-49ed-ac28-beffa264f7ac'
  : '7f951dda-4ed3-4680-a7ca-43fe172d538d')
var repositoryCondition = '((!(ActionMatches{\'Microsoft.ContainerRegistry/registries/repositories/content/read\'}) AND !(ActionMatches{\'Microsoft.ContainerRegistry/registries/repositories/metadata/read\'})) OR (@Request[Microsoft.ContainerRegistry/registries/repositories:name] StringEqualsIgnoreCase \'${appName}\'))'

resource pullRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: abac ? guid(registry.id, principalId, roleId, appName) : guid(registry.id, principalId, roleId)
  scope: registry
  properties: {
    principalId: principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleId
    condition: abac ? repositoryCondition : null
    conditionVersion: abac ? '2.0' : null
  }
}
