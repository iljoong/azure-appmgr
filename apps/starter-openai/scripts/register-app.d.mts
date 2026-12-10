import type { AppConfig } from './app-config.mjs'

export interface AppRecord {
  app: string
  displayName: string
  description: string
  enabled: true
  access: 'members' | 'all'
  members: string[]
  apis: string[]
  staticUpstream: string | null
}

export function buildAppRecord(
  config: AppConfig,
  options: { members: string[]; access?: 'members' | 'all' },
): AppRecord
export function buildRequestMessage(
  record: AppRecord,
  options: { gatewayUrl: string; reason: 'create' | 'update' },
): string
