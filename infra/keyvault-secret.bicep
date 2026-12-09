targetScope = 'resourceGroup'

param vaultName string
@secure()
param secretValue string
param secretName string = 'gateway-entra-client-secret'

resource vault 'Microsoft.KeyVault/vaults@2024-11-01' existing = {
  name: vaultName
}

resource secret 'Microsoft.KeyVault/vaults/secrets@2024-11-01' = {
  parent: vault
  name: secretName
  properties: {
    value: secretValue
    contentType: 'text/plain'
  }
}

output secretUri string = '${vault.properties.vaultUri}secrets/${secretName}'
