targetScope = 'subscription'

param location string
@description('Leave empty when preparing the shared group before the platform What-If.')
param workerPrincipalId string = ''

@onlyIfNotExists()
resource group 'Microsoft.Resources/resourceGroups@2024-03-01' = {
  name: 'test-app-rg'
  location: location
}

resource writer 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(group.id, 'appmgr-candidate-writer')
  properties: {
    roleName: 'App Manager candidate writer ${uniqueString(group.id)}'
    description: 'Read and deploy Container Apps in the trusted development group.'
    type: 'CustomRole'
    assignableScopes: [group.id]
    permissions: [
      {
        actions: [
          'Microsoft.App/containerApps/read'
          'Microsoft.App/containerApps/write'
        ]
      }
    ]
  }
}

module assignment 'candidate-writer-assignment.bicep' = if (!empty(workerPrincipalId)) {
  scope: group
  name: 'appmgr-candidate-${uniqueString(workerPrincipalId)}'
  params: {
    roleDefinitionId: writer.id
    workerPrincipalId: workerPrincipalId
  }
}

output groupId string = group.id
