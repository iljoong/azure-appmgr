declare module '@iljoong/gateway-dev' {
  import type { Plugin } from 'vite'
  export default function gatewayDev(options: { gateway?: string; app: string }): Plugin
}
