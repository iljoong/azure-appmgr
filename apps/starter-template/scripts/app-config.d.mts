export interface AppConfig {
  app: string
  displayName: string
  description: string
  port: number
  apis: string[]
  gatewayUrl: string
  deploy: {
    resourceGroup: string
    environmentName: string
    environmentResourceGroup?: string
    registryName: string
    pullIdentityId: string
    pullIdentityResourceGroup: string
    workloadProfileName: string
    fqdn: string
  }
}

export function validateAppConfig(config: unknown): string[]
export function loadAppConfig(dir?: string): AppConfig
export function resolveGatewayUrl(config: AppConfig, env: Record<string, string | undefined>): string
