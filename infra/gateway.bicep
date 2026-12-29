targetScope = 'resourceGroup'

param gatewayAppName string
param appsResourceGroupName string = ''
param environmentName string
@description('Location of the existing Container Apps environment, not the resource group.')
param location string
param registryName string
param registryResourceGroup string = resourceGroup().name
param gatewayIdentityId string
@description('App image pull identity ARM ID or name for app.config.json exports. Not the gateway identity.')
@minLength(1)
param appPullIdentityId string
param imageDigest string
@description('Public HTTPS origin of the gateway, e.g. https://<gateway>.<defaultDomain>. Must match the Entra redirect URI origin.')
param publicOrigin string
param entraTenantId string
param entraClientId string
@description('Enable delegated Bearer auth using the existing Entra Web app audience.')
param managementApiEnabled bool = false
param managementCliClientId string = ''
@description('Default installs pass deployment.bicep outputs after platform validation. Null preserves explicitly disabled or legacy installs.')
param deploymentEndpoints { queueUrl: string, uploadContainerUrl: string }?
@description('Fixed Task for Gateway-submitted builds. Required to enable deployment endpoints.')
param gatewayBuild { taskId: string, location: string, platformNames: string? }?
@allowed(['env', 'registry'])
param deploymentPolicySource string = 'registry'
param deploymentManagedApps string = ''
param deploymentAutoPrepare bool = deploymentEndpoints != null
param deploymentAutoDelete bool = false
param deploymentManualDeactivate bool = deploymentAutoPrepare
param deploymentCleanupApps string = ''
param deploymentAcaTagsVerified bool = false
param deploymentSingleWriterVerified bool = false
@description('Optional operator-verified user identities for adding app members by UPN. Does not grant membership.')
param registryMemberDirectory { oid: string, upn: string }[] = []
@description('Enable Graph UPN lookup. Requires a separately granted Graph User.Read.All application role on the gateway identity.')
param registryMemberGraphEnabled bool = false
@allowed(['fic', 'secret'])
param entraClientAuthMode string = 'fic'
@description('Versionless Key Vault URI. Keep during FIC migration until no rollback revision references the ACA secret.')
param clientSecretUri string = ''
@description('Table endpoint output of registry.bicep, e.g. https://<account>.table.core.windows.net/.')
param registryTableEndpoint string
@description('Client ID of the gateway user-assigned identity for FIC and Azure resource access.')
param gatewayIdentityClientId string
@description('Suffix appended to static app names to build internal upstreams. Defaults to the environment internal domain.')
param staticUpstreamSuffix string = ''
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
}

resource registry 'Microsoft.ContainerRegistry/registries@2025-11-01' existing = {
  name: registryName
  scope: resourceGroup(registryResourceGroup)
}

var secretUri = entraClientAuthMode == 'secret' && empty(trim(clientSecretUri))
  ? fail('Secret authentication requires clientSecretUri.')
  : trim(clientSecretUri)
var selectedGroup = empty(trim(appsResourceGroupName)) ? resourceGroup().name : trim(appsResourceGroupName)
var missingBuild = deploymentEndpoints == null || empty(trim(gatewayBuild.?taskId ?? '')) || empty(trim(gatewayBuild.?location ?? ''))
var externalGroups = map([appPullIdentityId, gatewayBuild.?taskId ?? ''], id => toLower(join(take(split(id, '/'), 5), '/')))
var appsGroupName = (deploymentAutoDelete || deploymentManualDeactivate) && !deploymentAutoPrepare
  ? fail('Automatic deletion or group-wide manual deactivation requires automatic preparation.')
  : deploymentAutoPrepare && (!deploymentAcaTagsVerified || !deploymentSingleWriterVerified || toLower(selectedGroup) == toLower(resourceGroup().name) || missingBuild || ((deploymentAutoDelete || deploymentManualDeactivate) && contains(externalGroups, toLower('${subscription().id}/resourceGroups/${selectedGroup}'))))
    ? fail('Automatic preparation requires verified writes, a dedicated apps group, deployment endpoints and a fixed build Task.')
    : selectedGroup
var platformNames = [toLower(trim(gatewayAppName)), toLower(environmentName)]
var managedApps = !empty(filter(split(deploymentManagedApps, ','), app => contains(platformNames, toLower(trim(app)))))
  ? fail('A managed app ID conflicts with a platform resource name.')
  : deploymentManagedApps
var managedAppIds = empty(trim(managedApps)) ? [] : map(split(managedApps, ','), app => trim(app))
var workerNames = gatewayBuild.?platformNames ?? ''
var reserved = union(platformNames, empty(workerNames) ? [] : split(workerNames, ','))
var reservedText = join(reserved, '')
var invalidReserved = filter(range(0, length(reservedText)), i => !contains('abcdefghijklmnopqrstuvwxyz0123456789._/-', substring(reservedText, i, 1)))
var conflicts = filter(union(reserved, ['bootstrap', 'ikgw-build-input']), app => empty(app) || contains('._/-', take(app, 1)) || contains(managedAppIds, app))
var reservedApps = (deploymentAutoPrepare && !empty(filter(platformNames, app => !contains(split(workerNames, ','), app)))) || !empty(invalidReserved) || !empty(conflicts)
  ? fail('Reserve lowercase platform and repository names separately from managed apps.') : join(reserved, ',')
var requestedCleanup = empty(trim(deploymentCleanupApps)) ? [] : map(split(deploymentCleanupApps, ','), app => trim(app))
var cleanupApps = !empty(filter(requestedCleanup, app => empty(app) || !contains(managedAppIds, app)))
  ? fail('Cleanup requires an explicit subset of managed apps.')
  : union(requestedCleanup, [])

resource gateway 'Microsoft.App/containerApps@2025-01-01' = {
  name: gatewayAppName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${gatewayIdentityId}': {}
    }
  }
  properties: {
    environmentId: environment.id
    workloadProfileName: empty(workloadProfileName) ? null : workloadProfileName
    configuration: {
      activeRevisionsMode: 'Multiple'
      ingress: {
        external: true
        allowInsecure: false
        targetPort: 3000
        transport: 'auto'
        traffic: empty(pinnedTraffic) ? [{ latestRevision: true, weight: 100 }] : pinnedTraffic
      }
      registries: [
        {
          server: registry.properties.loginServer
          identity: gatewayIdentityId
        }
      ]
      secrets: empty(secretUri) ? [] : [
        {
          name: 'entra-client-secret'
          keyVaultUrl: secretUri
          identity: gatewayIdentityId
        }
      ]
    }
    template: {
      revisionSuffix: empty(revisionSuffix) ? null : revisionSuffix
      containers: [
        {
          name: gatewayAppName
          image: '${registry.properties.loginServer}/${gatewayAppName}@${imageDigest}'
          command: ['node']
          args: ['index.mjs', reservedApps]
          env: [
            { name: 'HOST', value: '0.0.0.0' }
            { name: 'PORT', value: '3000' }
            { name: 'GATEWAY_PUBLIC_ORIGIN', value: publicOrigin }
            { name: 'ENTRA_TENANT_ID', value: entraTenantId }
            { name: 'ENTRA_CLIENT_ID', value: entraClientId }
            { name: 'ENTRA_CLIENT_AUTH_MODE', value: entraClientAuthMode }
            ...(entraClientAuthMode == 'secret' ? [
              { name: 'ENTRA_CLIENT_SECRET', secretRef: 'entra-client-secret' }
            ] : [])
            ...(managementApiEnabled ? [
              { name: 'MANAGEMENT_API_ENABLED', value: 'true' }
              { name: 'MANAGEMENT_CLI_CLIENT_ID', value: managementCliClientId }
            ] : [])
            ...(deploymentEndpoints != null && gatewayBuild != null ? [
              { name: 'DEPLOYMENTS_ENABLED', value: 'true' }
              { name: 'DEPLOYMENT_QUEUE_URL', value: deploymentEndpoints!.queueUrl }
              { name: 'DEPLOYMENT_UPLOAD_CONTAINER_URL', value: deploymentEndpoints!.uploadContainerUrl }
              { name: 'DEPLOYMENT_ACR_TASK_ID', value: gatewayBuild!.taskId }
              { name: 'DEPLOYMENT_ACR_LOCATION', value: gatewayBuild!.location }
              { name: 'DEPLOYMENT_POLICY_SOURCE', value: deploymentPolicySource }
              ...(deploymentPolicySource == 'env' ? [
                { name: 'DEPLOYMENT_MANAGED_APPS', value: managedApps }
                { name: 'DEPLOYMENT_CLEANUP_APPS', value: join(cleanupApps, ',') }
              ] : [])
              { name: 'DEPLOYMENT_AUTO_PREPARE', value: deploymentAutoPrepare ? 'true' : 'false' }
              { name: 'DEPLOYMENT_AUTO_DELETE', value: deploymentAutoDelete ? 'true' : 'false' }
              { name: 'DEPLOYMENT_MANUAL_DEACTIVATE', value: deploymentManualDeactivate ? 'true' : 'false' }
              { name: 'DEPLOYMENT_ACA_TAGS_VERIFIED', value: deploymentAcaTagsVerified ? 'true' : 'false' }
              { name: 'DEPLOYMENT_SINGLE_WRITER_VERIFIED', value: deploymentSingleWriterVerified ? 'true' : 'false' }
            ] : [])
            { name: 'REGISTRY_STORE', value: 'table' }
            { name: 'REGISTRY_MEMBER_GRAPH_ENABLED', value: registryMemberGraphEnabled ? 'true' : 'false' }
            ...(!empty(registryMemberDirectory) ? [
              { name: 'REGISTRY_MEMBER_DIRECTORY', value: string(registryMemberDirectory) }
            ] : [])
            { name: 'REGISTRY_TABLE_ENDPOINT', value: registryTableEndpoint }
            { name: 'AZURE_CLIENT_ID', value: gatewayIdentityClientId }
            { name: 'GATEWAY_STATIC_UPSTREAM_SUFFIX', value: empty(staticUpstreamSuffix) ? '.internal.${environment.properties.defaultDomain}' : staticUpstreamSuffix }
            { name: 'RESOURCE_GROUP_NAME', value: resourceGroup().name }
            { name: 'APPS_RESOURCE_GROUP', value: appsGroupName }
            { name: 'ACA_ENVIRONMENT_NAME', value: environmentName }
            { name: 'CONTAINER_REGISTRY_NAME', value: registryName }
            { name: 'APP_PULL_IDENTITY_ID', value: appPullIdentityId }
          ]
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          probes: [
            {
              type: 'Readiness'
              httpGet: {
                path: '/healthz'
                port: 3000
              }
              timeoutSeconds: 5
            }
          ]
        }
      ]
      // Sessions live in memory: exactly one replica (see gateway/README.md MVP limits).
      scale: {
        minReplicas: 1
        maxReplicas: 1
      }
    }
  }
}

output fqdn string = gateway.properties.configuration.ingress.fqdn
