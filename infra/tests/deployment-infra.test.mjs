import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const cwd = new URL('../', import.meta.url)
const cli = join(homedir(), '.azure/bin', process.platform === 'win32' ? 'bicep.exe' : 'bicep')
const bicep = existsSync(cli) ? cli : 'bicep'
const skip = spawnSync(bicep, ['--version']).error?.code === 'ENOENT' && 'Bicep CLI not installed'
const build = (name) => JSON.parse(execFileSync(bicep,
  ['build', `${name}.bicep`, '--stdout', '--no-restore'], { cwd }))
const resource = (template, match) => Object.values(template.resources).find(match)
const module = (template, suffix) => resource(template, r => r.type === 'Microsoft.Resources/deployments' && r.name.includes(suffix))

test('registry defaults to the platform subscription perimeter without removing Table private access', { skip }, () => {
  const registry = build('registry')
  assert.equal(registry.parameters.enableStorageNsp?.defaultValue, true)
  const storage = resource(registry, r => r.type === 'Microsoft.Storage/storageAccounts')
  assert.equal(storage.properties.publicNetworkAccess, "[if(parameters('enableStorageNsp'), 'SecuredByPerimeter', 'Enabled')]")
  assert.equal(storage.properties.allowSharedKeyAccess, false)
  assert.equal(storage.properties.allowBlobPublicAccess, false)
  const pe = resource(registry, r => r.type === 'Microsoft.Network/privateEndpoints')
  assert.deepEqual(pe.properties.privateLinkServiceConnections[0].properties.groupIds, ['table'])
  assert.ok(resource(registry, r => r.type === 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups'))
  const nsp = module(registry, '-nsp')
  assert.equal(nsp.condition, "[parameters('enableStorageNsp')]")
  assert.ok(nsp.dependsOn.some(id => id.includes('Microsoft.Storage/storageAccounts')))
  assert.equal(nsp.properties.parameters.storageAccountName.value, storage.name)
  const template = nsp.properties.template
  const profile = resource(template, r => r.type === 'Microsoft.Network/networkSecurityPerimeters/profiles')
  assert.match(profile.name, /'default'/)
  const rule = resource(template, r => r.type === 'Microsoft.Network/networkSecurityPerimeters/profiles/accessRules')
  assert.deepEqual(rule.properties, {
    direction: 'Inbound',
    subscriptions: [{ id: '[subscription().id]' }],
  })
  const association = resource(template, r => r.type === 'Microsoft.Network/networkSecurityPerimeters/resourceAssociations')
  assert.equal(association.properties.accessMode, 'Enforced')
  assert.match(association.properties.privateLinkResource.id, /Microsoft\.Storage\/storageAccounts.*storageAccountName/)
  assert.match(association.properties.profile.id, /networkSecurityPerimeters\/profiles.*'default'/)
  assert.ok(association.dependsOn.some(id => id.includes('profiles/accessRules')))
})

test('FIC keeps rollback secrets independent of revision injection and makes Vault optional', { skip }, () => {
  const gateway = build('gateway')
  assert.equal(gateway.parameters.entraClientAuthMode?.defaultValue, 'fic')
  assert.deepEqual(gateway.parameters.entraClientAuthMode.allowedValues, ['fic', 'secret'])
  assert.equal(gateway.parameters.clientSecretUri.defaultValue, '')
  const app = resource(gateway, r => r.type === 'Microsoft.App/containerApps').properties
  assert.match(gateway.variables.secretUri, /entraClientAuthMode.*'secret'.*clientSecretUri.*fail\(/)
  assert.match(app.configuration.secrets, /if\(empty\(variables\('secretUri'\)\).*entra-client-secret/)
  const env = JSON.stringify(app.template.containers[0].env)
  assert.match(env, /ENTRA_CLIENT_AUTH_MODE.*entraClientAuthMode/)
  assert.match(env, /if\(equals\(parameters\('entraClientAuthMode'\), 'secret'\).*ENTRA_CLIENT_SECRET.*secretRef.*entra-client-secret/)
  const identity = build('gateway-identity')
  assert.equal(identity.parameters.vaultName.defaultValue, '')
  assert.match(resource(identity, r => r.type === 'Microsoft.Authorization/roleAssignments').condition, /not\(empty\(parameters\('vaultName'\)\)\)/)
  assert.ok(module(identity, 'gateway-acr-pull-role'))
  assert.ok(identity.outputs.gatewayPrincipalId)
})

test('new installs opt no apps into deployment or unverified ACA writes', () => {
  for (const file of ['.env.example', '../gateway/.env.example']) {
    const config = readFileSync(new URL(file, cwd), 'utf8')
    assert.match(config, /^DEPLOYMENT_AUTO_DELETE=false$/m)
    assert.doesNotMatch(config, /^DEPLOYMENT_(POLICY_SOURCE|AUTO_PREPARE|MANUAL_DEACTIVATE|RESERVED_APPS|BOOTSTRAP_IMAGE|MANAGED_APPS|CLEANUP_APPS|ACA_TAGS_VERIFIED|SINGLE_WRITER_VERIFIED)=/m)
    assert.doesNotMatch(config, /DEPLOYMENT_TRUSTED_APPS|DEPLOYMENT_ACA_CONDITIONS_VERIFIED/)
  }
})

test('registry mode removes both runtime app lists without changing scoped RBAC inputs', { skip }, () => {
  const platform = module(build('deployment'), 'deployment-platform').properties
  assert.equal(platform.parameters.deploymentPolicySource.value, "[parameters('deploymentPolicySource')]")
  for (const template of [build('gateway'), platform.template]) {
    assert.equal(template.parameters.deploymentPolicySource.defaultValue, 'registry')
    assert.deepEqual(template.parameters.deploymentPolicySource.allowedValues, ['env', 'registry'])
    const env = JSON.stringify(resource(template, r => ['Microsoft.App/containerApps', 'Microsoft.App/jobs'].includes(r.type)).properties.template.containers[0].env)
    assert.match(env, /DEPLOYMENT_POLICY_SOURCE/)
    assert.match(env, /deploymentPolicySource.*'env'.*DEPLOYMENT_MANAGED_APPS.*DEPLOYMENT_CLEANUP_APPS/)
  }
})

test('automatic mode requires isolated verified targets and a Worker-only bootstrap digest', { skip }, () => {
  const deployment = build('deployment')
  const platform = module(deployment, 'deployment-platform').properties
  const gateway = build('gateway')
  for (const key of ['deploymentAutoPrepare', 'reservedRepositories', 'deploymentBootstrapImage']) {
    assert.equal(platform.parameters[key]?.value, `[parameters('${key}')]`)
    const initial = key === 'deploymentAutoPrepare' ? true : ''
    for (const template of [deployment, platform.template, gateway]) {
      if (template === gateway) continue
      assert.equal(template.parameters[key].defaultValue, initial)
    }
  }
  for (const template of [gateway, platform.template]) {
    const env = JSON.stringify(resource(template, r => ['Microsoft.App/containerApps', 'Microsoft.App/jobs'].includes(r.type)).properties.template.containers[0].env)
    assert.match(env, /DEPLOYMENT_AUTO_PREPARE[^}]*deploymentAutoPrepare/)
    assert.doesNotMatch(env, /DEPLOYMENT_RESERVED_APPS/)
    const container = resource(template, r => ['Microsoft.App/containerApps', 'Microsoft.App/jobs'].includes(r.type)).properties.template.containers[0]
    assert.match(JSON.stringify(container.args), /reservedApps/)
    const vars = template.variables
    assert.match(vars.appsGroupName, /deploymentAutoPrepare.*toLower.*resourceGroup.*fail\(/)
    assert.match(vars.reserved, /platformNames/)
    assert.match(vars.reservedApps, /invalidReserved.*conflicts/)
    assert.match(vars.conflicts, /managedAppIds/)
    assert.match(vars.appsGroupName, /deploymentAcaTagsVerified.*deploymentSingleWriterVerified/)
  }
  assert.doesNotMatch(JSON.stringify(gateway), /DEPLOYMENT_BOOTSTRAP_IMAGE|deploymentBootstrapImage/)
  const worker = platform.template
  assert.match(worker.variables.appsGroupName, /externalGroups/)
  assert.match(worker.variables.externalGroups, /pullIdentityId.*taskResourceId/)
  assert.match(worker.variables.imagePrefix, /bootstrap@sha256:.*registryLoginServer/)
  assert.match(worker.variables.invalidHex, /0123456789abcdef/)
  assert.match(worker.variables.bootstrapImage, /deploymentAutoPrepare.*registryLoginServer.*imagePrefix.*64.*invalidHex.*fail\(/)
  assert.match(JSON.stringify(worker.resources), /DEPLOYMENT_BOOTSTRAP_IMAGE[^}]*bootstrapImage/)
  const pull = module(deployment, 'deployment-pull-access').properties
  assert.equal(pull.template.variables.operatorRoleId.includes('f1a07417-d97a-45cb-824c-7a7467783830'), true)
  const binding = resource(pull.template, r => r.type === 'Microsoft.Authorization/roleAssignments')
  assert.match(binding.scope, /userAssignedIdentities.*identityName/i)
  assert.equal(binding.properties.principalId, "[parameters('workerPrincipalId')]")
  assert.equal(binding.properties.roleDefinitionId, "[variables('operatorRoleId')]")
  const joinRole = resource(deployment, r => r.type === 'Microsoft.Authorization/roleDefinitions')
  assert.deepEqual(joinRole.properties.permissions[0].actions, [
    'Microsoft.App/managedEnvironments/read', 'Microsoft.App/managedEnvironments/join/action',
  ])
  const access = resource(deployment, r => r.type === 'Microsoft.Authorization/roleAssignments')
  assert.match(access.scope, /managedEnvironments.*environmentName/i)
  assert.equal(access.properties.principalId, pull.parameters.workerPrincipalId.value)
})

test('automatic deletion requires automatic preparation and grants only Worker delete at the dedicated group', { skip }, () => {
  const deployment = build('deployment')
  const platform = module(deployment, 'deployment-platform').properties
  const gateway = build('gateway')
  const group = module(platform.template, 'appmgr-group').properties
  const flag = "[parameters('deploymentAutoDelete')]"
  for (const template of [deployment, gateway, platform.template, group.template]) {
    assert.equal(template.parameters.deploymentAutoDelete?.defaultValue, false)
  }
  assert.equal(platform.parameters.deploymentAutoDelete.value, flag)
  assert.equal(group.parameters.deploymentAutoDelete.value, flag)
  assert.equal(group.parameters.platformResourceGroupName.value, '[resourceGroup().name]')
  assert.equal(group.template.parameters.platformResourceGroupName.defaultValue, '')
  for (const key of ['deploymentAutoPrepare', 'deploymentAcaTagsVerified', 'deploymentSingleWriterVerified']) {
    assert.equal(group.parameters[key].value, `[parameters('${key}')]`)
    assert.equal(group.template.parameters[key]?.defaultValue, false)
    assert.ok(group.template.variables.groupName.includes(`not(parameters('${key}'))`))
  }
  assert.match(group.template.variables.groupName, /deploymentAutoDelete.*empty\(trim\(parameters\('platformResourceGroupName'\)\)\).*toLower.*appsResourceGroupName.*toLower.*platformResourceGroupName.*fail\(/)
  for (const template of [gateway, platform.template]) {
    assert.match(template.variables.appsGroupName, /and\(or\(parameters\('deploymentAutoDelete'\), parameters\('deploymentManualDeactivate'\)\), not\(parameters\('deploymentAutoPrepare'\)\)\).*fail\(/)
    const env = resource(template, r => ['Microsoft.App/containerApps', 'Microsoft.App/jobs'].includes(r.type)).properties.template.containers[0].env
    assert.match(JSON.stringify(env), /DEPLOYMENT_AUTO_DELETE[^}]*if\(parameters\('deploymentAutoDelete'\), 'true', 'false'\)/)
  }
  const role = resource(group.template, r => r.name.includes('appmgr-auto-delete'))
  assert.equal(role.condition, flag)
  assert.deepEqual(role.properties.assignableScopes, [group.template.outputs.groupId.value])
  assert.deepEqual(role.properties.permissions, [{ actions: ['Microsoft.App/containerApps/delete'] }])
  const writer = module(group.template, 'appmgr-writer')
  assert.equal(writer.resourceGroup, "[variables('groupName')]")
  assert.match(JSON.stringify(writer.properties.parameters.autoDeleteRoleDefinitionId), /if\(parameters\('deploymentAutoDelete'\).*appmgr-auto-delete.*''\)/)
  const binding = resource(writer.properties.template, r => r.properties?.roleDefinitionId === "[parameters('autoDeleteRoleDefinitionId')]")
  assert.equal(binding.condition, "[not(empty(parameters('autoDeleteRoleDefinitionId')))]")
  assert.equal(binding.scope, undefined)
  assert.equal(binding.properties.principalId, "[parameters('workerPrincipalId')]")
})

test('manual deactivation independently grants only Worker revision deactivation in a verified dedicated group', { skip }, () => {
  const deployment = build('deployment')
  const gateway = build('gateway')
  const platform = module(deployment, 'deployment-platform').properties
  const group = module(platform.template, 'appmgr-group').properties
  const flag = "[parameters('deploymentManualDeactivate')]"
  for (const template of [deployment, gateway, platform.template, group.template]) {
    assert.equal(template.parameters.deploymentManualDeactivate?.defaultValue, "[parameters('deploymentAutoPrepare')]")
  }
  assert.equal(platform.parameters.deploymentManualDeactivate.value, flag)
  assert.equal(group.parameters.deploymentManualDeactivate.value, flag)
  assert.match(group.template.variables.groupName, /or\(parameters\('deploymentAutoDelete'\), parameters\('deploymentManualDeactivate'\)\).*deploymentAutoPrepare.*deploymentAcaTagsVerified.*deploymentSingleWriterVerified.*platformResourceGroupName.*fail\(/)
  for (const template of [gateway, platform.template]) {
    assert.match(template.variables.appsGroupName, /deploymentManualDeactivate.*deploymentAutoPrepare.*fail\(.*deploymentAcaTagsVerified.*deploymentSingleWriterVerified.*externalGroups.*fail\(/)
    const env = resource(template, r => ['Microsoft.App/containerApps', 'Microsoft.App/jobs'].includes(r.type)).properties.template.containers[0].env
    assert.match(JSON.stringify(env), /DEPLOYMENT_MANUAL_DEACTIVATE[^}]*if\(parameters\('deploymentManualDeactivate'\), 'true', 'false'\)/)
  }
  assert.match(gateway.variables.appsGroupName, /deploymentManualDeactivate'\)\), contains\(variables\('externalGroups'\)/)
  const role = resource(group.template, r => r.name.includes('appmgr-manual-deactivate'))
  assert.equal(role.condition, flag)
  assert.deepEqual(role.properties.assignableScopes, [group.template.outputs.groupId.value])
  assert.deepEqual(role.properties.permissions, [{ actions: ['Microsoft.App/containerApps/revisions/deactivate/action'] }])
  const writer = module(group.template, 'appmgr-writer')
  assert.equal(writer.resourceGroup, "[variables('groupName')]")
  assert.match(JSON.stringify(writer.properties.parameters.manualDeactivateRoleDefinitionId), /if\(parameters\('deploymentManualDeactivate'\).*appmgr-manual-deactivate.*''\)/)
  const binding = resource(writer.properties.template, r => r.properties?.roleDefinitionId === "[parameters('manualDeactivateRoleDefinitionId')]")
  assert.equal(binding.condition, "[not(empty(parameters('manualDeactivateRoleDefinitionId')))]")
  assert.equal(binding.scope, undefined)
  assert.equal(binding.properties.principalId, "[parameters('workerPrincipalId')]")
})

test('both containers use explicit deployment gates and only Gateway submits builds', { skip }, () => {
  const deployment = build('deployment')
  const gateway = build('gateway')
  const platform = module(deployment, 'deployment-platform').properties
  const group = module(platform.template, 'appmgr-group').properties
  const writer = module(group.template, 'appmgr-writer').properties
  for (const child of [platform, group, writer]) {
    assert.equal(child.parameters.existingDeleteAssignmentIds?.value, "[parameters('existingDeleteAssignmentIds')]")
  }
  const deletion = resource(writer.template, r => r.properties?.roleDefinitionId === "[parameters('deleteRoleDefinitionId')]")
  assert.match(deletion.name, /existingDeleteAssignmentIds.*managedApps.*guid\(resourceGroup\(\).id, .*workerPrincipalId.*deleteRoleDefinitionId/)
  assert.equal(platform.parameters.deploymentCleanupApps?.value, "[parameters('deploymentCleanupApps')]")
  for (const template of [deployment, gateway, platform.template]) {
    assert.equal(template.parameters.deploymentCleanupApps.defaultValue, '')
    assert.equal(template.parameters.deploymentManagedApps.defaultValue, '')
    assert.equal(template.parameters.deploymentAcaTagsVerified.defaultValue, false)
    assert.equal(template.parameters.deploymentSingleWriterVerified.defaultValue, false)
    assert.doesNotMatch(JSON.stringify(template), /DEPLOYMENT_(?:TRUSTED_APPS|PILOT_ENABLED|BUILD_SUBMITTER|CANDIDATE_RESOURCE_GROUP_ID|PREVIOUS_RESOURCE_GROUP_ID)|test-app-rg/)
  }
  for (const template of [gateway, platform.template]) {
    const env = resource(template, r => ['Microsoft.App/containerApps', 'Microsoft.App/jobs'].includes(r.type)).properties.template.containers[0].env
    assert.match(JSON.stringify(env), /DEPLOYMENT_MANAGED_APPS/)
    assert.match(JSON.stringify(env), /DEPLOYMENT_CLEANUP_APPS[^}]*join\(variables\('cleanupApps'\), ','\)/)
    assert.match(template.variables.cleanupApps, /contains\(.*managedAppIds.*fail\(/)
    assert.match(template.variables.managedAppIds, /split\(variables\('managedApps'\)/)
    assert.match(JSON.stringify(env), /DEPLOYMENT_ACA_TAGS_VERIFIED[^}]*deploymentAcaTagsVerified/)
    assert.match(JSON.stringify(env), /DEPLOYMENT_SINGLE_WRITER_VERIFIED[^}]*deploymentSingleWriterVerified/)
    assert.match(JSON.stringify(template.variables.platformNames), /gatewayAppName/)
    assert.match(template.variables.managedApps, /platformNames.*fail\(/)
  }
  assert.match(JSON.stringify(gateway.resources), /APPS_RESOURCE_GROUP/)
  const access = module(deployment, 'deployment-acr-access').properties.template
  const submitters = Object.values(access.resources).filter(r => r.properties.permissions?.[0].actions.some(a => a.endsWith('/write')))
  assert.equal(submitters.length, 2)
  for (const role of submitters) {
    const assignment = resource(access, r => r.properties.roleDefinitionId?.includes(role.name.slice(1, -1)))
    assert.equal(assignment.properties.principalId, "[parameters('gatewayPrincipalId')]")
  }
})

test('reuse only a unique unconditional Worker remover assignment at the exact app scope', {
  skip: spawnSync('pwsh', ['--version']).error?.code === 'ENOENT' && 'PowerShell not installed',
}, () => {
  const run = scenario => execFileSync('pwsh', ['-NoProfile', '-Command', `
    $ErrorActionPreference = 'Stop'
    $sub = '11111111-1111-1111-1111-111111111111'
    $worker = '22222222-2222-2222-2222-222222222222'
    function az {
      $global:LASTEXITCODE = 0
      $scope = $args[$args.IndexOf('--scope') + 1]
      $a = @{name='33333333-3333-4333-8333-333333333333'; scope=$scope; principalId=$worker
        roleDefinitionId="/subscriptions/$sub/providers/Microsoft.Authorization/roleDefinitions/c78daaa7-3ae8-5d72-a65f-13cd9b1decff"}
      $rows = @($a)
      ${scenario}
      ConvertTo-Json -InputObject $rows -Compress
    }
    ./scripts/resolve-delete-assignments.ps1 -SubscriptionId $sub -AppsResourceGroup apps -WorkerPrincipalId $worker -ManagedApps orders
  `], { cwd, encoding: 'utf8', stdio: 'pipe' })
  assert.deepEqual(JSON.parse(run('')), { orders: '33333333-3333-4333-8333-333333333333' })
  assert.deepEqual(JSON.parse(run('$rows = @()')), {})
  for (const scenario of ['$rows += $a', '$a.scope += "/other"', '$a.principalId = $sub',
    '$a.condition = "restricted"', '$a.name = "invalid"', '$global:LASTEXITCODE = 1']) {
    assert.throws(() => run(scenario), /Cannot resolve/)
  }
})

test('worker ARM target and ACA role use the same selected resource group', { skip }, () => {
  const platform = build('deployment-platform')
  const group = module(platform, 'appmgr-group').properties
  assert.match(JSON.stringify(platform.variables), /trim\(parameters\('appsResourceGroupName'\)\).*resourceGroup\(\).name/)
  assert.match(group.parameters.appsResourceGroupName.value, /appsGroupName/)
  assert.match(JSON.stringify(group.template.variables), /appsResourceGroupName.*fail\(/)
  const worker = resource(platform, r => r.type === 'Microsoft.App/jobs')
  assert.match(worker.properties.template.containers[0].env, /'DEPLOYMENT_APPS_RESOURCE_GROUP_ID', 'value', reference\([^}]+appmgr-group-[^']*'.*?\.outputs\.groupId\.value\)/)
  const writer = resource(group.template, r => r.type === 'Microsoft.Authorization/roleDefinitions')
  assert.deepEqual(writer.properties.assignableScopes, [group.template.outputs.groupId.value])
  assert.deepEqual(writer.properties.permissions[0].actions.sort(), [
    'Microsoft.App/containerApps/read', 'Microsoft.App/containerApps/revisions/read', 'Microsoft.App/containerApps/write',
  ])
  const deletion = resource(group.template, r => r.properties?.permissions?.[0].actions.includes('Microsoft.App/containerApps/delete'))
  assert.deepEqual(deletion.properties.permissions[0].actions, [
    'Microsoft.App/containerApps/delete', 'Microsoft.App/containerApps/revisions/activate/action',
  ])
  assert.match(JSON.stringify(group.parameters.managedApps), /and\(parameters\('deploymentAcaTagsVerified'\), parameters\('deploymentSingleWriterVerified'\)/)
  const assignment = module(group.template, 'appmgr-writer').properties.template
  const scoped = resource(assignment, r => r.type === 'Microsoft.Authorization/roleAssignments' && r.scope)
  assert.match(scoped.scope, /Microsoft.App\/containerApps/i)
  assert.match(scoped.scope, /managedApps/)
  assert.match(JSON.stringify(group.parameters.cleanupApps), /and\(parameters\('deploymentAcaTagsVerified'\), parameters\('deploymentSingleWriterVerified'\)\).*variables\('cleanupApps'\).*createArray\(\)/)
  const action = 'Microsoft.App/containerApps/revisions/deactivate/action'
  const cleaner = resource(group.template, r => r.name.includes('appmgr-revision-cleaner'))
  assert.equal(cleaner.condition, "[not(empty(parameters('cleanupApps')))]")
  assert.deepEqual(cleaner.properties.permissions[0].actions, [action])
  const bindings = module(group.template, 'appmgr-writer').properties.parameters
  assert.match(JSON.stringify(bindings.cleanupRoleDefinitionId), /appmgr-revision-cleaner/)
  assert.equal(bindings.cleanupApps.value, "[parameters('cleanupApps')]")
  const cleanup = resource(assignment, r => r.properties?.roleDefinitionId === "[parameters('cleanupRoleDefinitionId')]")
  assert.equal(cleanup.properties.principalId, "[parameters('workerPrincipalId')]")
  assert.match(cleanup.scope, /Microsoft.App\/containerApps.*managedApps/i)
  assert.match(cleanup.condition, /contains\(parameters\('cleanupApps'\), parameters\('managedApps'\)\[copyIndex\(\)\]\)/)
})
