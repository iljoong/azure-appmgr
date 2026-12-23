targetScope = 'resourceGroup'

param registryName string
param taskName string
param location string
@description('Approved build-input helper image reference pinned by digest.')
param helperImage string
param uploadContainerUrl string
param agentPoolName string = ''

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: registryName
}

resource task 'Microsoft.ContainerRegistry/registries/tasks@2025-03-01-preview' = {
  parent: registry
  name: taskName
  location: location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    status: 'Enabled'
    platform: { os: 'Linux', architecture: 'amd64' }
    timeout: 1800
    credentials: {
      customRegistries: {
        '${registry.properties.loginServer}': {
          // Avoid bracket-literal rewriting inside ARM's shallowMerge expression.
          identity: uriComponentToString('%5Bsystem%5D')
        }
      }
    }
    ...(empty(agentPoolName) ? {} : { agentPoolName: agentPoolName })
    trigger: {
      baseImageTrigger: { name: 'no-automatic-builds', status: 'Disabled', baseImageTriggerType: 'Runtime' }
    }
    step: {
      type: 'EncodedTask'
      encodedTaskContent: base64(loadTextContent('deployment-task.yaml'))
      values: [
        { name: 'helper_image', value: helperImage }
        { name: 'upload_container', value: uploadContainerUrl }
        { name: 'tag_prefix', value: '' }
      ]
    }
  }
}

output taskId string = task.id
output sourceReaderPrincipalId string = task.identity.principalId
