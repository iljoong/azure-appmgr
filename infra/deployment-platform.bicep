targetScope = 'resourceGroup'

@description('Deploy after publishing the worker and build-input images and reviewing RBAC.')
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
@minLength(1)
param gatewayAppName string
@description('Same-subscription group name, not an ARM ID. Blank uses the platform group.')
param appsResourceGroupName string = ''
@allowed(['env', 'registry'])
param deploymentPolicySource string = 'registry'
param deploymentManagedApps string = ''
param deploymentAutoPrepare bool = true
param deploymentAutoDelete bool = false
param deploymentManualDeactivate bool = deploymentAutoPrepare
@description('Non-managed ACR repository snapshot produced at installation.')
param reservedRepositories string = ''
param deploymentBootstrapImage string = ''
param existingDeleteAssignmentIds object = {}
param deploymentCleanupApps string = ''
param deploymentAcaTagsVerified bool = false
param deploymentSingleWriterVerified bool = false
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

var selectedGroup = empty(trim(appsResourceGroupName)) ? resourceGroup().name : trim(appsResourceGroupName)
var externalGroups = map([pullIdentityId, taskResourceId], id => toLower(join(take(split(id, '/'), 5), '/')))
var appsGroupName = (deploymentAutoDelete || deploymentManualDeactivate) && !deploymentAutoPrepare
  ? fail('Automatic deletion or group-wide manual deactivation requires automatic preparation.')
  : deploymentAutoPrepare && (!deploymentAcaTagsVerified || !deploymentSingleWriterVerified || toLower(selectedGroup) == toLower(resourceGroup().name) || contains(externalGroups, toLower('${subscription().id}/resourceGroups/${selectedGroup}')))
    ? fail('Automatic preparation requires verified writes and a dedicated apps group outside the platform, pull identity and Task groups.')
    : selectedGroup
var imagePrefix = '${registryLoginServer}/bootstrap@sha256:'
var digest = skip(deploymentBootstrapImage, length(imagePrefix))
var invalidHex = filter(range(0, length(digest)), i => !contains('0123456789abcdef', substring(digest, i, 1)))
var bootstrapImage = deploymentAutoPrepare && (registryLoginServer != '${toLower(split(taskResourceId, '/')[8])}.azurecr.io' || take(deploymentBootstrapImage, length(imagePrefix)) != imagePrefix || length(digest) != 64 || !empty(invalidHex))
  ? fail('Expected the Task registry bootstrap image pinned by lowercase SHA-256 digest.')
  : deploymentBootstrapImage
var platformNames = [toLower(trim(gatewayAppName)), toLower(jobName), toLower(environmentName)]
var managedApps = !empty(filter(split(deploymentManagedApps, ','), app => contains(platformNames, toLower(trim(app)))))
  ? fail('A managed app ID conflicts with a platform resource name.')
  : deploymentManagedApps
var managedAppIds = empty(trim(managedApps)) ? [] : map(split(managedApps, ','), app => trim(app))
var workerRepository = first(split(join(skip(split(workerImage, '/'), 1), '/'), '@'))
var reserved = union(platformNames, [workerRepository, 'bootstrap', 'ikgw-build-input'], empty(trim(reservedRepositories)) ? [] : split(reservedRepositories, ','))
var reservedText = join(reserved, '')
var invalidReserved = filter(range(0, length(reservedText)), i => !contains('abcdefghijklmnopqrstuvwxyz0123456789._/-', substring(reservedText, i, 1)))
var conflicts = filter(union(reserved, ['bootstrap', 'ikgw-build-input']), app => empty(app) || contains('._/-', take(app, 1)) || contains(managedAppIds, app))
var reservedApps = (deploymentAutoPrepare && empty(trim(reservedRepositories))) || !empty(invalidReserved) || !empty(conflicts)
  ? fail('Reserve lowercase platform and repository names separately from managed apps.') : join(reserved, ',')
var requestedCleanup = empty(trim(deploymentCleanupApps)) ? [] : map(split(deploymentCleanupApps, ','), app => trim(app))
var cleanupApps = !empty(filter(requestedCleanup, app => empty(app) || !contains(managedAppIds, app)))
  ? fail('Cleanup requires an explicit subset of managed apps.')
  : union(requestedCleanup, [])

module appsGroup 'apps-group.bicep' = {
  scope: subscription()
  name: 'appmgr-group-${uniqueString(resourceGroup().id, jobName)}'
  params: {
    location: location
    appsResourceGroupName: appsGroupName
    platformResourceGroupName: resourceGroup().name
    deploymentAutoPrepare: deploymentAutoPrepare
    deploymentAcaTagsVerified: deploymentAcaTagsVerified
    deploymentSingleWriterVerified: deploymentSingleWriterVerified
    deploymentAutoDelete: deploymentAutoDelete
    deploymentManualDeactivate: deploymentManualDeactivate
    managedApps: deploymentAcaTagsVerified && deploymentSingleWriterVerified ? managedAppIds : []
    existingDeleteAssignmentIds: existingDeleteAssignmentIds
    cleanupApps: deploymentAcaTagsVerified && deploymentSingleWriterVerified ? cleanupApps : []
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
    conditionVersion: '2.0'
    condition: '@Resource[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:path] StringLike \'*.tar.gz\''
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
          command: ['node']
          args: ['job.mjs', reservedApps]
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
            { name: 'DEPLOYMENT_APPS_RESOURCE_GROUP_ID', value: appsGroup.outputs.groupId }
            { name: 'DEPLOYMENT_POLICY_SOURCE', value: deploymentPolicySource }
            ...(deploymentPolicySource == 'env' ? [
              { name: 'DEPLOYMENT_MANAGED_APPS', value: managedApps }
              { name: 'DEPLOYMENT_CLEANUP_APPS', value: join(cleanupApps, ',') }
            ] : [])
            { name: 'DEPLOYMENT_AUTO_PREPARE', value: deploymentAutoPrepare ? 'true' : 'false' }
            { name: 'DEPLOYMENT_AUTO_DELETE', value: deploymentAutoDelete ? 'true' : 'false' }
            { name: 'DEPLOYMENT_MANUAL_DEACTIVATE', value: deploymentManualDeactivate ? 'true' : 'false' }
            { name: 'DEPLOYMENT_BOOTSTRAP_IMAGE', value: bootstrapImage }
            { name: 'DEPLOYMENT_ACA_TAGS_VERIFIED', value: deploymentAcaTagsVerified ? 'true' : 'false' }
            { name: 'DEPLOYMENT_SINGLE_WRITER_VERIFIED', value: deploymentSingleWriterVerified ? 'true' : 'false' }
          ]
        }
      ]
    }
  }
}

output deploymentQueueUrl string = queueUrl
output deploymentUploadContainerUrl string = uploadUrl
output appsResourceGroupId string = appsGroup.outputs.groupId
output platformNames string = reservedApps
