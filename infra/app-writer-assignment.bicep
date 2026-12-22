targetScope = 'resourceGroup'

param roleDefinitionId string
param workerPrincipalId string
param deleteRoleDefinitionId string
param autoDeleteRoleDefinitionId string = ''
param manualDeactivateRoleDefinitionId string = ''
param managedApps string[]
param existingDeleteAssignmentIds object = {}
param cleanupApps string[] = []
param cleanupRoleDefinitionId string = ''

resource apps 'Microsoft.App/containerApps@2025-01-01' existing = [for app in managedApps: {
  name: app
}]

resource deletion 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (app, i) in managedApps: {
  name: existingDeleteAssignmentIds[?app] ?? guid(resourceGroup().id, app, workerPrincipalId, deleteRoleDefinitionId)
  scope: apps[i]
  properties: {
    roleDefinitionId: deleteRoleDefinitionId
    principalId: workerPrincipalId
    principalType: 'ServicePrincipal'
  }
}]

resource autoDeletion 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(autoDeleteRoleDefinitionId)) {
  name: guid(resourceGroup().id, workerPrincipalId, autoDeleteRoleDefinitionId)
  properties: {
    roleDefinitionId: autoDeleteRoleDefinitionId
    principalId: workerPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource manualDeactivation 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(manualDeactivateRoleDefinitionId)) {
  name: guid(resourceGroup().id, workerPrincipalId, manualDeactivateRoleDefinitionId)
  properties: {
    roleDefinitionId: manualDeactivateRoleDefinitionId
    principalId: workerPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource cleanup 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (app, i) in managedApps: if (contains(cleanupApps, app)) {
  name: guid(resourceGroup().id, app, workerPrincipalId, cleanupRoleDefinitionId)
  scope: apps[i]
  properties: {
    roleDefinitionId: cleanupRoleDefinitionId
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
