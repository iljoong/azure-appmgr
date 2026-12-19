targetScope = 'resourceGroup'

param roleDefinitionId string
param workerPrincipalId string
param deleteRoleDefinitionId string
param managedApps string[]

resource apps 'Microsoft.App/containerApps@2025-01-01' existing = [for app in managedApps: {
  name: app
}]

resource deletion 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (app, i) in managedApps: {
  name: guid(resourceGroup().id, app, workerPrincipalId, deleteRoleDefinitionId)
  scope: apps[i]
  properties: {
    roleDefinitionId: deleteRoleDefinitionId
    principalId: workerPrincipalId
    principalType: 'ServicePrincipal'
  }
}]

resource assignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(resourceGroup().id, workerPrincipalId, roleDefinitionId)
  properties: {
    roleDefinitionId: roleDefinitionId
    principalId: workerPrincipalId
    principalType: 'ServicePrincipal'
  }
}
