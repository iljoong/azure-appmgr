targetScope = 'subscription'

param location string
@minLength(1)
@maxLength(90)
param appsResourceGroupName string
@description('Leave empty to prepare the group before the platform What-If.')
param workerPrincipalId string = ''
param platformResourceGroupName string = ''
param deploymentAutoPrepare bool = false
param deploymentAcaTagsVerified bool = false
param deploymentSingleWriterVerified bool = false
param deploymentAutoDelete bool = false
param deploymentManualDeactivate bool = deploymentAutoPrepare
param managedApps string[] = []
param existingDeleteAssignmentIds object = {}
param cleanupApps string[] = []

var allowedChars = 'abcdefghijklmnopqrstuvwxyz0123456789_().-'
var invalidChars = filter(range(0, length(appsResourceGroupName)), i => !contains(allowedChars, toLower(substring(appsResourceGroupName, i, 1))))
var groupName = (deploymentAutoDelete || deploymentManualDeactivate) && (!deploymentAutoPrepare || !deploymentAcaTagsVerified || !deploymentSingleWriterVerified || empty(trim(platformResourceGroupName)) || toLower(appsResourceGroupName) == toLower(trim(platformResourceGroupName)))
  ? fail('Automatic deletion or group-wide manual deactivation requires verified automatic preparation and a dedicated group separate from the named platform group.')
  : !empty(invalidChars) || endsWith(appsResourceGroupName, '.')
    ? fail('Expected a resource group name, not a path or ARM ID.')
    : appsResourceGroupName

@onlyIfNotExists()
resource group 'Microsoft.Resources/resourceGroups@2024-03-01' = {
  name: groupName
  location: location
}

resource writer 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(group.id, 'appmgr-app-writer')
  properties: {
    roleName: 'App Manager app writer ${uniqueString(group.id)}'
    description: 'Read revisions and update Container Apps in the selected application group.'
    type: 'CustomRole'
    assignableScopes: [group.id]
    permissions: [
      {
        actions: [
          'Microsoft.App/containerApps/read'
          'Microsoft.App/containerApps/revisions/read'
          'Microsoft.App/containerApps/write'
        ]
      }
    ]
  }
}

resource remover 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(group.id, 'appmgr-app-remover')
  properties: {
    roleName: 'App Manager app remover ${uniqueString(group.id)}'
    type: 'CustomRole'
    assignableScopes: [group.id]
    permissions: [
      {
        actions: [
          'Microsoft.App/containerApps/delete'
          'Microsoft.App/containerApps/revisions/activate/action'
        ]
      }
    ]
  }
}

resource autoDelete 'Microsoft.Authorization/roleDefinitions@2022-04-01' = if (deploymentAutoDelete) {
  name: guid(group.id, 'appmgr-auto-delete')
  properties: {
    roleName: 'App Manager auto delete ${uniqueString(group.id)}'
    type: 'CustomRole'
    assignableScopes: [group.id]
    permissions: [
      {
        actions: [
          'Microsoft.App/containerApps/delete'
        ]
      }
    ]
  }
}

resource manualDeactivate 'Microsoft.Authorization/roleDefinitions@2022-04-01' = if (deploymentManualDeactivate) {
  name: guid(group.id, 'appmgr-manual-deactivate')
  properties: {
    roleName: 'App Manager manual deactivate ${uniqueString(group.id)}'
    type: 'CustomRole'
    assignableScopes: [group.id]
    permissions: [
      {
        actions: [
          'Microsoft.App/containerApps/revisions/deactivate/action'
        ]
      }
    ]
  }
}

resource cleaner 'Microsoft.Authorization/roleDefinitions@2022-04-01' = if (!empty(cleanupApps)) {
  name: guid(group.id, 'appmgr-revision-cleaner')
  properties: {
    roleName: 'App Manager revision cleaner ${uniqueString(group.id)}'
    type: 'CustomRole'
    assignableScopes: [group.id]
    permissions: [
      {
        actions: [
          'Microsoft.App/containerApps/revisions/deactivate/action'
        ]
      }
    ]
  }
}

module assignment 'app-writer-assignment.bicep' = if (!empty(workerPrincipalId)) {
  scope: group
  name: 'appmgr-writer-${uniqueString(workerPrincipalId)}'
  params: {
    roleDefinitionId: writer.id
    deleteRoleDefinitionId: remover.id
    autoDeleteRoleDefinitionId: deploymentAutoDelete ? autoDelete.id : ''
    manualDeactivateRoleDefinitionId: deploymentManualDeactivate ? manualDeactivate.id : ''
    cleanupRoleDefinitionId: !empty(cleanupApps) ? cleaner.id : ''
    cleanupApps: cleanupApps
    managedApps: managedApps
    existingDeleteAssignmentIds: existingDeleteAssignmentIds
    workerPrincipalId: workerPrincipalId
  }
}

output groupId string = group.id
