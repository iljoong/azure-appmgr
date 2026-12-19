// app.bicep
targetScope = 'resourceGroup'

param appName string
param environmentName string
param environmentResourceGroup string = resourceGroup().name
@description('Location of the existing Container Apps environment, not the resource group.')
param location string
param registryName string
param registryResourceGroup string = resourceGroup().name
param pullIdentityId string
param imageDigest string
param workloadProfileName string = ''
param revisionSuffix string = ''

type TrafficWeight = {
  revisionName: string
  weight: int
}

@description('Leave empty only for initial bootstrap. Pin the verified revision before enabling CD.')
param pinnedTraffic TrafficWeight[] = []

resource environment 'Microsoft.App/managedEnvironments@2025-01-01' existing = {
  name: environmentName
  scope: resourceGroup(environmentResourceGroup)
}

resource registry 'Microsoft.ContainerRegistry/registries@2025-11-01' existing = {
  name: registryName
  scope: resourceGroup(registryResourceGroup)
}

resource app 'Microsoft.App/containerApps@2025-01-01' = {
  name: appName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${pullIdentityId}': {}
    }
  }
  properties: {
    environmentId: environment.id
    workloadProfileName: empty(workloadProfileName) ? null : workloadProfileName
    configuration: {
      activeRevisionsMode: 'Multiple'
      ingress: {
        external: false
        allowInsecure: false
        targetPort: 8080
        transport: 'auto'
        traffic: empty(pinnedTraffic) ? [{ latestRevision: true, weight: 100 }] : pinnedTraffic
      }
      registries: [
        {
          server: registry.properties.loginServer
          identity: pullIdentityId
        }
      ]
    }
    template: {
      revisionSuffix: empty(revisionSuffix) ? null : revisionSuffix
      containers: [
        {
          name: appName
          image: '${registry.properties.loginServer}/${appName}@${imageDigest}'
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          probes: [
            {
              type: 'Readiness'
              httpGet: {
                path: '/healthz'
                port: 8080
              }
            }
          ]
        }
      ]
      scale: {
        minReplicas: 1
        maxReplicas: 2
      }
    }
  }
}

output fqdn string = app.properties.configuration.ingress.fqdn
