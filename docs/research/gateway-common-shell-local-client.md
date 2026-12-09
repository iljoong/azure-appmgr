# Cloud Gateway 공통 셸과 로컬 Client 연동 설계 검토

> **보관용 · 미채택 설계안.** 아래 `현재`는 검토 당시 Dashboard Node 서버를 뜻한다.
> iframe + postMessage와 공통 셸 HTML 주입 대신 개발 페어링과 Vite 프록시를 채택했다.
> [선택 근거와 현재 구현](single-gateway-bff-local-dev-design.md#구현-현황),
> [로컬 개발·페어링 절차](../../manual/client-app-development-guide.md#스타터로-페어링하기)를 참고한다.

## 1. 문서 목적

이 문서는 다음 두 요구사항을 함께 검토한 결과를 정리한다.

1. Gateway가 앱 이름, 로그인 상태, 사용자 이름, 로그아웃 버튼을 공통으로 제공한다.
2. 로컬에서 실행 중인 Client 앱을 Cloud Gateway의 로그인 세션과 공통 셸 아래에 연결한다.

여기서 말하는 CMR 방식은 Microsoft Copilot Managed Runtime(CMR)을 도입한다는 뜻이
아니다. CMR Local Play의 **공개 HTTPS 호스트가 개발자 브라우저의 `localhost` 앱을
iframe으로 여는 방식**만 현재 BFF Gateway에 유사하게 구현하는 방안이다.

> 결론: 구현 가능하다.  
> Cloud Gateway가 직접 `localhost:5173`에 접속하는 방식은 사용할 수 없고,
> 개발자 브라우저가 Cloud Gateway를 연 뒤 그 안의 iframe이 `localhost:5173`에
> 직접 접속해야 한다.

## 2. 현재 구조

현재 운영 구조는 다음과 같다.

```text
브라우저
  │  Gateway HttpOnly 세션 쿠키
  ▼
Gateway (external ingress)
  │  Authorization: Bearer <access-token>
  ▼
Dashboard Client 서버 (internal ingress)
  │  Bearer 전달
  ▼
PostgreSQL Dashboard API
```

현재 구현에서 각 구성요소는 다음 책임을 가진다.

| 구성요소 | 현재 책임 |
|---|---|
| Gateway | Entra 로그인, 세션, MSAL token cache, route별 scope, upstream proxy |
| Dashboard SPA | 사용자 이름과 로그인/로그아웃 버튼 표시, 세션 조회, API 401 처리 |
| Dashboard Node 서버 | Gateway가 넣은 Bearer 토큰을 `api/me`와 `API_HOST`에 사용 |
| 브라우저 | Gateway HttpOnly 쿠키를 사용. access token은 직접 보관하지 않음 |

관련 구현 위치는 다음과 같다.

| 동작 | 구현 위치 |
|---|---|
| Gateway 로그인, callback, 세션 확인 | `gateway/src/server.mjs` |
| upstream 요청과 Bearer 주입 | `gateway/src/proxy.mjs` |
| route 및 scope 구성 | `gateway/src/config.mjs` |
| Entra token 획득 | `gateway/src/auth.mjs` |
| Client 세션 조회와 로그인 이동 | `src/session.ts` |
| Client 사용자 이름과 로그인/로그아웃 UI | `src/App.tsx` |
| Client API 요청과 401 처리 | `src/dashboard-api.ts` |
| 로컬 Azure CLI token 주입 | `server/dev-token.mjs` |
| Vite 개발 서버 통합 | `server/index.mjs`, `vite.config.ts` |

현재 Gateway proxy는 upstream 응답을 변환하지 않고 그대로 스트리밍한다. 따라서
공통 헤더를 Client HTML에 삽입하려면 `gateway/src/proxy.mjs`에 선택적인 HTML 변환
기능을 추가해야 한다.

## 3. 현재 로컬 개발 방식

현재에는 두 개발 방식이 있다.

| 방식 | 주소 | 인증 |
|---|---|---|
| L1 | `http://localhost:8080/app/dashboard1/` | 로컬 Gateway 세션 |
| L2 | `http://localhost:5173/` | Dashboard 개발 서버가 Azure CLI token을 주입 |

L1은 운영 구조와 가장 비슷하지만 로컬 Gateway도 별도로 실행해야 한다. L2는 Client와
API 개발에는 편리하지만 Gateway 공통 헤더, Gateway 사용자 정보, 로그아웃 흐름을
검증할 수 없다.

Cloud Gateway의 `GATEWAY_ROUTES` upstream을
`http://localhost:5173`으로 설정하는 방식은 동작하지 않는다. Cloud Gateway에서
`localhost`는 개발 PC가 아니라 Gateway Container App의 loopback 주소를 의미한다.

## 4. 목표 구조

운영과 로컬 개발의 목적은 다르므로 다음 두 구조를 나누어 적용하는 것이 적합하다.

### 4.1 운영: 같은 출처의 공통 셸

운영 Client는 기존처럼 Gateway의 `/app/{name}/` 아래에서 reverse proxy로 제공한다.
Gateway가 upstream HTML 응답에 공통 헤더를 삽입한다.

```text
https://<gateway>/app/dashboard1/
  ┌──────────────── Gateway 공통 헤더 ────────────────┐
  │ 앱 이름 | 사용자 이름 | 로그아웃                    │
  ├──────────────── Client 내용 ─────────────────────┤
  │ Dashboard 화면                                   │
  └─────────────────────────────────────────────────┘
```

운영에서는 iframe보다 HTML 주입 방식이 적합하다. 주소, 접근성, 모바일 높이, 같은 출처
쿠키, CSP와 같은 측면에서 reverse proxy 구조를 유지하는 것이 단순하다.

### 4.2 로컬 개발: Cloud Gateway 셸과 localhost iframe

개발 중에는 Cloud Gateway가 셸을 제공하고, 개발자 브라우저가 로컬 Client를 iframe으로
연결한다.

```text
브라우저
  ├─ https://<gateway>/dev/dashboard1/
  │    ├─ Gateway 로그인 및 공통 헤더
  │    ├─ 사용자 세션 확인
  │    └─ postMessage API bridge
  │
  └─ http://localhost:5173/
       └─ 로컬 Vite Client 및 HMR
```

예상 URL은 다음과 같은 형태가 될 수 있다.

```text
https://<gateway>/dev/dashboard1/
  ?localAppUrl=http%3A%2F%2Flocalhost%3A5173%2F
```

이 URL은 CMR의 파라미터를 그대로 사용하는 것이 아니라, 같은 사용 패턴을 자체
BFF Gateway에 구현하는 예다. 현재 운영 route인 `/app/{name}/`는 유지하고 개발
route를 `/dev/{name}/`로 분리하는 방안이 안전하다.

## 5. 로그인과 iframe의 역할 분리

### Gateway가 담당하는 역할

- anonymous 사용자일 때 `/auth/login`으로 이동
- 로그인 후 원래 `/dev/{name}/...` 주소로 복귀
- `session.user`에서 사용자 이름을 읽어 공통 헤더에 표시
- 앱 `displayName` 표시
- `POST /auth/logout` 처리
- 세션 만료 시 최상위 페이지를 로그인 경로로 이동
- Client가 사용할 API bridge 제공

### Client가 더 이상 담당하지 않을 역할

- 사용자 이름 표시
- 로그인 버튼
- 로그아웃 버튼
- iframe 내부에서 `/auth/login`으로 직접 이동
- access token 또는 Gateway 쿠키 보관

Client에는 새로고침, 테마, API 연결 상태, 필터와 같은 앱 고유 기능만 남긴다.

### 보존할 Client 동작

Client가 Gateway에서 완전히 독립해지는 것은 아니다. Client는 다음 최소 계약을
계속 필요로 한다.

- `api/me` 또는 동등한 방법으로 인증 완료 여부 확인
- `api/rows` 요청 수행
- 401이 발생하면 UI를 성공 상태로 유지하지 않고 정지
- 상대 경로 또는 공통 request adapter 사용

로그인 UI는 Gateway가 담당하더라도 인증 상태 확인은 API 초기화 계약으로 유지할 수
있다.

## 6. 로컬 API bridge

iframe이 `localhost:5173` 출처이고 Gateway는 `https://<gateway>` 출처이므로,
iframe 안의 `fetch('api/rows')`를 그대로 두면 요청은 로컬 Dashboard 서버로 간다.
Cloud Gateway의 HttpOnly 쿠키도 iframe JavaScript에서 직접 사용할 수 없다.

Cloud Gateway 세션과 token을 그대로 사용하려면 parent window가 API 요청을 대신
보내는 bridge가 필요하다.

```text
localhost iframe
  │  postMessage(request)
  ▼
Cloud Gateway parent page
  │  fetch('/app/dashboard1/api/rows') + same-origin cookie
  ▼
기존 Gateway handleApp()
  │  Authorization: Bearer <access-token>
  ▼
기존 Dashboard 서버
  │  Bearer 전달
  ▼
PostgreSQL Dashboard API
```

이 방식에서는 다음 특성이 유지된다.

- Bearer token은 iframe과 localhost 서버에 노출되지 않는다.
- Cloud Gateway의 `SameSite=Lax` 쿠키를 `SameSite=None`으로 변경하지 않는다.
- cross-origin credentialed CORS가 필요하지 않다.
- 기존 `Origin` 검사, MSAL token 갱신, route scope 처리를 재사용한다.
- iframe에서 요청한 API body와 응답 상태만 parent-child 사이에 전달한다.

### bridge 요청 예시

```javascript
{
  channel: "<one-time-channel-id>",
  id: "<request-id>",
  type: "gateway-request",
  request: {
    method: "POST",
    path: "api/rows",
    headers: { "content-type": "application/json" },
    body: { dataset: "dashboard_notices" }
  }
}
```

parent는 다음 검증 후 기존 `/app/{name}/api/*`에 요청한다.

- `event.origin`이 iframe의 정확한 origin과 같은지
- `event.source`가 등록한 iframe의 `contentWindow`와 같은지
- `channel`이 현재 셸에서 발급한 값과 같은지
- `requestId`가 중복되지 않는지
- `method`가 허용된 GET, POST인지
- path가 해당 앱의 허용 API 접두사에 속하는지
- body 크기가 제한 범위 안인지
- 요청이 완료되기 전에 timeout되는지

bridge 응답에는 status, body, 필요한 응답 header만 넣고, `Set-Cookie`,
`Authorization`, Gateway 내부 header는 포함하지 않는다.

## 7. Client 수정 방안

### 권장: 작은 공통 transport adapter

각 Client 앱이 직접 postMessage 구현을 갖기보다는 다음과 같은 공통 transport
계층을 제공하는 편이 좋다.

```text
공통 Gateway bridge client
  ├─ embedded local mode 감지
  ├─ parent와 handshake
  ├─ fetch 호환 요청 전송
  ├─ timeout 및 requestId 관리
  └─ 401 세션 만료 신호 처리
```

이를 Vite plugin 또는 작은 npm package 형태로 제공하면 Client에는 다음 한 줄 정도만
필요하게 할 수 있다.

```ts
gatewayLocalDev({ app: 'dashboard1' })
```

현재 앱에서는 `src/dashboard-api.ts`의 상대 `fetch('api/rows')`와 `src/session.ts`의
`fetch('api/me')`가 이 adapter를 사용하도록 연결한다. 전역 `fetch`를 덮어쓰는
방식은 빠른 프로토타입에는 유용하지만 다른 network 호출까지 가로채지 않도록
명시적인 request helper가 더 안전하다.

### App UI 변경

`src/App.tsx`의 `masthead`에서 다음을 제거한다.

- Gateway가 표시하는 앱 이름과 중복되는 h1
- `user` 이름
- 로그인 버튼
- 로그아웃 form

다음은 그대로 유지한다.

- API 연결 상태와 오류 로그
- 새로고침
- 다크/라이트 모드
- 화면 고유의 부제, 필터 또는 페이지 설명

운영 reverse proxy HTML 주입과 로컬 iframe 개발 모두 같은 공통 셸을 사용하게 되면
Dashboard가 어느 환경에서 실행되는지에 따른 인증 UI 분기가 사라진다.

현재 Dashboard는 단일 페이지이므로 기존 `masthead`의 h1을 Gateway 공통 헤더로 옮기고,
남은 영역은 Client 고유 toolbar로 줄이는 편이 자연스럽다. 향후 여러 페이지가 있는
Client는 앱 이름을 Gateway가 담당하고, Client는 현재 화면 제목만 표시할 수 있다.

### 인증 만료 처리

운영 HTML 주입 모드에서는 Gateway가 삽입한 공통 스크립트가 `/auth/me`를
`focus`와 `pageshow` 때 확인할 수 있다. 로컬 bridge 모드에서는 parent가 API 요청의
401을 직접 확인해 최상위 창을 로그인 페이지로 이동한다.

다음 동작은 iframe 내부에서 하면 안 된다.

```text
iframe.location = '/auth/login?...'
```

iframe만 Entra 로그인 화면으로 이동하면 공통 헤더가 사라지거나 중첩 iframe이 생길 수
있다. 재로그인은 항상 Gateway parent의 `window.location`에 적용한다.

## 8. Gateway 코드 변경

### 8.1 서버 라우팅

`gateway/src/server.mjs`에 다음 개발 route를 추가한다.

```text
GET /dev/{name}/?localAppUrl=<loopback-url>
```

요청 처리는 다음 순서다.

1. route 이름이 현재 `GATEWAY_ROUTES`에 존재하는지 확인
2. 현재 Gateway 세션 확인
3. 세션이 없으면 `/auth/login?returnTo=<현재 URL>`로 리디렉션
4. `localAppUrl` 파싱 및 loopback 검증
5. 사용자 정보와 앱 표시 이름을 HTML escape
6. iframe과 bridge 스크립트가 포함된 Gateway 셸 반환

`proxyRequest()`는 이 route에 사용하지 않는다. 이 endpoint는 Gateway가 직접 HTML을
생성한다.

### 8.2 route 설정

현재 `GATEWAY_ROUTES`에는 `name`, `upstream`, `scopes`가 있다. 다음 필드를
선택적으로 추가할 수 있다.

```json
{
  "name": "dashboard1",
  "displayName": "공공 ICT 사업 대시보드",
  "upstream": "https://...",
  "scopes": ["api://..."],
  "localDevEnabled": true
}
```

기존 운영 route의 의미는 바꾸지 않는다. `localDevEnabled`가 false이면 `/dev` route는
404 또는 403으로 거부한다.

### 8.3 공통 셸 모듈

다음 로직은 `gateway/src/server.mjs`에서 분리해 공통 모듈로 둔다.

```text
gateway/src/shell.mjs
  ├─ renderAppHeader()
  ├─ renderProxiedAppShell()
  ├─ renderLocalAppShell()
  └─ renderBridgeBootstrap()
```

운영 HTML 주입과 로컬 iframe 셸이 같은 헤더 markup, 스타일, 사용자 표시 규칙을
사용해야 한다. 사용자 이름과 앱 이름은 반드시 HTML escape한 뒤 렌더링한다.

### 8.4 운영 HTML 주입

운영 `/app/{name}/` 응답에서 `text/html`이고 인증된 GET/HEAD 요청이면 Gateway가
`<body>` 바로 뒤 공통 헤더를 삽입한다.

필요한 처리 항목은 다음과 같다.

- 전체 HTML을 스트리밍하지 않고 필요한 첫 응답만 버퍼링
- `content-encoding`이 적용된 HTML은 변환 전에 압축 해제 또는 upstream의 압축 요청 제거
- 기존 `Content-Length` 제거 또는 변환 후 다시 계산
- 사용자별 헤더가 포함되므로 `Cache-Control: private, no-store` 유지
- 업스트림 ETag와 변환된 HTML 사이의 불일치 방지
- CSP에 Gateway shell script와 stylesheet origin 허용
- HTML 외 JS, CSS, 이미지, API 응답은 기존처럼 스트리밍
- 실패 시 상세 token, 계정 정보, upstream HTML을 오류 화면에 노출하지 않기

현재 Dashboard Node 서버가 HTML 압축을 하지 않으므로 첫 구현에서는 영향이 제한적이나,
미래 upstream 변경까지 고려해 response transform을 명시적으로 구현하는 것이 좋다.

## 9. Vite와 로컬 Client 서버 변경

### 9.1 base path

Cloud Gateway 셸의 iframe은 `http://localhost:5173/`을 사용하므로 로컬 개발 시
`APP_BASE_PATH`는 `/`여야 한다.

```dotenv
APP_BASE_PATH=/
```

운영과 같은 경로를 로컬 Gateway로 검증하는 기존 L1에서는
`APP_BASE_PATH=/app/dashboard1/` 설정을 계속 사용할 수 있다. 두 실행 profile을
환경 파일이나 npm script로 구분하면 된다.

### 9.2 HMR

브라우저 iframe이 localhost에 직접 연결하므로 Vite의 HTTP 및 WebSocket HMR 연결도
localhost로 직접 간다. 따라서 Cloud Gateway에 WebSocket proxy 지원을 추가하지 않아도
된다. 이것이 Cloud Gateway가 localhost upstream을 직접 프록시하는 방식보다 CMR형
iframe 방식이 개발에 유리한 지점이다.

### 9.3 DEV_API_SCOPE

다음 두 모드를 분리한다.

| 모드 | `DEV_API_SCOPE` |
|---|---|
| L2: Client 단독 개발 | 필요. Dashboard 개발 서버가 Azure CLI token 주입 |
| Cloud shell + bridge | 불필요. parent가 Cloud Gateway 세션과 token 사용 |

Cloud shell의 Client adapter가 bridge를 활성화하면 상대 `api/*` 요청이 localhost
Node 서버에 도달하지 않아야 한다. bridge가 초기화되지 않은 상태에서는 API 호출을
성공처럼 간주하지 말고 명시적인 오류를 표시해야 한다.

이 bridge 모드에서 API 요청은 parent가 Cloud Gateway의 현재
`/app/dashboard1/api/*` route로 보내므로, 실제 upstream은 Cloud Gateway에 배포된
Dashboard Node 서버다. 따라서 localhost에서 수정한 React UI는 즉시 검증할 수 있지만
`server/index.mjs`의 API relay 로직 수정은 이 route에서 검증되지 않는다. server-side
변경까지 확인해야 한다면 기존 L1/L2를 병행하거나 Cloud Gateway의 개발 upstream을
별도 터널 주소로 구성해야 한다.

### 9.4 iframe 허용

로컬 Dashboard 개발 서버는 dev mode에서 Cloud Gateway origin을 프레이밍하도록
허용해야 한다.

예:

```text
Content-Security-Policy: frame-ancestors 'self' https://<gateway-origin>
```

현재 Node 개발 서버에는 제한적인 CSP가 설정되어 있지 않으므로 동작 가능성이 높지만,
향후 CSP 추가에 대비해 Cloud Gateway origin을 명시적으로 설정하는 편이 안전하다.
운영 Client에서는 이 헤더를 임의로 넓게 열지 않는다.

## 10. 브라우저와 네트워크 동작

Cloud HTTPS 페이지에서 `http://localhost` iframe을 열 수 있으려면 다음 조건이 필요하다.

- 최근 Chrome 또는 Edge
- 사용자 또는 조직이 허용한 Local Network Access
- Gateway iframe의 `allow="local-network-access"` permission delegation
- 로컬 서버가 개발자 브라우저에서 실제로 접근 가능한 상태

이 방식은 원격 서버에서 로컬 PC에 접근하는 것이 아니라 **브라우저가 로컬 포트에
접근**하는 것이다. 따라서 원격 개발 컨테이너나 Codespaces에서는 Container 내부의
`localhost`가 아니라 개발자 브라우저가 접근할 수 있는 포트 포워딩 주소를 사용하거나,
별도의 localhost tunnel 방식이 필요하다.

## 11. 보안 고려사항

### local URL 검증

`localAppUrl`은 다음 조건을 충족해야 한다.

- protocol은 `http:` 또는 `https:`
- hostname은 `localhost`, `127.0.0.1`, `[::1]`
- username과 password 없음
- fragment 없음
- query는 원칙적으로 없음
- 허용할 경우 path는 `/` 또는 사전에 허용한 접두사
- 제어 문자, protocol-relative URL, 임의 외부 origin 거부
- 필요 시 port allowlist 사용

외부 HTTPS tunnel 주소를 추가로 허용하려면 별도의 명시적인 개발 모드와 URL
allowlist가 필요하다.

### postMessage 보안

- iframe origin을 정확히 비교
- `event.source`를 정확히 비교
- 랜덤 channel ID로 셸 연결
- `targetOrigin`에 와일드카드 `*` 사용 금지
- API path와 method allowlist 적용
- request body와 response의 크기 제한
- timeout 및 channel close 처리

### token과 cookie 경계

- Bearer token을 postMessage에 넣지 않는다.
- Gateway session cookie를 postMessage에 넣지 않는다.
- iframe에 `Authorization` header를 설정하지 않는다.
- parent만 Gateway same-origin API를 호출한다.
- upstream `Set-Cookie`는 현재처럼 제거한다.
- Client 오류에는 token, client secret, MSAL 내부 정보가 노출되지 않는다.

### 기능 노출 제한

이 기능은 모든 운영 사용자에게 필요한 기능이 아니다. 다음 중 하나로 제한한다.

- 별도 개발용 Gateway 배포
- `ENABLE_LOCAL_APP_SHELL=false` 운영 기본값
- Gateway 앱 role 또는 개발자 allowlist 확인
- 관리자가 승인한 개발 app route만 `localDevEnabled` 허용

현재 Gateway 세션에는 role 정보가 저장되지 않으므로 역할 기반 제한을 적용하려면
`completeLogin()`에서 필요한 claims를 세션에 추가해야 한다. 별도 개발 Gateway를
사용할 수 있다면 가장 단순하고 운영 위험도 낮다.

## 12. 변경 영향

| 영역 | 변경 수준 | 주요 영향 |
|---|---:|---|
| Gateway server routing | 중간 | `/dev/{name}/` route와 인증 처리 추가 |
| Gateway shell UI | 중간 | 공통 헤더, iframe, CSP, 사용자/로그아웃 렌더링 |
| Gateway API bridge | 중간~큼 | parent-child request protocol 및 보안 검증 |
| Gateway production proxy | 중간 | HTML 응답 변환, content header 재계산 |
| Client 인증 UI | 작음~중간 | 로그인/로그아웃/사용자 이름 제거 |
| Client API transport | 중간 | `api/me`, `api/rows` 공통 adapter 적용 |
| Vite plugin | 중간 | 개발에서 bridge bootstrap 주입 |
| Dashboard Node 서버 | 작음 | dev iframe CSP 설정, 기존 L2 유지 |
| Entra 앱 등록 | 없음 | Cloud Gateway 콜백 origin과 scope 유지 |
| `infra/gateway-routes.json` | 선택 | display name과 개발 기능 flag 추가 시만 변경 |
| ACA ingress와 app upstream | 없음 | 운영 route는 기존 internal upstream 유지 |
| HMR | 없음 | localhost WebSocket을 Gateway 거치지 않고 사용 |

현재 BFF 인증 방식 전체를 교체하는 작업은 아니다. 기존 Entra 인증, HttpOnly
세션, MSAL token cache, route별 scope, Dashboard token relay는 그대로 사용한다.
추가되는 핵심은 Gateway 공통 셸과 development bridge다.

## 13. 단계별 구현 권장

### 1단계: UI 셸 PoC

- `/dev/{name}/` Gateway page 추가
- loopback iframe과 Local Network Access 설정
- 공통 헤더, 사용자 이름, 로그아웃 버튼 표시
- API는 임시로 기존 L2 Azure CLI token 사용
- HMR 동작 확인

이 단계는 공통 셸과 브라우저의 localhost 연결이 가능한지만 검증한다.

### 2단계: Cloud Gateway API bridge

- parent-child handshake 추가
- `api/me`, `api/rows`를 Gateway parent fetch로 전달
- iframe에서 `src/session.ts`, `src/dashboard-api.ts`가 공통 transport를 사용
- `DEV_API_SCOPE` 없이 데이터 조회 검증
- 401을 최상위 로그인 이동으로 연결

### 3단계: Client 인증 UI 제거

- `App.tsx`의 로그인, 로그아웃, 사용자 이름 제거
- Client는 세션 UI가 아니라 인증 완료 여부만 사용하는 구조로 정리
- L2에는 개발용 오류 안내를 별도로 유지

### 4단계: 운영 `/app` 공통 헤더

- `gateway/src/proxy.mjs`에 `text/html` response transform 추가
- route `displayName`과 공통 헤더 적용
- `Content-Length`, `Content-Encoding`, ETag, cache, CSP 테스트
- 여러 Client 앱이 동일 셸을 공유하는지 검증

### 5단계: 접근 통제와 운영화

- `/dev`를 개발 Gateway 또는 developer role로 제한
- 개발 route에 대한 로그 및 요청량 제한 검토
- Gateway 단일 replica 제약과 배포 시 세션 초기화 문서화
- 공유 session store는 현재 개발 기능의 필수 조건이 아니며 기존 확장 과제로 유지

## 14. 테스트 항목

### Gateway

- 미로그인 `/dev/dashboard1/`이 올바른 `returnTo`로 로그인 이동
- 로그인 후 같은 local URL로 복귀
- 외부 origin의 `localAppUrl` 거부
- credentials, fragment, control character가 포함된 URL 거부
- 사용자 이름과 앱 이름의 HTML escape
- `localDevEnabled=false` route 거부
- 로그아웃이 parent에서 동작하고 iframe으로 제한되지 않음
- 세션 만료 또는 token 획득 실패 시 최상위 로그인 이동

### bridge

- 정상 GET 및 POST
- 동일한 `requestId` 중복 거부
- 잘못된 origin, source, channel 거부
- 다른 앱 route로의 path 탈출 거부
- 허용되지 않은 method와 oversized body 거부
- timeout 및 iframe 재시작
- 401, 403, 502 응답 status 보존
- body나 header에 token이 포함되지 않음

### Client

- 로그인 UI가 iframe 안에 표시되지 않음
- bridge mode에서 `api/me`, `api/rows`가 localhost 서버가 아닌 parent로 이동
- 401에서 iframe 내부가 아닌 최상위 주소 이동
- Vite HMR과 새로고침 동작
- Cloud shell 없이 L2 단독 개발도 계속 동작
- bridge 초기화 실패 시 성공한 API 조회로 오인하지 않음

### 보안

- iframe `targetOrigin`이 정확한지
- Gateway CSP가 허용한 local origin만 frame으로 로드하는지
- Cloud-to-local iframe에 Local Network Access 권한이 필요한지
- local Dashboard server의 `frame-ancestors`가 허용한 Gateway origin만 포함하는지
- 오류와 로그에 session cookie, token, secret이 남지 않는지

## 15. 결정이 필요한 항목

구현 전 다음 항목을 확정하면 된다.

1. `/dev` 기능을 운영 Gateway에 넣고 개발자만 허용할지, 별도 dev Gateway를 둘지
2. 개발 Gateway가 사전에 정의한 port만 허용할지, 모든 localhost port를 허용할지
3. 운영 공통 헤더는 HTML injection으로 할지, Gateway가 wrapper iframe을 제공할지
4. route의 앱 표시 이름을 `GATEWAY_ROUTES`에 추가할지
5. bridge adapter를 저장소 내부 공통 모듈로 둘지, 별도 package로 배포할지
6. Client의 `api/me` 인증 상태 계약을 유지할지, shell bootstrap event로 대체할지
7. 기존 L2 Azure CLI 인증을 유지한 채 bridge mode를 선택 기능으로 둘지

권장 기본안은 다음과 같다.

> **운영은 기존 reverse proxy와 Gateway HTML 공통 헤더를 유지하고,
> 로컬 개발은 별도의 `/dev` 셸 + localhost iframe + parent postMessage bridge를
> 사용한다.**

이 방식은 현재 Entra 및 token 경계를 유지하면서 Cloud Gateway 세션과 로컬 HMR을
동시에 사용할 수 있고, Client의 공통 인증 UI 책임도 단계적으로 제거할 수 있다.

## 16. 최종 결론

요구한 방식은 CMR을 도입하지 않고도 구현 가능하다. 단, CMR과 동일한 결과를 얻기
위해 필요한 것은 CMR 서비스 자체가 아니라 다음 세 요소다.

1. Cloud Gateway가 인증과 공통 헤더를 담당하는 셸
2. 브라우저가 localhost Client에 직접 연결하는 iframe
3. localhost Client와 Cloud Gateway 사이의 안전한 postMessage API bridge

기존 Gateway의 핵심 인증·token 획득·route proxy는 그대로 재사용할 수 있다. 가장 큰
변경은 Client 인증 UI와 API transport를 공통 셸/adapter로 이동하는 부분이고, 가장 큰
설계 결정은 production `/app` 공통 헤더를 HTML injection으로 구현할지 여부와
local `/dev` 기능의 접근 통제 방식이다.
