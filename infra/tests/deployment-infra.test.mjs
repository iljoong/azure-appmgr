import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const cwd = new URL('../', import.meta.url)
const cli = join(homedir(), '.azure/bin/bicep')
const bicep = existsSync(cli) ? cli : 'bicep'
const skip = spawnSync(bicep, ['--version']).error?.code === 'ENOENT' && 'Bicep CLI not installed'
const build = (name) => JSON.parse(execFileSync(bicep,
  ['build', `${name}.bicep`, '--stdout', '--no-restore'], { cwd }))
const resource = (template, match) => Object.values(template.resources).find(match)
const module = (template, suffix) => resource(template, r => r.type === 'Microsoft.Resources/deployments' && r.name.includes(suffix))

test('new installs opt no apps into deployment or unverified ACA writes', () => {
  for (const file of ['.env.example', '../gateway/.env.example']) {
    const config = readFileSync(new URL(file, cwd), 'utf8')
    assert.match(config, /^DEPLOYMENT_MANAGED_APPS=$/m)
    assert.match(config, /^DEPLOYMENT_ACA_TAGS_VERIFIED=false$/m)
    assert.match(config, /^DEPLOYMENT_SINGLE_WRITER_VERIFIED=false$/m)
    assert.doesNotMatch(config, /DEPLOYMENT_TRUSTED_APPS|DEPLOYMENT_ACA_CONDITIONS_VERIFIED/)
  }
})

test('both containers use explicit deployment gates and only Gateway submits builds', { skip }, () => {
  const deployment = build('deployment')
  const gateway = build('gateway')
  const platform = module(deployment, 'deployment-platform').properties
  for (const template of [deployment, gateway, platform.template]) {
    assert.equal(template.parameters.deploymentManagedApps.defaultValue, '')
    assert.equal(template.parameters.deploymentAcaTagsVerified.defaultValue, false)
    assert.equal(template.parameters.deploymentSingleWriterVerified.defaultValue, false)
    assert.doesNotMatch(JSON.stringify(template), /DEPLOYMENT_(?:TRUSTED_APPS|PILOT_ENABLED|BUILD_SUBMITTER|CANDIDATE_RESOURCE_GROUP_ID|PREVIOUS_RESOURCE_GROUP_ID)|test-app-rg/)
  }
  for (const template of [gateway, platform.template]) {
    const env = resource(template, r => ['Microsoft.App/containerApps', 'Microsoft.App/jobs'].includes(r.type)).properties.template.containers[0].env
    assert.match(JSON.stringify(env), /DEPLOYMENT_MANAGED_APPS/)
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

test('worker ARM target and ACA role use the same selected resource group', { skip }, () => {
  const platform = build('deployment-platform')
  const group = module(platform, 'appmgr-group').properties
  assert.match(JSON.stringify(platform.variables), /trim\(parameters\('appsResourceGroupName'\)\).*resourceGroup\(\).name/)
  assert.match(group.parameters.appsResourceGroupName.value, /appsGroupName/)
  assert.match(JSON.stringify(group.template.variables), /appsResourceGroupName.*fail\(/)
  const worker = resource(platform, r => r.type === 'Microsoft.App/jobs')
  const target = worker.properties.template.containers[0].env.find(item => item.name === 'DEPLOYMENT_APPS_RESOURCE_GROUP_ID')
  assert.match(target.value, /outputs.groupId.value/)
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
})
