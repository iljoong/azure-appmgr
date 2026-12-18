targetScope = 'resourceGroup'

param registryName string
param taskName string
@allowed(['rbac', 'abac'])
param registryPermissionMode string
param gatewayPrincipalId string
param workerPrincipalId string
param taskPrincipalId string
param pullPrincipalId string

resource registry 'Microsoft.ContainerRegistry/registries@2025-11-01' existing = {
  name: registryName
}
resource task 'Microsoft.ContainerRegistry/registries/tasks@2025-03-01-preview' existing = {
  parent: registry
  name: taskName
}

resource gatewayRole 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(registry.id, 'appmgr-build-submitter')
  properties: {
    roleName: 'App Manager build submitter ${uniqueString(registry.id)}'
    type: 'CustomRole'
    assignableScopes: [registry.id]
    permissions: [
      {
        actions: [
          'Microsoft.ContainerRegistry/registries/read'
          'Microsoft.ContainerRegistry/registries/taskRuns/read'
          'Microsoft.ContainerRegistry/registries/taskRuns/write'
          'Microsoft.ContainerRegistry/registries/runs/read'
        ]
      }
    ]
  }
}
resource gatewayAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: registry
  name: guid(registry.id, gatewayPrincipalId, gatewayRole.id)
  properties: {
    principalId: gatewayPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: gatewayRole.id
  }
}
resource taskRole 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(task.id, 'appmgr-fixed-task-submit')
  properties: {
    roleName: 'App Manager fixed Task submit ${uniqueString(task.id)}'
    type: 'CustomRole'
    assignableScopes: [task.id]
    permissions: [
      {
        actions: [
          'Microsoft.ContainerRegistry/registries/tasks/read'
          'Microsoft.ContainerRegistry/registries/tasks/write'
        ]
      }
    ]
  }
}
resource fixedTaskAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: task
  name: guid(task.id, gatewayPrincipalId, taskRole.id)
  properties: {
    principalId: gatewayPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: taskRole.id
  }
}
resource workerRole 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(registry.id, 'appmgr-build-observer')
  properties: {
    roleName: 'App Manager build observer ${uniqueString(registry.id)}'
    type: 'CustomRole'
    assignableScopes: [registry.id]
    permissions: [
      {
        actions: [
          'Microsoft.ContainerRegistry/registries/read'
          'Microsoft.ContainerRegistry/registries/taskRuns/read'
          'Microsoft.ContainerRegistry/registries/runs/read'
        ]
      }
    ]
  }
}
resource workerAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: registry
  name: guid(registry.id, workerPrincipalId, workerRole.id)
  properties: {
    principalId: workerPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: workerRole.id
  }
}

var abac = registryPermissionMode == 'abac'
var readerRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', abac
  ? 'b93aa761-3e63-49ed-ac28-beffa264f7ac'
  : '7f951dda-4ed3-4680-a7ca-43fe172d538d')
var writerRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', abac
  ? '2a1e307c-b015-4ebd-883e-5b7698a07328'
  : '8311e382-0749-4cb8-b61a-304f252e45ec')

resource readers 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for principalId in [workerPrincipalId, pullPrincipalId]: {
  scope: registry
  name: guid(registry.id, principalId, readerRoleId)
  properties: {
    principalId: principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: readerRoleId
  }
}]
resource taskPush 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: registry
  name: guid(registry.id, taskPrincipalId, writerRoleId)
  properties: {
    principalId: taskPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: writerRoleId
  }
}

output loginServer string = registry.properties.loginServer
output location string = registry.location
