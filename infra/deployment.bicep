targetScope = 'resourceGroup'

@description('Deployment infrastructure for managed Container Apps.')
@minLength(1)
@maxLength(21)
param prefix string
param location string
param environmentName string
param storageAccountName string
param registryName string
param registryResourceGroup string = resourceGroup().name
@allowed(['rbac', 'abac'])
param registryPermissionMode string
param gatewayPrincipalId string
param gatewayAppName string
param appsResourceGroupName string = ''
@allowed(['env', 'registry'])
param deploymentPolicySource string = 'registry'
param deploymentManagedApps string = ''
param deploymentAutoPrepare bool = true
param deploymentAutoDelete bool = false
param deploymentManualDeactivate bool = deploymentAutoPrepare
param reservedRepositories string = ''
param deploymentBootstrapImage string = ''
param existingDeleteAssignmentIds object = {}
param deploymentCleanupApps string = ''
param deploymentAcaTagsVerified bool = false
param deploymentSingleWriterVerified bool = false
@description('Full resource ID of the dedicated application image-pull identity.')
param pullIdentityId string
param workerIdentityName string = '${prefix}-worker-mi'
@minLength(2)
@maxLength(31)
param jobName string = length(prefix) <= 13
  ? '${take(prefix, 13)}-deployment-worker'
  : '${take(prefix, 10)}-worker-${uniqueString(resourceGroup().id, prefix)}'
param taskName string = '${prefix}-app-build'
@description('Approved build-input helper image pinned by sha256 digest.')
param helperImage string
@description('Approved worker image pinned by sha256 digest.')
param workerImage string

resource store 'Microsoft.Storage/storageAccounts@2024-01-01' existing = {
  name: storageAccountName
}
resource environment 'Microsoft.App/managedEnvironments@2025-01-01' existing = {
  name: environmentName
}
resource registry 'Microsoft.ContainerRegistry/registries@2025-11-01' existing = {
  name: registryName
  scope: resourceGroup(registryResourceGroup)
}
resource workerIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: workerIdentityName
  location: location
}

module task 'deployment-task.bicep' = {
  scope: resourceGroup(registryResourceGroup)
  name: '${prefix}-deployment-task'
  params: {
    registryName: registryName
    taskName: taskName
    location: registry.location
    helperImage: helperImage
    uploadContainerUrl: uri(store.properties.primaryEndpoints.blob, 'upload')
  }
}

module acrAccess 'deployment-acr-access.bicep' = {
  scope: resourceGroup(registryResourceGroup)
  name: '${prefix}-deployment-acr-access'
  params: {
    registryName: registryName
    taskName: taskName
    registryPermissionMode: registryPermissionMode
    gatewayPrincipalId: gatewayPrincipalId
    workerPrincipalId: workerIdentity.properties.principalId
    taskPrincipalId: task.outputs.sourceReaderPrincipalId
    pullPrincipalId: pullAccess.outputs.principalId
  }
}

module pullAccess 'deployment-pull-access.bicep' = {
  scope: resourceGroup(split(pullIdentityId, '/')[2], split(pullIdentityId, '/')[4])
  name: '${prefix}-deployment-pull-access'
  params: {
    identityName: last(split(pullIdentityId, '/'))
    workerPrincipalId: workerIdentity.properties.principalId
  }
}

resource environmentRole 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(environment.id, 'appmgr-worker-environment-join')
  properties: {
    roleName: 'App Manager environment join ${uniqueString(environment.id)}'
    type: 'CustomRole'
    assignableScopes: [environment.id]
    permissions: [
      {
        actions: [
          'Microsoft.App/managedEnvironments/read'
          'Microsoft.App/managedEnvironments/join/action'
        ]
      }
    ]
  }
}
resource environmentAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: environment
  name: guid(environment.id, workerIdentity.id, environmentRole.id)
  properties: {
    principalId: workerIdentity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: environmentRole.id
  }
}

module platform 'deployment-platform.bicep' = {
  name: '${prefix}-deployment-platform'
  params: {
    jobName: jobName
    environmentName: environmentName
    location: location
    storageAccountName: storageAccountName
    gatewayPrincipalId: gatewayPrincipalId
    taskPrincipalId: task.outputs.sourceReaderPrincipalId
    workerIdentityName: workerIdentity.name
    pullIdentityId: pullIdentityId
    registryLoginServer: acrAccess.outputs.loginServer
    taskResourceId: task.outputs.taskId
    workerImage: workerImage
    gatewayAppName: gatewayAppName
    appsResourceGroupName: appsResourceGroupName
    deploymentPolicySource: deploymentPolicySource
    deploymentManagedApps: deploymentManagedApps
    deploymentAutoPrepare: deploymentAutoPrepare
    deploymentAutoDelete: deploymentAutoDelete
    deploymentManualDeactivate: deploymentManualDeactivate
    reservedRepositories: reservedRepositories
    deploymentBootstrapImage: deploymentBootstrapImage
    existingDeleteAssignmentIds: existingDeleteAssignmentIds
    deploymentCleanupApps: deploymentCleanupApps
    deploymentAcaTagsVerified: deploymentAcaTagsVerified
    deploymentSingleWriterVerified: deploymentSingleWriterVerified
  }
  dependsOn: [
    environmentAccess
  ]
}

output deploymentEndpoints object = {
  queueUrl: platform.outputs.deploymentQueueUrl
  uploadContainerUrl: platform.outputs.deploymentUploadContainerUrl
}
output gatewayBuild object = {
  taskId: task.outputs.taskId
  location: acrAccess.outputs.location
  platformNames: platform.outputs.platformNames
}
output appsResourceGroupId string = platform.outputs.appsResourceGroupId
output workerIdentityId string = workerIdentity.id
output workerJobName string = jobName
output taskId string = task.outputs.taskId
