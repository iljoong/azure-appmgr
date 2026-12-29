targetScope = 'resourceGroup'

@minLength(1)
@maxLength(30)
param prefix string
param location string
@description('Principal ID of the gateway managed identity.')
param gatewayPrincipalId string
@description('Create a private source upload container and grant the gateway Blob data access.')
param enableSourceUploads bool = false
@description('Subnet resource ID for the registry table private endpoint. Leave empty to skip the private endpoint.')
param privateEndpointSubnetId string = ''
@description('Resource ID of the privatelink.table.core.windows.net private DNS zone. Used only when a private endpoint is created.')
param privateDnsZoneId string = ''
@description('Secure the account with an Enforced NSP and allow inbound requests from this Azure subscription.')
param enableStorageNsp bool = true

var storageName = toLower('${take(replace(prefix, '-', ''), 18)}reg')
var tableDataContributorRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3')

resource storage 'Microsoft.Storage/storageAccounts@2024-01-01' = {
  name: storageName
  location: location
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    allowSharedKeyAccess: false
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    publicNetworkAccess: enableStorageNsp ? 'SecuredByPerimeter' : 'Enabled'
  }
}

module storageNsp 'registry-nsp.bicep' = if (enableStorageNsp) {
  name: '${storageName}-nsp'
  params: {
    storageAccountName: storage.name
    location: location
  }
}

resource tableService 'Microsoft.Storage/storageAccounts/tableServices@2024-01-01' = {
  parent: storage
  name: 'default'
}

resource appsTable 'Microsoft.Storage/storageAccounts/tableServices/tables@2024-01-01' = {
  parent: tableService
  name: 'apps'
}

resource apisTable 'Microsoft.Storage/storageAccounts/tableServices/tables@2024-01-01' = {
  parent: tableService
  name: 'apis'
}

resource tablePrivateEndpoint 'Microsoft.Network/privateEndpoints@2023-11-01' = if (!empty(privateEndpointSubnetId)) {
  name: '${storageName}-table-pe'
  location: location
  properties: {
    subnet: {
      id: privateEndpointSubnetId
    }
    privateLinkServiceConnections: [
      {
        name: '${storageName}-table-pe'
        properties: {
          privateLinkServiceId: storage.id
          groupIds: [
            'table'
          ]
        }
      }
    ]
  }
}

resource tablePrivateDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2023-11-01' = if (!empty(privateEndpointSubnetId) && !empty(privateDnsZoneId)) {
  parent: tablePrivateEndpoint
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      {
        name: 'table'
        properties: {
          privateDnsZoneId: privateDnsZoneId
        }
      }
    ]
  }
}

resource gatewayTableAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, gatewayPrincipalId, tableDataContributorRoleId)
  scope: storage
  properties: {
    principalId: gatewayPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: tableDataContributorRoleId
  }
}

module sourceUpload 'registry-upload.bicep' = if (enableSourceUploads) {
  name: '${storageName}-source-upload'
  params: {
    storageAccountName: storageName
    gatewayPrincipalId: gatewayPrincipalId
  }
  dependsOn: [
    storage
  ]
}

output tableEndpoint string = storage.properties.primaryEndpoints.table
output uploadContainerUrl string = enableSourceUploads ? sourceUpload.outputs.uploadContainerUrl : ''
