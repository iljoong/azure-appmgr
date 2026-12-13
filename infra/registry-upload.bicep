targetScope = 'resourceGroup'

param storageAccountName string
@description('Principal ID of the gateway managed identity.')
param gatewayPrincipalId string
@description('GUID of an existing Storage Blob Data Contributor assignment for this principal at the storage account scope, if any.')
param existingRoleAssignmentName string = ''

var blobDataContributorRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')

resource storage 'Microsoft.Storage/storageAccounts@2024-01-01' existing = {
  name: storageAccountName
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2024-01-01' existing = {
  parent: storage
  name: 'default'
}

resource upload 'Microsoft.Storage/storageAccounts/blobServices/containers@2024-01-01' = {
  parent: blobService
  name: 'upload'
  properties: {
    publicAccess: 'None'
  }
}

resource gatewayBlobAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: empty(existingRoleAssignmentName) ? guid(storage.id, gatewayPrincipalId, blobDataContributorRoleId) : existingRoleAssignmentName
  scope: storage
  properties: {
    principalId: gatewayPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: blobDataContributorRoleId
  }
}

output uploadContainerUrl string = uri(storage.properties.primaryEndpoints.blob, upload.name)
