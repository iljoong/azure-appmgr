# Dashboard API 호출과 Authorization 헤더 흐름

Dashboard가 `pgapi` API를 호출할 때 `Authorization: Bearer` 헤더가 어디서 만들어지는지 요청 단위로 설명합니다. Todos도 같은 흐름이며 대상 API가 `todo`이고 경로가 `api/todo/api/todos`입니다. 로그인과 세션은 [Gateway 인증 흐름](dashboard-gateway-auth-flow.md), 앱 계약은 [클라이언트 앱 개발 가이드](client-app-gateway-token-guide.md)를 참고하세요.

핵심: **브라우저와 정적 앱은 Authorization 헤더를 만들지 않습니다.** Gateway가 세션 쿠키로 사용자를 확인하고 API 요청에만 token을 붙입니다.

```mermaid
sequenceDiagram
    participant B as 브라우저(Dashboard SPA)
    participant G as Gateway
    participant R as 레지스트리(캐시)
    participant N as dashboard(nginx)
    participant E as Entra ID
    participant P as pgapi
    B->>G: GET /app/dashboard/ + 세션 쿠키
    G->>R: dashboard 앱 조회
    G->>N: GET /app/dashboard/ (토큰 없음)
    B->>G: POST /app/dashboard/api/pgapi/api/rows + 세션 쿠키
    G->>R: 앱·API 카탈로그 조회(apis에 pgapi 포함?)
    G->>E: acquireTokenSilent(api.scopes) (MSAL cache/refresh)
    G->>P: POST /api/rows + Authorization: Bearer <token>
    P-->>G: 응답
    G-->>B: 응답(Set-Cookie 제거)
```

## 1. 브라우저의 요청

SPA는 `fetch('api/pgapi/api/rows', ...)`처럼 **앞에 `/`가 없는 상대 경로**를 씁니다. 페이지가 `/app/dashboard/`이므로 실제 요청은 `POST https://<gateway>/app/dashboard/api/pgapi/api/rows`이며 `Cookie`만 있고 `Authorization`은 없습니다. 형식은 `/app/{app}/api/{api}/<API 경로>`입니다. Todos는 `api/todo/api/todos`입니다. 사용자 표시는 `GET /auth/me`입니다.

## 2. Gateway의 처리

1. 세션 쿠키로 세션을 찾습니다. 없으면 401 `AUTH_REQUIRED`(`loginUrl` 포함)이고 SPA는 최상위 창을 `loginUrl`로 이동합니다.
2. 레지스트리의 앱 레코드로 활성 여부, 접근 권한(`access`/`members`), `apis`에 `pgapi`가 있는지 확인합니다(아니면 403 `API_NOT_ALLOWED`). POST는 `Origin`도 검사합니다(403 `ORIGIN_NOT_ALLOWED`).
3. API 카탈로그의 `scopes`로 `acquireTokenSilent`를 호출해 token을 얻습니다. 동의 누락은 403 `CONSENT_REQUIRED`, 상호작용 필요는 로그인 이동(401/302) 또는 로그인 직후 403 `AUTH_INTERACTION_REQUIRED`, 그 밖은 502 `TOKEN_UNAVAILABLE`입니다.
4. 브라우저의 `Cookie`·`Authorization`·`Forwarded`·`X-Forwarded-*`를 제거하고 `Authorization: Bearer <token>`을 넣어 API upstream으로 `/app/{app}/api/{api}` 접두사를 뗀 경로(`/api/rows`)로 전달합니다. 본문은 1MB까지입니다. API 응답의 `Set-Cookie`는 제거합니다.

정적 요청(`/app/dashboard/...`)은 같은 세션 검사를 거치지만 token 없이 앱의 `staticUpstream`(nginx)으로 갑니다.

## 3. API의 책임

pgapi는 `Authorization` 헤더의 JWT에서 서명, `aud`, 발급자, `scp`를 검증하고 권한을 판단합니다. 401은 token 검증 실패, 403은 권한 부족입니다. 이 응답은 Gateway를 거쳐 브라우저에 그대로 전달되며, 상세 token 값은 노출되지 않습니다. Gateway 자체 오류는 `{ code }` 형식이고 `Cache-Control: no-store`입니다.

## 4. 로컬 개발

로컬 Vite 서버는 같은 상대 경로를 plugin을 통해 배포된 Gateway로 보냅니다. 브라우저 코드는 여전히 token을 만들지 않으며, plugin이 `X-Gateway-Dev-Session`(불투명 개발 자격증명)을 붙이면 Gateway가 위와 같이 API token을 취득해 전달합니다. 페어링 방법과 개발자 권한(`members` 또는 `Gateway.Admin`)은 [클라이언트 앱 개발 가이드 4장](client-app-gateway-token-guide.md#4-로컬-개발개발-페어링)을 참고하세요.

## 5. 문제 확인

| 증상 | 확인할 항목 |
|---|---|
| 401 `AUTH_REQUIRED` | 세션이 없거나 만료됨. `loginUrl`로 이동 |
| 403 `API_NOT_ALLOWED` | 앱 레코드의 `apis`에 해당 API가 있는지 관리 화면에서 확인 |
| 403 `CONSENT_REQUIRED` | Gateway 앱 등록의 위임 권한·관리자 동의, API 카탈로그 `scopes` |
| 403 `AUTH_INTERACTION_REQUIRED` | 로그인 직후에도 상호작용이 필요함. 동의·조건부 액세스를 Entra 로그인 로그에서 확인 |
| 502 `TOKEN_UNAVAILABLE` | Entra 또는 네트워크 문제. Gateway 로그 확인 |
| API가 401/403 | Gateway를 통과한 뒤 API의 token 검증(`aud`, 발급자)·권한(`scp`) |
