targetScope = 'resourceGroup'

@description('Opt-in resources only. Deploy after publishing the worker and trusted build-input images and reviewing RBAC.')
@minLength(2)
@maxLength(31)
param jobName string
param environmentName string
@description('Region of the existing Container Apps environment.')
param location string
param storageAccountName string
param gatewayPrincipalId string
@description('sourceReaderPrincipalId from deployment-task.bicep (not the worker principal).')
param taskPrincipalId string
param workerIdentityName string
param pullIdentityId string
param registryLoginServer string
param taskResourceId string
@description('Dedicated group for single-app pilots. For migration to trusted test-app-rg, pass the previous group ID to recognize existing slots only.')
param candidateResourceGroupId string = ''
@description('Enable candidate processing (legacy pilot flag). Trusted mode accepts registered development apps, not only test-starter.')
param pilotEnabled bool = false
param gatewaySubmitsBuild bool = false
param trustedAppBuilds bool = false
@description('ACR hosting the worker image, if different from the app build registry.')
param workerRegistryLoginServer string = registryLoginServer
@description('Full worker image reference pinned by sha256 digest.')
param workerImage string

resource store 'Microsoft.Storage/storageAccounts@2024-01-01' existing = {
  name: storageAccountName
}
resource tableService 'Microsoft.Storage/storageAccounts/tableServices@2024-01-01' existing = {
  parent: store
  name: 'default'
}
resource queueService 'Microsoft.Storage/storageAccounts/queueServices@2024-01-01' existing = {
  parent: store
  name: 'default'
}
resource blobs 'Microsoft.Storage/storageAccounts/blobServices@2024-01-01' existing = {
  parent: store
  name: 'default'
}
resource upload 'Microsoft.Storage/storageAccounts/blobServices/containers@2024-01-01' = {
  parent: blobs
  name: 'upload'
  properties: { publicAccess: 'None' }
}
resource apps 'Microsoft.Storage/storageAccounts/tableServices/tables@2024-01-01' existing = {
  parent: tableService
  name: 'apps'
}
resource records 'Microsoft.Storage/storageAccounts/tableServices/tables@2024-01-01' = {
  parent: tableService
  name: 'deployments'
}
resource queue 'Microsoft.Storage/storageAccounts/queueServices/queues@2024-01-01' = {
  parent: queueService
  name: 'deployments'
}
resource workerIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: workerIdentityName
}
resource environment 'Microsoft.App/managedEnvironments@2025-01-01' existing = {
  name: environmentName
}

var useTrustedGroup = pilotEnabled && gatewaySubmitsBuild && trustedAppBuilds
module trustedGroup 'trusted-app-group.bicep' = if (useTrustedGroup) {
  scope: subscription()
  name: 'appmgr-group-${uniqueString(resourceGroup().id, jobName)}'
  params: {
    location: location
    workerPrincipalId: workerIdentity.properties.principalId
  }
}

var tableContributor = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3')
var queueContributor = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '974c5e8b-45b9-4653-ba55-5f855dd0fb88')
var queueSender = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'c6a89b2d-59bc-44d0-9896-0f6e12d7b80a')
var queueUrl = uri(store.properties.primaryEndpoints.queue, queue.name)
var uploadUrl = uri(store.properties.primaryEndpoints.blob, 'upload')
var blobReader = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1')
var blobWriter = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')
var blobDelegator = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'db58b8e5-c6ad-4a2a-8342-4190687cbf4a')

resource delegation 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: store
  name: guid(store.id, gatewayPrincipalId, blobDelegator)
  properties: { principalId: gatewayPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: blobDelegator }
}
resource gatewayUpload 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: upload
  name: guid(upload.id, gatewayPrincipalId, blobWriter)
  properties: { principalId: gatewayPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: blobWriter }
}
resource inputReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: upload
  name: guid(upload.id, taskPrincipalId, blobReader)
  properties: {
    principalId: taskPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: blobReader
    conditionVersion: gatewaySubmitsBuild ? '2.0' : null
    condition: gatewaySubmitsBuild
      ? (trustedAppBuilds ? '@Resource[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:path] StringLike \'*.tar.gz\'' : '@Resource[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:path] StringLike \'test-starter.*.tar.gz\'')
      : null
  }
}

resource sender 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: queue
  name: guid(queue.id, gatewayPrincipalId, queueSender)
  properties: { principalId: gatewayPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: queueSender }
}
resource consumer 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: queue
  name: guid(queue.id, workerIdentity.id, queueContributor)
  properties: { principalId: workerIdentity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: queueContributor }
}
resource deploymentWriter 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: records
  name: guid(records.id, workerIdentity.id, tableContributor)
  properties: { principalId: workerIdentity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: tableContributor }
}
resource linkWriter 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: apps
  name: guid(apps.id, workerIdentity.id, tableContributor)
  properties: { principalId: workerIdentity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: tableContributor }
}

resource job 'Microsoft.App/jobs@2025-01-01' = {
  name: jobName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${workerIdentity.id}': {}
    }
  }
  properties: {
    environmentId: environment.id
    configuration: {
      triggerType: 'Event'
      replicaTimeout: 3600
      replicaRetryLimit: 0
      registries: [{ server: workerRegistryLoginServer, identity: workerIdentity.id }]
      eventTriggerConfig: {
        parallelism: 1
        replicaCompletionCount: 1
        scale: {
          minExecutions: 0
          maxExecutions: 1
          pollingInterval: 30
          rules: [
            {
              name: 'deployments'
              type: 'azure-queue'
              identity: workerIdentity.id
              metadata: { queueName: queue.name, accountName: store.name, queueLength: '1' }
            }
          ]
        }
      }
    }
    template: {
      containers: [
        {
          name: 'worker'
          image: workerImage
          resources: { cpu: json('0.5'), memory: '1Gi' }
          env: [
            { name: 'AZURE_CLIENT_ID', value: workerIdentity.properties.clientId }
            { name: 'REGISTRY_TABLE_ENDPOINT', value: store.properties.primaryEndpoints.table }
            { name: 'DEPLOYMENT_QUEUE_URL', value: queueUrl }
            { name: 'DEPLOYMENT_ACR_TASK_ID', value: taskResourceId }
            { name: 'DEPLOYMENT_ACR_LOGIN_SERVER', value: registryLoginServer }
            { name: 'DEPLOYMENT_ACA_ENVIRONMENT_ID', value: environment.id }
            { name: 'DEPLOYMENT_ACA_LOCATION', value: environment.location }
            { name: 'DEPLOYMENT_PULL_IDENTITY_ID', value: pullIdentityId }
            { name: 'DEPLOYMENT_ACA_DOMAIN', value: environment.properties.defaultDomain }
            { name: 'DEPLOYMENT_CANDIDATE_RESOURCE_GROUP_ID', value: useTrustedGroup ? trustedGroup!.outputs.groupId : candidateResourceGroupId }
            ...(useTrustedGroup && !empty(candidateResourceGroupId) ? [{ name: 'DEPLOYMENT_PREVIOUS_RESOURCE_GROUP_ID', value: candidateResourceGroupId }] : [])
            { name: 'DEPLOYMENT_PILOT_ENABLED', value: pilotEnabled ? 'true' : 'false' }
            ...(gatewaySubmitsBuild ? [{ name: 'DEPLOYMENT_BUILD_SUBMITTER', value: 'gateway' }] : [])
            { name: 'DEPLOYMENT_TRUSTED_APPS', value: trustedAppBuilds ? 'true' : 'false' }
          ]
        }
      ]
    }
  }
}

output deploymentQueueUrl string = queueUrl
output deploymentUploadContainerUrl string = uploadUrl
