# 대시보드-Gateway 인증 및 Access Token 흐름

이 문서는 Dashboard(`apps/dashboard/`)와 Gateway(`gateway/`)가 인증을 처리하고 PostgreSQL Dashboard API(`pgapi`)에 사용할 access token을 획득·전달하는 흐름을 설명합니다. Todos도 같은 Gateway와 같은 흐름을 쓰며 API만 `todo`입니다. 앱 계약과 로컬 개발은 [클라이언트 앱 개발 가이드](client-app-gateway-token-guide.md), 요청 단위 흐름은 [Authorization 헤더 흐름](dashboard-api-authorization-header-flow.md)을 참고하세요.

> 브라우저와 앱에는 access token이 없습니다. 브라우저는 Gateway가 발급한 HttpOnly 세션 쿠키만 가지며, Gateway가 **API 요청에만** `Authorization: Bearer`를 붙여 API로 보냅니다. 정적 앱(nginx)에는 토큰이 전달되지 않습니다.

```text
브라우저 ──HttpOnly 쿠키──▶ Gateway(external)
                              ├─ /app/dashboard/*                 ──(토큰 없음)──▶ dashboard 정적 앱(internal, nginx 8080)
                              └─ /app/dashboard/api/pgapi/*       ──Bearer──────▶ pgapi (레지스트리 API 카탈로그의 upstream)
```

앱(`dashboard`, `todos`)과 API(`pgapi`, `todo`)의 목록, upstream, scope는 **Gateway 레지스트리(Azure Table Storage)**에 있습니다. 예전의 `GATEWAY_ROUTES`·`infra/gateway-routes.json`은 없으며, 변경은 관리 화면(`/gw/admin`)으로 재배포 없이 반영됩니다(캐시 TTL 기본 30초). 샘플은 `gateway/registry.sample.json`입니다.

## 1. 구성요소

| 구성요소 | 책임 | 민감한 정보 |
|---|---|---|
| 브라우저 | Gateway 경로로 정적 파일·API 요청 | 세션 ID 쿠키만 |
| Gateway | Entra 로그인, 세션, 레지스트리 조회, API별 token 취득, 프록시, 관리 화면, 개발 페어링 | client secret, MSAL cache, 세션 |
| 정적 앱 | 화면 표시, `auth/me`·`api/pgapi/...` 상대 경로 호출 | 없음 |
| pgapi | token 검증(aud, scp, 서명), 권한 판단 | access token 검증 |
| Entra ID | 인증과 token 발급 | — |

## 2. 로그인

1. 세션 없이 `https://<gateway>/app/dashboard/`를 열면 문서 이동은 `/auth/login?returnTo=%2Fapp%2Fdashboard%2F`로 302, fetch는 401 `{ code: 'AUTH_REQUIRED', loginUrl }`입니다.
2. Gateway는 Authorization Code + PKCE(state, nonce, `returnTo`)로 Entra authorize URL을 만듭니다. **로그인 scope는 항상 `openid profile offline_access`뿐**이며 API scope는 요청하지 않습니다. 로그인 CSRF 방지를 위해 10분짜리 HttpOnly 쿠키로 state를 브라우저에 묶습니다.
3. `GET /auth/callback`에서 state, 쿠키 binding, 10분 만료를 확인하고 client secret과 PKCE verifier로 code를 교환합니다. 실패하면 400 `LOGIN_FAILED`입니다.
4. 기존 세션을 폐기하고 새 메모리 세션(MSAL 인스턴스·cache, account, 사용자명, 역할)을 만든 뒤 랜덤 세션 ID만 쿠키(`gw`, HTTPS는 `__Host-gw`; HttpOnly, SameSite=Lax)로 보내고 `returnTo`로 이동합니다.

세션은 유휴 8시간, 절대 24시간입니다. 메모리에만 있으므로 Gateway 재시작·배포 시 재로그인이 필요하고 replica는 1개로 고정합니다.

## 3. 요청 처리와 API token 취득

`/app/{app}/...` 요청마다 Gateway는 레지스트리에서 앱을 찾아 다음을 확인합니다.

- 앱이 없거나 비활성: 404 `NOT_FOUND`. 사용자가 접근 불가(`access: members`): 403 `APP_FORBIDDEN`.
- 비안전 메서드는 `Origin`이 공개 origin과 같아야 합니다(없거나 `null`이면 `Sec-Fetch-Site: same-origin`): 아니면 403 `ORIGIN_NOT_ALLOWED`.
- 정적 요청: 앱의 `staticUpstream`으로 프록시합니다(토큰 없음, `Cookie`·`Authorization` 제거). 설정이 없으면 503 `APP_NOT_DEPLOYED`, 저장소 장애는 503 `REGISTRY_UNAVAILABLE`입니다.
- API 요청 `/app/{app}/api/{api}/*`: 그 앱의 `apis`에 있는 API만 허용합니다(아니면 403 `API_NOT_ALLOWED`). API 카탈로그 레코드의 `scopes`로 MSAL `acquireTokenSilent`를 호출해 token을 얻고, 본문은 1MB까지 허용합니다.

token 취득 실패 처리:

| 실패 | 응답 |
|---|---|
| 세션 없음/만료, 상호작용 필요 | 문서 이동은 로그인으로 302, fetch는 401 `AUTH_REQUIRED` + `loginUrl` |
| 로그인 직후에도 상호작용 필요 | 403 `AUTH_INTERACTION_REQUIRED`(로그인 반복 방지) |
| API 동의 누락 | 403 `CONSENT_REQUIRED` (게이트웨이 앱의 위임 권한·동의 설정, [가이드 5장](client-app-gateway-token-guide.md#5-동의와-로그인-scope)) |
| 그 외 | 502 `TOKEN_UNAVAILABLE` |

프록시는 브라우저가 보낸 `Cookie`, `Authorization`, `Forwarded`, `X-Forwarded-*`를 업스트림에 전달하지 않고, API 요청에만 새 `Authorization: Bearer`를 넣습니다. 업스트림의 `Set-Cookie`는 제거합니다.

## 4. 로그아웃

앱의 form이 `POST /auth/logout`을 보냅니다. Gateway는 같은 출처만 허용하고 세션과 그 세션의 개발 세션을 폐기한 뒤 Entra 로그아웃으로 이동합니다. 이후 접근하면 다시 로그인으로 이동합니다.

## 5. 로컬 개발

로컬 Vite 개발 서버(`@azure-pgapi/gateway-dev` plugin)가 배포된 Gateway와 **페어링**합니다. 앱의 `.env`에 `GATEWAY_URL`을 두고 `npm run dev`를 실행하면 `/dev/pair` 동의 화면에서 로그인·승인하고, 60초짜리 1회용 code를 `http://localhost:<port>/__gw/callback`으로 받아 불투명 개발 자격증명으로 교환합니다. 이후 `/auth/me`와 `/app/{app}/api/*`만 `X-Gateway-Dev-Session` 헤더로 Gateway에 전달됩니다(유휴 2시간, 절대 12시간, 포트 `GATEWAY_DEV_PORTS` 기본 `5173-5179`). 페어링은 해당 앱 레코드의 `members`에 있는 사용자 또는 앱 역할 `Gateway.Admin`을 가진 사용자만 할 수 있습니다. Azure CLI token 주입(예전 L2)과 앱 서버는 없습니다. 자세한 절차는 [클라이언트 앱 개발 가이드 4장](client-app-gateway-token-guide.md#4-로컬-개발개발-페어링)을 참고하세요.

## 6. 운영 보안 요점

- Gateway는 external, 정적 앱은 internal ingress라 사용자는 Gateway 경로로만 접근하며 모든 요청이 세션 확인을 거칩니다.
- client secret은 Key Vault 참조로 주입하고 로컬은 `.env`에만 둡니다. 레지스트리 Storage는 공유 키 없이 관리 ID(`Storage Table Data Contributor`)로 접근합니다.
- token, secret, 세션 ID, 개발 자격증명은 로그와 오류 응답, 브라우저 응답에 포함하지 않습니다. 오류 응답은 `{ code }`(필요 시 `loginUrl`)이며 `Cache-Control: no-store`입니다.
- 관리 화면 `/gw/admin`과 `/gw/api/*`는 `Gateway.Admin` 역할이 필요합니다.

## 7. 코드 기준 요약

| 동작 | 위치 |
|---|---|
| SPA의 세션 조회·401 처리 | `apps/dashboard/src/session.ts`, `apps/dashboard/src/dashboard-api.ts` |
| 로그인·callback·세션·프록시 | `gateway/src/server.mjs`, `gateway/src/auth.mjs`, `gateway/src/sessions.mjs`, `gateway/src/proxy.mjs` |
| 레지스트리 저장소·검증 | `gateway/src/registry/` |
| 개발 페어링 | `gateway/src/pairing.mjs`, `packages/gateway-dev/` |
| 레지스트리 초기 데이터 | `gateway/scripts/seed-registry.mjs`, `gateway/registry.sample.json` |
| 인프라 | `infra/gateway.bicep`, `infra/registry.bicep`, `infra/app.bicep` |
