# 게이트웨이 계약

이 앱이 게이트웨이(BFF) 뒤에서 동작하기 위해 알아야 할 구조, 책임, 앱 계약, 개발 페어링, 세션 수명, 동의를 요약합니다. 오류 증상별 조치는 [troubleshooting.md](troubleshooting.md).

스타터 화면의 프로필은 게이트웨이 세션을 조회합니다. 별도 백엔드 API를 추가할 때는 아래 API 규칙을 따르며, 로컬 페어링과 정적 앱 배포는 그대로 사용합니다.

## 1. 구조와 책임

```text
브라우저 ──쿠키──▶ 게이트웨이(external) ──(토큰 없음)──▶ 정적 앱(nginx, internal, 8080)
                          └─ /app/<app>/api/<api>/* ──Bearer──▶ 백엔드 API
                          └─ 레지스트리(앱·API 카탈로그): 재배포 없이 변경
```

| 구성 요소 | 하는 일 | 하지 않는 일 |
|---|---|---|
| 게이트웨이 | Entra 로그인, 세션 쿠키, API별 scope로 토큰 취득, API 요청에 Bearer 주입, 정적 요청 프록시 | 앱 비즈니스 로직 |
| 정적 앱(이 템플릿) | `/app/<app>/` 아래 정적 파일 제공, 브라우저에서 상대 경로로 API 호출 | 토큰 저장·조회, MSAL, 서버 코드, 쿠키 발급 |
| 백엔드 API | JWT 검증(aud, scope, 서명)과 권한 판단 | 로그인 |

정적 요청(`/app/<app>/*`)은 토큰 없이 앱의 `staticUpstream`으로, API 요청(`/app/<app>/api/<api>/*`)은 그 앱의 `apis`에 등록된 API upstream으로 전달됩니다. 쿠키와 브라우저의 `Authorization`·`api-key`는 업스트림에 전달되지 않습니다. API 카탈로그의 `auth`가 `managed-identity`인 API(예: `openai`)는 사용자 위임 토큰 대신 게이트웨이 관리 ID 토큰을 쓰며, `operations`가 지정되면 목록에 있는 메서드·경로만 허용합니다(그 외 403 `OPERATION_NOT_ALLOWED`).

## 2. 앱 계약

1. `/app/<app>/` base로 빌드합니다(`vite.config.ts`와 gateway-dev가 설정).
2. API는 `api/<api>/...` **상대 경로**로 `src/gateway/client.ts`의 `apiFetch`에 넘깁니다. 앞에 `/`를 붙이면 앱 접두사를 벗어나 404가 됩니다. `apiFetch`는 `api/`로 시작하지 않는 경로를 거부하고, 통과한 경로를 앱 base(`import.meta.env.BASE_URL` = `/app/<app>/`)에 붙여 딥링크에서도 올바른 API를 호출합니다. 호출 함수는 `src/api/<api>.ts`에 `const BASE = 'api/<api>'` 패턴으로 추가하고, 응답 형식이 잘못되면 `ApiError` 502로 처리합니다.
3. 사용자 표시는 `GET /auth/me`(`getSession`), 로그아웃은 `POST /auth/logout` form입니다. 게이트웨이 자체 경로(`/auth/...`)만 절대 경로로 씁니다.
4. 401 `AUTH_REQUIRED`(응답의 `loginUrl`)를 받으면 최상위 창을 `loginUrl`로 이동합니다. `loginUrl`은 `/`로 시작하는 상대 경로만 허용하고 아니면 `/auth/login?returnTo=...`로 대체합니다. 403 `CONSENT_REQUIRED`는 메시지로 표시합니다.
5. 앱에는 token, secret, Azure CLI 의존성이 없고 쿠키도 쓰지 않습니다.
6. 이미지는 `nginxinc/nginx-unprivileged`, 포트 8080이며 `GET /healthz`가 200, 콘텐츠는 `/usr/share/nginx/html/app/<app>/`에 있습니다.
7. 앱 이름은 `^[a-z0-9][a-z0-9-]{1,30}$`, 예약어 `auth`, `dev`, `gw`, `api`, `app`, `healthz`는 쓸 수 없습니다.

## 3. 레지스트리 앱 레코드

게이트웨이는 앱마다 레코드를 가집니다. 이 템플릿의 `node scripts/register-app.mjs`가 같은 구조의 요청서를 만듭니다.

| 필드 | 뜻 |
|---|---|
| `app`, `displayName`, `description` | 앱 식별·표시 정보 |
| `enabled` | `false`면 404 |
| `access` | `members`(`members`만 접근) 또는 `all` |
| `members` | 개발 페어링·접근 허용 사용자(UPN 또는 Entra object id) |
| `apis` | 이 앱이 호출할 수 있는 API 이름 목록(카탈로그에 등록된 것만) |
| `staticUpstream` | 배포된 앱 주소 `https://<app-fqdn>`. 배포 전에는 비어 있음 |

레지스트리는 관리 화면(`<gateway-url>/gw/admin`, `Gateway.Admin` 역할 필요)에서 관리자가 변경하며 게이트웨이 재배포는 필요 없습니다(캐시 TTL 기본 30초). `scripts/register-app.mjs`는 로컬 요청서만 만들며 관리 REST API를 호출하지 않습니다. 관리 변경은 전체 레코드 교체이므로 요청서에는 항상 전체 레코드가 들어갑니다.

## 4. 로컬 개발(개발 페어링)

```text
브라우저 ──▶ http://localhost:<port>/app/<app>/   (Vite 개발 서버 + gateway-dev plugin)
              ├─ HTML·JS·CSS·HMR: 로컬 소스
              └─ /app/<app>/api/*, /auth/me ─(x-gateway-dev-session)─▶ <gateway-url>
```

1. 자격증명 없이 앱을 열면 plugin이 로컬 안내 화면 없이 게이트웨이의 `/dev/pair`로 바로 이동합니다(Entra 로그인이 필요하면 먼저 로그인). `/__gw/pair`와 `/auth/login`도 같은 페어링 흐름으로 바로 이동합니다.
2. 로그인한 사용자가 **연결**을 누르면 게이트웨이가 60초짜리 1회용 code를 `http://localhost:<port>/__gw/callback`으로 돌려줍니다.
3. plugin이 code와 PKCE verifier를 교환해 **개발 자격증명**을 받습니다. 자격증명은 Vite 프로세스 메모리에만 있고 브라우저·파일·로그에 남지 않습니다.
4. 이후 plugin이 API 요청에 `x-gateway-dev-session` 헤더를 붙여 게이트웨이로 전달합니다. 브라우저의 `cookie`, `authorization`, `origin`, `referer`, `host`는 전달하지 않습니다.
5. 개발 자격증명으로는 이 앱의 `/app/<app>/api/*`와 `/auth/me`만 호출할 수 있고, 레지스트리 `apis` 허용 목록과 API scope가 그대로 적용됩니다.
6. 인증되지 않은 API 호출에는 plugin이 401 `AUTH_REQUIRED`와 `loginUrl`을 돌려줍니다. 앱의 **로그아웃**은 메모리의 자격증명만 지웁니다.

조건:
- 게이트웨이 주소는 `app.config.json`의 `gatewayUrl`이며 `.env`의 `GATEWAY_URL`이 있으면 그 값이 우선합니다. HTTPS여야 하고 HTTP는 `localhost`·`127.0.0.1`만 허용됩니다.
- 앱 포트는 게이트웨이 `GATEWAY_DEV_PORTS`(기본 `5173`~`5179`) 안에 있어야 하고, 포트가 사용 중이면 다른 포트로 바꾸지 않고 실패합니다(`strictPort`).
- 페어링하려면 앱 `members`에 내 UPN·object id가 있거나 `Gateway.Admin` 역할이 있어야 합니다. `members`나 역할이 바뀌면 개발 세션이 취소되어 다시 페어링해야 합니다(역할은 게이트웨이 재로그인 필요).

## 5. 개발 세션 수명

| 항목 | 값·동작 |
|---|---|
| 페어링 code | 60초, 1회용 |
| plugin의 페어링 대기 | 10분 안에 **연결**까지 마쳐야 함 |
| 개발 세션 | 마지막 사용 후 2시간(유휴), 발급 후 12시간(절대) |
| 자동 취소 | 게이트웨이 로그아웃, 앱 삭제·비활성화, `members`·`access` 변경으로 개발 권한 상실, 관리자 **전체 취소** |
| 게이트웨이 재배포 | 세션이 게이트웨이 메모리에 있으므로 모두 사라짐 |

세션이 만료·취소되면 plugin이 자격증명을 지우고 다음 화면 이동에서 페어링 화면으로 보냅니다.

## 6. 로그인 scope와 동의

게이트웨이 로그인 scope는 `openid profile offline_access`뿐입니다. API 토큰은 로그인 후 API 카탈로그의 `scopes`로 조용히 취득하므로, 해당 API에 대한 **게이트웨이 앱 등록의 위임 권한과 관리자(또는 사용자) 동의**가 필요합니다. 없으면 API 요청이 403 `CONSENT_REQUIRED`(`AADSTS65001`)를 받습니다. 동의는 앱 개발자가 아니라 게이트웨이 관리자가 부여합니다. 새 API를 쓰려면 그 API가 카탈로그에 있고 동의가 끝나 있어야 하므로, 요청서에 이 확인 사항이 포함됩니다.

## 7. 앱 이름과 배포 연결

ACR 저장소 이름 = 앱 이름 = Container App 이름입니다. 배포 후 앱의 `staticUpstream`을 `https://<app-fqdn>`으로 바꾸는 요청(`node scripts/register-app.mjs --update`)이 필요합니다. 이 전까지 `/app/<app>/`는 503 `APP_NOT_DEPLOYED`입니다.
