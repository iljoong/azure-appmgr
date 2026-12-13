import { canManageDevApp, isAdmin, isDeveloper } from './registry/registry.mjs'

const operations = new Set(['list-apps', 'get-app', 'get-config', 'create-dev-app', 'patch-dev-app',
  'start-deployment', 'upload-source', 'complete-deployment', 'get-deployment', 'deployment-logs'])

export function permitsDelegated(principal, operation) {
  return operations.has(operation) && isDeveloper(principal) && principal.scopes.includes('Gateway.Management.ReadWrite')
}

export function developerPolicy(caller) {
  const delegated = caller.kind === 'bearer'
  const user = delegated ? caller.principal : caller.session.user
  return {
    actor: delegated ? user.oid : user.username, user, delegated, attachManaged: isAdmin(user),
    canManage: app => canManageDevApp(app, user, { oidOnly: delegated }),
  }
}
