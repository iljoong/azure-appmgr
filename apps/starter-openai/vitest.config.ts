import { defineConfig } from 'vitest/config'
import { loadAppConfig } from './scripts/app-config.mjs'

const { app, displayName, description } = loadAppConfig(import.meta.dirname)

export default defineConfig({
  define: { __APP__: JSON.stringify({ app, displayName, description }) },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.ts'],
  },
})
