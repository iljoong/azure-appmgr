# 게이트웨이 인증과 API 토큰 가이드

게이트웨이의 Entra 로그인·세션, API 토큰 처리, 서비스가 늘어날 때의 인증 방식 선택을 설명합니다. `inventory`는 기본 스타터에 API를 추가했을 때의 예시입니다. 앱 코드와 개발 페어링은 [클라이언트 앱 개발 가이드](client-app-development-guide.md)를, API 등록과 동의는 [레지스트리 가이드](registry-app-api-registration-guide.md#8-새-api의-entra-위임-권한과-동의)를 참고하세요.

> 브라우저와 앱에는 access token이 없습니다. 브라우저는 Gateway가 발급한 HttpOnly 세션 쿠키만 가지며, Gateway가 **API 요청에만** `Authorization: Bearer`를 붙여 API로 보냅니다. 정적 앱(nginx)에는 토큰이 전달되지 않습니다.

```text
브라우저 ──HttpOnly 쿠키──▶ Gateway(external)
                              ├─ /app/starter/*                   ──(토큰 없음)──▶ 정적 앱(internal, nginx 8080)
                              └─ /app/starter/api/inventory/*      ──Bearer──────▶ API 카탈로그의 upstream
```

## 로그인과 세션

1. 세션 없이 `https://<gateway>/app/starter/`를 열면 일반 페이지 이동은 `/auth/login?returnTo=%2Fapp%2Fstarter%2F`로 302, API fetch는 401 `{ code: 'AUTH_REQUIRED', loginUrl }`입니다. 인증 후 API 경로가 아니라 앱 루트로 돌아갑니다.
2. Gateway는 Authorization Code + PKCE(state, nonce, `returnTo`)로 Entra authorize URL을 만듭니다. **로그인 scope는 항상 `openid profile offline_access`뿐**이며 API scope는 요청하지 않습니다. 로그인 CSRF 방지를 위해 10분짜리 HttpOnly 쿠키로 state를 브라우저에 묶습니다.
3. `GET /auth/callback`에서 state, 쿠키 binding, 10분 만료를 확인하고 서버 자격 증명(FIC assertion 또는 명시적 secret)과 PKCE verifier로 code를 교환합니다. 실패하면 400 `LOGIN_FAILED`입니다.
4. 기존 세션을 폐기하고 새 메모리 세션(MSAL 인스턴스·cache, account, 사용자명, 역할)을 만든 뒤 랜덤 세션 ID만 쿠키(`gw`, HTTPS는 `__Host-gw`; HttpOnly, SameSite=Lax)로 보내고 `returnTo`로 이동합니다.

세션은 유휴 8시간, 절대 24시간입니다. 메모리에만 있으므로 Gateway 재시작·배포 시 재로그인이 필요하고 replica는 1개로 고정합니다.

## 요청 처리와 API 토큰 취득

`apiFetch('api/inventory/v1/items')`를 호출하면 앱 base가 붙어 브라우저 요청은 `/app/starter/api/inventory/v1/items`가 됩니다. `inventory`가 앱의 `apis`와 API 카탈로그에 등록되어 있으면 다음과 같이 전달됩니다.

```mermaid
sequenceDiagram
    participant B as 브라우저
    participant G as 게이트웨이
    participant R as 레지스트리
    participant A as Inventory API
    B->>G: GET /app/starter/api/inventory/v1/items (세션 쿠키)
    G->>R: 앱·API 조회(앱 접근 권한과 apis 확인)
    Note over G: acquireTokenSilent(api.scopes)
    G->>A: GET /v1/items (Authorization: Bearer)
    A-->>G: API 응답
    G-->>B: 응답(Set-Cookie 제거)
```

`/app/{app}/...` 요청마다 Gateway는 레지스트리에서 앱을 찾아 다음을 확인합니다.

- 로그인한 사용자의 앱이 없거나 비활성이면 404 `NOT_FOUND`, 앱 접근 권한이 없으면 403 `APP_FORBIDDEN`입니다.
- 쿠키 세션으로 상태를 변경하는 요청은 `Origin`이 공개 origin과 같아야 합니다(없거나 `null`이면 `Sec-Fetch-Site: same-origin`). 아니면 403 `ORIGIN_NOT_ALLOWED`입니다.
- 정적 요청: 앱의 `staticUpstream`으로 프록시합니다(토큰 없음, `Cookie`·`Authorization` 제거). 설정이 없으면 503 `APP_NOT_DEPLOYED`, 저장소 장애는 503 `REGISTRY_UNAVAILABLE`입니다.
- API 요청 `/app/{app}/api/{api}/*`: 그 앱의 `apis`에 있는 API만 허용합니다(아니면 403 `API_NOT_ALLOWED`). API 카탈로그 레코드의 `scopes`로 MSAL `acquireTokenSilent`를 호출합니다. 본문은 1 MiB까지 허용하며, 앱·API 접두사를 제거한 경로와 쿼리를 API upstream으로 전달합니다.

token 취득 실패 처리:

| 실패 | 응답 |
|---|---|
| 세션 없음/만료, 상호작용 필요 | 문서 이동은 로그인으로 302, fetch는 401 `AUTH_REQUIRED` + `loginUrl` |
| 쿠키 로그인 후 2분 이내에도 상호작용 필요 | 403 `AUTH_INTERACTION_REQUIRED`(로그인 반복 방지) |
| 개발 세션에서 상호작용 필요 | 게이트웨이 401 `DEV_SESSION_INVALID` → 로컬 Vite 플러그인이 재페어링 요청 |
| API 동의 누락 | 403 `CONSENT_REQUIRED` ([게이트웨이 앱의 위임 권한·동의 설정](registry-app-api-registration-guide.md#8-새-api의-entra-위임-권한과-동의)) |
| 그 외 | 502 `TOKEN_UNAVAILABLE` |

프록시는 브라우저가 보낸 `Cookie`, `Authorization`, `Forwarded`, `X-Forwarded-*`를 제거하고 API 요청에만 새 `Authorization: Bearer`를 넣습니다. 업스트림의 `Set-Cookie`도 제거합니다. API가 자체적으로 401 또는 403을 반환했다면 게이트웨이의 `{ code }` 오류와 구분해 대상 API의 토큰 검증(`aud`, 발급자, 서명, 만료)과 인가(`scp`, 사용자·그룹 정책)를 확인합니다.

## 로그아웃과 개발 세션

운영 앱의 form이 `POST /auth/logout`을 보내면 게이트웨이는 같은 출처 요청만 허용하고 세션과 그 세션에 연결된 개발 세션을 폐기한 뒤 Entra 로그아웃으로 이동합니다. 반면 로컬 Vite에서 로그아웃하면 플러그인 메모리의 개발 자격증명만 지워지고 게이트웨이 로그인은 유지됩니다. [개발 세션 수명과 취소](client-app-development-guide.md#개발-세션-수명과-취소)를 참고하세요.

## 인증 방식 선택

| 호출 | 인증 방식 | 적용 범위 |
|---|---|---|
| 브라우저 → 게이트웨이 | HttpOnly 세션 쿠키 | 현행. 브라우저용 별도 Entra 앱 등록이나 API 액세스 토큰이 필요하지 않습니다. |
| 게이트웨이 → 등록 API | 사용자 위임 액세스 토큰 | 현행. Authorization Code + PKCE로 로그인한 사용자 세션에서 API별 audience와 `scopes`에 맞는 토큰을 얻습니다. 다른 API audience에 같은 토큰을 재사용하지 않습니다. |
| 독립 API A → API B | OBO(On-Behalf-Of) | 사용자 신원을 유지하는 서비스 체인이 필요할 때 검토합니다. 중간 API가 받은 사용자 토큰을 Entra에서 다른 audience의 토큰으로 교환하는 방식으로, 현재 게이트웨이에는 구현되어 있지 않습니다. |
| 사용자 없는 배치·동기화·이벤트 처리 | Managed Identity 또는 app-only | 사용자 위임 API 경로와 분리하고 필요한 앱 권한이나 리소스 역할만 부여합니다. 현행 배포의 관리 ID는 이미지 pull·Key Vault·Table 접근에 쓰이며, 카탈로그에서 `auth: managed-identity`로 지정한 API(예: Azure OpenAI)만 관리 ID 토큰으로 호출합니다([관리 ID 인증 API](registry-app-api-registration-guide.md#81-관리-id-인증-api)). |

게이트웨이가 API 여러 개를 **직접** 호출한다는 이유로 OBO를 도입할 필요는 없습니다. FIC와 secret은 모두 confidential client 인증 용도이며, 사용자 위임 토큰을 app-only 토큰으로 바꾸지 않습니다. OBO를 도입할 때는 중간 API의 downstream 위임 권한·동의, 토큰 캐시, 재인증과 교환 실패 처리를 검토하세요.

토큰의 scope는 API 기능 권한이지 사용자별 데이터 접근 권한을 대신하지 않습니다. API가 역할·그룹·업무 정책으로 사용자를 인가한 뒤 DB 조회 범위에 필터 또는 Row-Level Security를 적용하세요. DB 연결용 관리 ID는 서비스의 신원이며 사용자 신원과는 별개입니다. 감사 로그에는 사용자와 처리 결과를 남기되 토큰·쿠키·시크릿은 남기지 않습니다.

## 운영 보안과 진단

- 게이트웨이는 외부, 정적 앱은 내부 ingress입니다. `/healthz`는 로그인 없이 확인할 수 있습니다. 정적 앱과 관리 화면이 같은 출처이므로 검토하지 않은 앱을 관리자 세션으로 열지 않습니다. [신뢰 경계](../gateway/README.md#신뢰-경계)를 참고하세요.
- `fic`에서 로그인이나 갱신이 실패하면 ACA에 연결된 UAMI client ID와 [Web 앱 FIC의 issuer·subject·audience](app-deployment-guide.md#fic-전환과-복귀)를 확인합니다. `AADSTS70021`은 등록 직후 전파 지연일 수도 있습니다. 오류 식별자만 기록하고 JWT·code·secret·원본 예외는 남기지 않습니다.
- MSAL은 사용자 캐시 조회 전에도 `api://AzureADTokenExchange/.default` assertion을 요청할 수 있습니다. 관리 ID 토큰 캐시와 세션별 사용자 캐시는 별개입니다. 콜백 실행이나 `/auth/me` 성공만으로 refresh token 교환을 판정하지 않습니다.
- `secret` 모드만 Key Vault 참조를 사용하고 로컬은 `.env`에만 둡니다. 레지스트리 Storage는 공유 키 없이 관리 ID(`Storage Table Data Contributor`)로 접근합니다.
- 로그인 콜백의 400 `LOGIN_FAILED`는 Entra 로그인 로그와 게이트웨이 오류 사유에서 앱 할당·조건부 액세스·동의·콜백 URI·세션 쿠키를 구분합니다. 토큰, 쿠키, 인가 코드가 담긴 콜백 URL과 HAR 원본은 공유하지 않습니다.

## 구현 위치

| 동작 | 위치 |
|---|---|
| SPA의 세션 조회·401 처리 | [`session.ts`](../apps/starter-template/src/gateway/session.ts), [`client.ts`](../apps/starter-template/src/gateway/client.ts), [`AccountProfile.tsx`](../apps/starter-template/src/AccountProfile.tsx) |
| 로그인·callback·세션·프록시 | `gateway/src/server.mjs`, `gateway/src/auth.mjs`, `gateway/src/sessions.mjs`, `gateway/src/proxy.mjs` |
| 레지스트리 저장소·검증 | `gateway/src/registry/` |
| 개발 페어링 | [`pairing.mjs`](../gateway/src/pairing.mjs), [내장 Vite 플러그인](../apps/starter-template/packages/gateway-dev/README.md) |
| 레지스트리 초기 데이터 | `gateway/scripts/seed-registry.mjs`, `gateway/registry.sample.json` |
| 인프라 | `infra/gateway.bicep`, `infra/registry.bicep`, `infra/app.bicep` |
