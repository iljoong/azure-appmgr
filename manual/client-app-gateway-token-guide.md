# 게이트웨이 클라이언트 앱 개발 가이드

이 문서는 Dashboard와 Todos 같은 정적 앱이 게이트웨이(BFF) 뒤에서 동작하기 위해 지켜야 할 계약, 새 앱 등록, 로컬 개발(개발 페어링), 동의 설정을 설명합니다. 게이트웨이가 Entra 로그인과 토큰 취득을 맡고, 브라우저는 HttpOnly 세션 쿠키만 가집니다. 앱에는 토큰도 서버 코드도 없습니다.

- 기준 구현: [Dashboard](../apps/dashboard/README.md), [Todos](../apps/todos/README.md), [Gateway](../gateway/README.md), [개발 플러그인](../packages/gateway-dev/README.md)
- 관련 문서: [대시보드 게이트웨이 인증 흐름](dashboard-gateway-auth-flow.md), [Authorization 헤더 흐름](dashboard-api-authorization-header-flow.md), [BFF 인증 전략](bff-authentication-strategy.md)

## 1. 구조와 책임

```text
브라우저 ──쿠키──▶ 게이트웨이(external) ──(토큰 없음)──▶ 정적 앱(nginx, internal, 8080)
                          └─ /app/{app}/api/{api}/* ──Bearer──▶ API(pgapi, todo ...)
                          └─ 레지스트리: Azure Table Storage (앱·API 카탈로그, 재배포 없이 변경)
```

| 구성 요소 | 하는 일 | 하지 않는 일 |
|---|---|---|
| 게이트웨이 | Entra 로그인, 세션 쿠키, API별 scope로 토큰 취득, API 요청에 Bearer 주입, 정적 요청 프록시 | 앱 비즈니스 로직 |
| 정적 앱 | `/app/{app}/` 아래 정적 파일 제공, 브라우저에서 상대 경로로 API 호출 | 토큰 저장·조회, MSAL, 서버 코드, 쿠키 발급 |
| 백엔드 API | JWT 검증(aud, scope, 서명)과 권한 판단 | 로그인 |

정적 요청(`/app/{app}/*`)은 토큰 없이 앱의 `staticUpstream`으로, API 요청(`/app/{app}/api/{api}/*`)은 그 앱의 `apis`에 등록된 API의 upstream으로 전달됩니다. 쿠키와 브라우저의 `Authorization`은 업스트림에 전달되지 않습니다.

## 2. 앱 계약

Dashboard와 Todos는 모두 다음 규칙을 지킵니다.

1. `/app/{app}/` base로 빌드합니다. Vite plugin(`@azure-pgapi/gateway-dev`)이 `base`를 설정합니다.
2. API는 `api/{api}/...` **상대 경로**로 호출합니다. 예: Dashboard `api/pgapi/api/rows`, Todos `api/todo/api/todos`. 앞에 `/`를 붙이면 앱 접두사를 벗어나 404가 됩니다.
3. 사용자 표시는 `GET /auth/me`, 로그아웃은 `POST /auth/logout` form을 사용합니다. 게이트웨이 자체 경로(`/auth/...`)만 절대 경로로 씁니다.
4. 401 `AUTH_REQUIRED`(응답의 `loginUrl`)를 받으면 최상위 창을 `loginUrl`로 이동합니다. 403 `CONSENT_REQUIRED`는 메시지로 표시합니다.
5. 앱에는 token, secret, Azure CLI 의존성이 없습니다. 쿠키도 쓰지 않습니다.
6. 이미지는 nginx(`nginxinc/nginx-unprivileged`, 포트 8080)이며 `GET /healthz`가 200, 콘텐츠는 `/app/{app}/`에 있습니다.

## 3. 새 앱 추가

1. `apps/<앱 이름>`에 정적 앱을 만들고 위 계약과 Dashboard/Todos의 `Dockerfile`·`nginx.conf` 구조를 따릅니다. `packages/gateway-dev`를 복사하므로 이미지는 **저장소 루트**에서 `docker build -f apps/<앱>/Dockerfile .`로 빌드합니다.
2. Container App으로 배포합니다(internal ingress, `infra/app.bicep`). 단계별 절차는 [게이트웨이와 앱 Azure 배포 가이드](app-deployment-guide.md#7-새-앱-배포), 매개변수 상세는 [infra/README.md](../infra/README.md)를 따릅니다.
3. 게이트웨이 관리 화면(`/gw/admin`, `Gateway.Admin` 필요)에서 앱을 등록합니다. 앱 이름은 `^[a-z0-9][a-z0-9-]{1,30}$`이고 `auth`, `dev`, `gw`, `api`, `app`, `healthz`는 쓸 수 없습니다. 필요한 API가 카탈로그에 없다면 먼저 API(`name`, `upstream`, `scopes`)를 추가합니다. **게이트웨이 재배포는 필요 없습니다**(캐시 TTL 기본 30초). 화면 사용법과 필드 규칙은 [레지스트리 API·앱 등록 가이드](registry-app-api-registration-guide.md)를 참고하세요.
4. `https://<gateway-fqdn>/app/<앱 이름>/`으로 접속해 확인합니다.

## 4. 로컬 개발(개발 페어링)

앱은 로컬 Vite 개발 서버로 실행하고, 인증과 API 호출은 **배포된 게이트웨이**를 거칩니다. 로컬에 토큰이나 secret이 필요 없습니다. 확인 항목과 문제 해결을 포함한 단계별 절차는 [로컬 개발과 개발 페어링 가이드](local-dev-pairing-guide.md)를 참고하세요.

1. 앱의 `.env`(예: `apps/todos/.env`, `.env.example` 참고)에 배포된 게이트웨이 주소를 설정합니다.

   ```dotenv
   GATEWAY_URL=https://<gateway-fqdn>
   ```

2. `npm install` 후 `npm run dev`를 실행합니다(Dashboard·Todos 포트는 각 README 참고).
3. 개발 서버를 처음 열면 브라우저가 게이트웨이의 `/dev/pair` 동의 화면으로 이동합니다. Entra로 로그인하고 승인하면 `http://localhost:<port>/__gw/callback`으로 돌아오고, 이후 `/auth/*`와 `/app/<앱>/api/*` 요청이 plugin을 통해 게이트웨이로 전달됩니다. 페어링 code는 60초, 1회용입니다.
4. 정적 파일은 로컬 Vite가 제공하고, API 응답만 게이트웨이를 거쳐 옵니다.

**개발자 권한:** 해당 앱을 페어링할 수 있는 사람은 레지스트리 앱 레코드의 `members` 목록에 있는 사용자이거나 Entra 앱 역할 `Gateway.Admin`을 가진 사용자입니다. 권한이 없으면 승인이 거부되므로 게이트웨이 관리자에게 `members` 등록을 요청하세요.

**개발 세션:** 유휴 2시간, 절대 12시간이며 로그아웃, 앱 비활성화, 멤버 제거 시 거부됩니다. 개발 자격증명은 `X-Gateway-Dev-Session` 헤더로 plugin이 보냅니다(브라우저 코드가 다루지 않음). 개발 callback 포트는 게이트웨이의 `GATEWAY_DEV_PORTS`(기본 `5173-5179`) 안에 있어야 합니다. 세션은 게이트웨이 메모리에 있어 게이트웨이 재시작 시 다시 페어링합니다. API가 `devUpstream`을 가지면 개발 세션 요청은 그 주소로 전달됩니다.

## 5. 동의와 로그인 scope

게이트웨이 로그인 scope는 `openid profile offline_access`뿐입니다. API 토큰은 로그인 후 API 카탈로그 레코드의 `scopes`로 조용히(silent) 취득합니다. 브라우저 UI에는 별도 Entra 앱 등록이 필요하지 않습니다. 해당 API에 대한 **게이트웨이 앱 등록의 위임 권한과 동의**가 필요합니다.

- `scopes`: 한 API 리소스의 위임 scope를 지정합니다. 예: `api://<api-app-id>/.default` 또는 `api://<api-app-id>/Todos.ReadWrite`. `/.default`를 쓰면 명시적 scope와 섞지 않습니다.
- 동의가 없으면 API 요청은 403 `CONSENT_REQUIRED`를 받습니다. 둘 중 하나를 선택합니다.
  - **조직 동의(권장):** 권한 있는 관리자가 Entra **앱 등록 → 게이트웨이 앱 → API 권한**에서 대상 API의 **위임된 권한**(애플리케이션 권한 아님)을 추가하고 관리자 동의를 부여합니다. 권한을 받는 앱은 앱 UI나 API 앱이 아니라 **게이트웨이 앱**입니다. 확인 창의 전체 권한을 검토한 뒤 승인합니다. [Microsoft Learn](https://learn.microsoft.com/entra/identity/enterprise-apps/grant-admin-consent)
  - **개인 동의:** 사용자 동의가 정책으로 허용된 경우 사용자가 직접 동의하거나, 관리자가 특정 사용자를 대신해 동의합니다. [Microsoft Learn](https://learn.microsoft.com/entra/identity/enterprise-apps/grant-consent-single-user)
- 로그인 대상을 제한하려면 **엔터프라이즈 애플리케이션 → 게이트웨이 → 속성 → 할당 필요**와 **사용자 및 그룹**을 검토합니다.

| 증상 | 확인할 항목 |
|---|---|
| `/auth/callback`이 400 `LOGIN_FAILED` | Entra 로그인 로그에서 동의, 앱 할당, 조건부 액세스, 콜백 URL·쿠키 문제를 구분합니다. |
| 문서 이동이 로그인으로 302, fetch가 401 `AUTH_REQUIRED` | 세션이 없거나 만료됐습니다. `loginUrl`로 이동합니다. |
| 403 `CONSENT_REQUIRED` | 위 동의 설정과 API 카탈로그의 `scopes`를 확인합니다. `AADSTS65001`이면 동의 누락입니다. |
| 앱은 열리지만 API가 401/403 | 게이트웨이를 통과한 뒤 API가 거부한 것입니다. 401은 토큰 검증(`aud`, 발급자), 403은 API 권한(`scp`)을 확인합니다. |
| `/app/<앱>/`이 503 `APP_NOT_DEPLOYED` | 앱 레코드의 `staticUpstream`이 비어 있습니다. 앱 배포 후 관리 화면에서 입력합니다. |

오류 확인 시 토큰, 쿠키, 인가 코드가 담긴 콜백 URL이나 HAR 원본은 공유하지 마세요. 경로, 상태 코드, 오류 코드만 확인합니다.

## 6. 점검 목록

- [ ] `/app/{app}/` base로 빌드하고 모든 API 호출이 `api/{api}/...` 상대 경로입니다.
- [ ] 앱 코드에 토큰, secret, MSAL, Azure CLI 의존성이 없습니다.
- [ ] 401 `AUTH_REQUIRED`는 `loginUrl`로 이동하고 403 `CONSENT_REQUIRED`는 메시지로 표시합니다.
- [ ] 이미지가 nginx 8080에서 `/healthz` 200, `/app/{app}/` 200을 반환합니다.
- [ ] Container App은 internal ingress이고, 관리 화면에 앱·API가 등록되어 있습니다.
- [ ] 게이트웨이 앱 등록에 API 위임 권한과 동의가 있습니다.
- [ ] 로컬: `GATEWAY_URL` 설정 후 페어링에 성공하고(`members` 또는 `Gateway.Admin`), `.env`를 Git에 넣지 않았습니다.
