# @iljoong/gateway-dev

Vite plugin that pairs a local dev server with the deployed Gateway. The browser talks only to the local dev server; `/app/{app}/api/*` and `/auth/me` are proxied to the Gateway with an `x-gateway-dev-session` header.

```js
// vite.config.js
import gatewayDev from '@iljoong/gateway-dev'

export default {
  plugins: [gatewayDev({ gateway: 'https://gateway.example.com', app: 'todos' })],
}
```

- Sets `base` to `/app/{app}/`; in `serve` mode also `server.host: 'localhost'` and `server.strictPort: true` (use a port in the Gateway's `GATEWAY_DEV_PORTS`, default 5173-5179).
- `gateway` must be https (http only for loopback).
- 연결되지 않은 앱을 열면 로컬 안내 화면 없이 게이트웨이의 `/dev/pair`로 바로 이동합니다. `/__gw/pair`와 `/auth/login`도 게이트웨이로 바로 이동합니다. 승인 후 `/__gw/callback`에서 코드를 교환(PKCE S256)하고, 원래 열었던 앱 화면으로 돌아갑니다. 개발 자격증명은 프로세스 메모리에만 유지됩니다.
- 콜백 실패 시 400 텍스트 오류를 반환합니다. 앱을 다시 열어 페어링을 시작하세요. 게이트웨이가 제공하는 승인 화면은 변경하지 않습니다.
- Unpaired API calls get `401 { code: 'AUTH_REQUIRED', loginUrl }`. `POST /auth/logout` clears the credential; an invalid or revoked credential is cleared automatically.
- `cookie`, `authorization`, `origin`, `referer` and `host` are never forwarded, and the credential is never sent to the browser or logged.

Tests: `npm test`.
