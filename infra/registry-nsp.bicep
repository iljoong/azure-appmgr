targetScope = 'resourceGroup'

@description('Name of the registry Storage account in this resource group.')
param storageAccountName string
@description('Azure region for the Network Security Perimeter.')
param location string

resource storage 'Microsoft.Storage/storageAccounts@2024-01-01' existing = {
  name: storageAccountName
}

resource perimeter 'Microsoft.Network/networkSecurityPerimeters@2025-05-01' = {
  name: '${storageAccountName}-nsp'
  location: location
  properties: {}
}

resource profile 'Microsoft.Network/networkSecurityPerimeters/profiles@2025-05-01' = {
  parent: perimeter
  name: 'default'
  properties: {}
}

resource inbound 'Microsoft.Network/networkSecurityPerimeters/profiles/accessRules@2025-05-01' = {
  parent: profile
  name: 'allow-platform-subscription'
  properties: {
    direction: 'Inbound'
    subscriptions: [
      {
        id: subscription().id
      }
    ]
  }
}

resource association 'Microsoft.Network/networkSecurityPerimeters/resourceAssociations@2025-05-01' = {
  parent: perimeter
  name: storageAccountName
  properties: {
    accessMode: 'Enforced'
    privateLinkResource: {
      id: storage.id
    }
    profile: {
      id: profile.id
    }
  }
  dependsOn: [
    inbound
  ]
}
