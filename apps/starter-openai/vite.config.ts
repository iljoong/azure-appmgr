import { defineConfig, loadEnv, type UserConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { loadAppConfig, resolveGatewayUrl } from './scripts/app-config.mjs'

export default defineConfig(async ({ command, mode }): Promise<UserConfig> => {
  const config = loadAppConfig(import.meta.dirname)
  const { app, displayName, description, port } = config
  const gatewayDev = command === 'serve'
    ? (await import('@iljoong/gateway-dev')).default({
        gateway: resolveGatewayUrl(config, loadEnv(mode, import.meta.dirname, 'GATEWAY_')),
        app,
      })
    : null
  return {
    base: `/app/${app}/`,
    envDir: false,
    server: { port, strictPort: true },
    plugins: [react(), ...(gatewayDev ? [gatewayDev] : [])],
    define: { __APP__: JSON.stringify({ app, displayName, description }) },
  }
})
