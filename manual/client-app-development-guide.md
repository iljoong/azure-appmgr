# 클라이언트 앱 개발 가이드

ACA 앱 매니저에서 실행할 정적 앱의 계약과 로컬 개발 절차입니다. [`apps/starter-template`](../apps/starter-template/README.md)의 기본 앱 ID `starter`와 포트 `5175`를 예로 듭니다. 스타터는 별도 백엔드 API를 호출하지 않으므로 프로필과 카운터로 먼저 확인합니다.

[매뉴얼 목차](README.md) · [스타터의 게이트웨이 계약](../apps/starter-template/.github/references/gateway-contract.md) · [내장 Vite 플러그인](../apps/starter-template/packages/gateway-dev/README.md)

## 앱 계약

- `app.config.json`의 `app` 값으로 `/app/{app}/` 경로에 빌드합니다. 게이트웨이는 정적 파일을 프록시할 때 이 접두사를 유지합니다. 앱 이미지는 nginx 포트 `8080`을 사용하고 `/healthz`에서 200을 반환합니다.
- JSON은 `apiFetch('api/{api}/...')`, SDK·스트림·파일은 `createGatewayTransport`를 사용합니다. 두 방식 모두 현재 STAGE·PROD 경로를 계산하므로 선행 `/`나 앱 접두사를 직접 넣지 않습니다. [백엔드 연동 스킬](../apps/starter-template/.github/skills/add-backend-api/SKILL.md)에 따라 기존 웹 연결을 보존하고 API 명세를 확인하세요.
- 프로필은 `GET /auth/me`, 로그아웃은 `POST /auth/logout` form을 사용합니다. 401 `AUTH_REQUIRED`를 받으면 `safeLoginUrl`로 검증한 `loginUrl`로 최상위 창을 이동하고, 403 `CONSENT_REQUIRED`는 오류 메시지로 표시합니다.
- 브라우저 앱에는 토큰·시크릿·MSAL·Azure CLI 인증 코드나 쿠키 조작이 필요하지 않습니다. 게이트웨이가 로그인과 API 토큰을 처리합니다. 세부 흐름과 오류 분기는 [게이트웨이 인증 가이드](gateway-authentication-guide.md)를 참고하세요.

## 앱 준비와 등록

새 앱은 아래 두 경로 중 하나로 시작할 수 있습니다.

- **Web:** [`/gw/dev`](registry-app-api-registration-guide.md#14-개발-앱과-승격)에서 **스타터 ZIP 다운로드**로 최신 스타터를 받고 개발 앱을 추가합니다. 앱의 **설정 다운로드**로 받은 `app.config.json`을 프로젝트에 넣습니다.
- **CLI:** `gwctl apps create <앱 ID>`가 스타터를 받아 개발 앱 등록과 설정 반영까지 한 번에 처리합니다. 자세한 내용은 [gwctl 매뉴얼](gateway-management-cli.md#스타터로-새-앱-프로젝트-만들기)을 참고하세요.

직접 구성하려면 다음 순서를 따릅니다.

1. 스타터를 복사하고 `app.config.json`에 앱 ID, 표시 이름, 포트, 게이트웨이 주소를 설정합니다. 앱 ID는 [레지스트리 이름 규칙](registry-app-api-registration-guide.md#61-이름-규칙앱api-공통)을 따릅니다.
2. 페어링하기 전에 `gwctl apps add <app>` 또는 [`/gw/dev`](registry-app-api-registration-guide.md#14-개발-앱과-승격)로 개발 앱을 등록합니다. 개발자 권한이 없으면 관리자에게 요청합니다. 로컬 개발만 할 때는 `staticUpstream`을 비워도 됩니다. `/gw/dev`의 **설정 다운로드**로 스타터 설정 파일을 받을 수도 있습니다.
3. 백엔드를 연결하는 경우에만 [API 위임 권한·동의](registry-app-api-registration-guide.md#8-새-api의-entra-위임-권한과-동의)와 [카탈로그 등록](registry-app-api-registration-guide.md#4-api-등록)을 준비하고, 앱의 `apis`에 사용할 이름을 추가합니다.

## 페어링 사전 확인

| 항목 | 확인 방법 |
|---|---|
| Node.js 22.18 이상 | `node --version` |
| 게이트웨이 주소 | `Invoke-RestMethod https://<gateway-fqdn>/healthz`가 `status: ok`, `registry: ok` |
| 등록된 앱 | `app.config.json`의 앱 ID와 레지스트리 앱 ID가 같고 앱이 활성화되어 있음 |
| 개발 권한 | 로그인 계정이 해당 앱의 멤버이거나 `Gateway.Admin` 역할이 있어야 합니다. `Gateway.Developer` 역할만으로 다른 앱에 페어링할 수 있는 것은 아닙니다. Web·CLI의 멤버 입력에는 확인 가능한 UPN을 쓰고 OID는 직접 입력하지 않습니다. |
| 포트 | `app.config.json`의 `port`가 `5173-5179`와 게이트웨이 `GATEWAY_DEV_PORTS` 허용 범위에 모두 속하고 비어 있음 |

`/gw/dev`에서 앱을 만들면 만든 사람이 `members`에 추가됩니다. 개발 앱은 홈 목록에 나타나지 않습니다. [관리 앱](gateway-management-cli.md#선택-기능-클라우드-배포)의 STAGE는 앱 OID 멤버만 배포하며, 관리자 또는 앱 멤버인 개발자가 `/app/<app>-stage/`에서 확인합니다. 관리자 승인 뒤 `/app/<app>/`에서 PROD를 확인합니다. 별칭을 `app.config.json`의 앱 ID로 쓰지 않습니다. 직접 배포 앱은 기존 `/app/<app>/` 경로를 쓰며 운영 승격 뒤에도 멤버의 페어링 권한은 유지됩니다.

## 개발 페어링 동작

```text
브라우저 ──▶ http://localhost:5175/app/starter/       (Vite 개발 서버 + gateway-dev 플러그인)
              ├─ HTML·JS·CSS·HMR: 로컬 소스
              └─ /auth/me, /app/starter/api/* ─(개발 자격증명)─▶ 게이트웨이
                                                                └─ Bearer ─▶ 연결한 API(있는 경우)
```

1. 자격증명 없이 앱을 열면 plugin이 게이트웨이의 `/dev/pair` 화면으로 보냅니다.
2. 게이트웨이에 로그인한 사용자가 **연결 승인**을 누르면, 게이트웨이가 60초짜리 1회용 code를 `http://localhost:<port>/__gw/callback`으로 돌려줍니다.
3. plugin이 code와 PKCE verifier를 `POST /dev/token`으로 교환해 **개발 자격증명**을 받습니다. 자격증명은 Vite 프로세스 메모리에만 있고 브라우저·파일·로그에 남지 않습니다.
4. 이후 API 요청은 plugin이 `x-gateway-dev-session` 헤더를 붙여 게이트웨이로 전달합니다. 브라우저의 `cookie`, `authorization`, `origin`, `referer`, `host`는 전달하지 않습니다.
5. 개발 자격증명으로는 해당 앱의 `/app/<app>/api/*`와 `/auth/me`만 호출할 수 있고, 게이트웨이는 레지스트리의 앱 `apis` 허용 목록과 API scope를 그대로 적용합니다.

## 스타터로 페어링하기

이 저장소 루트에서는 `Set-Location .\apps\starter-template`으로 이동합니다. 별도로 복사한 앱은 해당 앱 프로젝트 루트에서 실행합니다.

1. [README의 앱 정보 설정](../apps/starter-template/README.md#앱-정보-설정)에 따라 `app.config.json`을 수정합니다. 배포 대상이 달라지면 기존 주소를 그대로 사용하지 말고 운영자에게 받은 `gatewayUrl`로 바꿉니다.

   ```powershell
   npm ci
   node scripts/app-config.mjs validate
   ```

2. 로컬에서만 게이트웨이 주소를 바꾸려면 `.env`에 `GATEWAY_URL`을 지정합니다. 이 값이 `app.config.json`의 `gatewayUrl`보다 우선합니다. `.env`에 토큰이나 secret을 넣지 않습니다.

3. 개발 서버를 시작합니다.

   ```powershell
   npm run dev
   ```

   **확인:** 기본값을 썼다면 `http://localhost:5175/app/starter/`가 출력됩니다. 포트가 사용 중이면 다른 포트로 바꾸지 않고 실패합니다(`strictPort`).

4. 브라우저에서 출력된 로컬 앱 주소를 엽니다.

   **확인:** 게이트웨이의 `/dev/pair`로 이동합니다. 아직 게이트웨이에 로그인하지 않았다면 먼저 Entra 로그인 화면이 나옵니다. Vite 콘솔에는 `[gateway-dev] pairing started for starter`가 출력됩니다(기본 앱 ID일 때).

5. 페어링 화면에서 앱 ID·포트·계정을 확인하고 **연결 승인**을 누릅니다. 본인이 시작하지 않은 요청이면 **취소**를 누릅니다.

   **확인:** 콜백을 거쳐 앱 화면으로 돌아오고, Vite 콘솔에 `[gateway-dev] pairing completed for starter`가 출력됩니다. 카운터가 동작하고 프로필에서 로그인 계정을 확인할 수 있습니다.

6. 백엔드 API를 추가한 앱만 해당 기능도 확인합니다.

   **확인:** Network 탭에서 요청이 로컬 `/app/<app>/api/<api>/...`로 가고 2xx로 응답합니다. 브라우저 요청에는 Bearer 헤더가 없습니다. `devUpstream`이 비어 있으면 운영 API에 연결되므로 쓰기 테스트 전에 대상을 확인합니다.

7. `src`의 파일을 수정하고 저장합니다.

   **확인:** 페이지가 HMR로 즉시 바뀌고 다시 페어링하지 않습니다.

8. 작업을 마칩니다.
   - 프로필의 **로그아웃**: 플러그인이 메모리의 자격증명만 지웁니다. 게이트웨이 로그인은 유지되므로 다시 앱을 열면 페어링 화면으로 갑니다.
   - 터미널에서 `Ctrl+C`: 개발 서버와 자격증명이 함께 사라집니다. 다음 실행 때 다시 페어링합니다.

## 개발 세션 수명과 취소

| 항목 | 값·동작 |
|---|---|
| 페어링 code | 60초, 1회용 |
| 플러그인의 페어링 대기 | 10분 안에 **연결 승인**까지 마쳐야 함 |
| 개발 세션 | 마지막 사용 후 2시간(유휴), 발급 후 12시간(절대) |
| 세션 무효화 | 게이트웨이 로그아웃, 앱 삭제·비활성화, 멤버 제거로 개발 권한 상실, 개발자 페이지 또는 관리 API의 전체 취소. `access`만 변경하면 페어링 권한은 바뀌지 않음 |
| 게이트웨이 재배포 | 개발 세션이 메모리에 있으므로 모두 사라짐 |

세션이 만료·취소되면 플러그인이 자격증명을 지우고, 다음 화면 이동에서 페어링 화면으로 보냅니다. 역할 변경은 재로그인 후 반영되며, 세션 조회와 취소 절차는 [개발 세션 관리](registry-app-api-registration-guide.md#10-개발-세션-관리)를 참고하세요.

## 기존 프로젝트에 페어링 추가

스타터에는 `@iljoong/gateway-dev`가 `file:packages/gateway-dev`로 포함되며 `vite.config.ts`가 설정을 읽어 연결합니다. 기존 Vite 프로젝트에 직접 추가할 때는 [플러그인 README](../apps/starter-template/packages/gateway-dev/README.md)와 [앱 계약](#앱-계약)을 따릅니다.

## 게이트웨이를 로컬에서 실행하기

게이트웨이 코드를 고칠 때만 필요합니다. 자세한 내용은 [게이트웨이 README](../gateway/README.md#로컬-실행)를 따릅니다.

1. 게이트웨이 앱 등록에 콜백 URI `http://localhost:8080/auth/callback`과 로그아웃 후 돌아올 `http://localhost:8080/`가 있는지 확인합니다([배포 가이드 4.1](app-deployment-guide.md#41-entra-게이트웨이-앱-등록)).
2. `Copy-Item gateway\.env.example gateway\.env` 후 `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`을 채웁니다. `.env`는 커밋하지 않습니다.
3. 파일 레지스트리를 만들고 실행합니다.

   ```powershell
   cd gateway
   npm ci
   $env:REGISTRY_STORE = 'file'; $env:REGISTRY_FILE = './registry.json'
   npm run dev
   ```

   **확인:** `http://localhost:8080/healthz`가 `status: ok`, `registry: ok`를 반환합니다. 비어 있는 파일 레지스트리에서 시작할 수 있습니다.

4. 로컬 게이트웨이의 `/gw/admin` 또는 `/gw/dev`에서 앱 ID를 등록합니다. 배포 전 `staticUpstream`은 비워 둡니다. 앱 디렉터리의 `.env`를 `GATEWAY_URL=http://localhost:8080`으로 설정한 뒤 [스타터로 페어링하기](#스타터로-페어링하기)의 3단계부터 진행합니다. 게이트웨이 URL로 정적 앱을 직접 열면 배포 전에는 503 `APP_NOT_DEPLOYED`가 정상입니다.

## 문제 해결

| 증상 | 원인과 조치 |
|---|---|
| 게이트웨이 주소가 없어서 `npm run dev` 실패 | `app.config.json`의 `gatewayUrl` 또는 `.env`의 `GATEWAY_URL` 확인 |
| `... must use https (http is allowed only for loopback)` | 배포된 게이트웨이는 `https://` 사용. HTTP는 로컬 게이트웨이에만 사용 |
| `Port 5175 is already in use` | `Get-NetTCPConnection -LocalPort 5175`로 확인. 자신의 이전 개발 서버인 경우에만 종료 |
| "허용되지 않은 포트입니다" 화면(400, 오류 코드 `INVALID_PORT`) | 앱 포트가 게이트웨이 `GATEWAY_DEV_PORTS` 밖. 허용 범위 포트를 쓰거나 운영자가 범위를 넓힘 |
| "연결 요청이 올바르지 않습니다" 화면(400, `INVALID_PAIRING_REQUEST`) | 페어링 URL 매개변수 손상. 앱 주소를 처음부터 다시 엶 |
| "앱을 찾을 수 없습니다" 화면(404, `NOT_FOUND`) | 레지스트리에 앱이 없거나 `enabled: false`. 관리 화면 확인 |
| "이 앱의 개발 권한이 없습니다" 화면(403, `DEV_ACCESS_DENIED`) | 로그인 계정이 앱의 멤버인지 확인하세요. 새 멤버의 UPN을 확인할 수 없다면 운영자에게 문의하세요. [기존 UPN을 OID에 연결](registry-member-migration.md)하는 작업은 운영자가 앱별로 검토합니다. 역할 변경 후에는 재로그인하세요. |
| "잠시 후 다시 시도하세요" 화면(503, `REGISTRY_UNAVAILABLE`) | 게이트웨이가 레지스트리 저장소를 읽지 못함. 잠시 후 앱 주소를 새로고침, 계속되면 운영자가 `/healthz`의 `registry` 확인 |
| **연결 승인**을 누르면 403 `ORIGIN_NOT_ALLOWED` | 게이트웨이 공개 주소에서 페어링을 다시 시작합니다. 계속되면 운영자에게 공개 출처 설정과 브라우저의 `Origin`·`Sec-Fetch-Site` 확인 요청 |
| callback에서 "페어링 실패" (400) | code 만료(60초)·재사용, 또는 plugin 대기(10분) 초과·개발 서버 재시작. 앱 주소를 다시 열어 페어링 |
| 기존 페어링 후 401 `AUTH_REQUIRED` | 게이트웨이가 `DEV_SESSION_INVALID`를 반환하면 플러그인이 자격증명을 지우고 `AUTH_REQUIRED`와 로컬 페어링 URL을 반환합니다. 다시 연결합니다 |
| API 403 `DEV_SESSION_NOT_ALLOWED` | 개발 자격증명으로 허용되지 않는 경로 호출. 앱 경로의 `/api/*`와 `/auth/me`만 사용 |
| API 403 `API_NOT_ALLOWED` | 앱 레코드 `apis`에 해당 API가 없음 |
| API 403 `CONSENT_REQUIRED` | 게이트웨이 앱 등록에 API 위임 권한·관리자 동의 필요([레지스트리 등록 가이드 8장](registry-app-api-registration-guide.md#8-새-api의-entra-위임-권한과-동의)) |
| API 502 `UPSTREAM_UNAVAILABLE` | plugin이 게이트웨이에 연결하지 못함(주소·네트워크·게이트웨이 상태) 또는 게이트웨이가 API에 연결하지 못함 |
| 503 `REGISTRY_UNAVAILABLE` | 게이트웨이가 레지스트리를 읽지 못함. 운영자에게 알림([배포 가이드 9장](app-deployment-guide.md#9-문제-해결)) |
| 게이트웨이 재배포 후 갑자기 페어링 화면 | 정상. 메모리 세션이 사라졌으므로 다시 로그인·연결 |

로컬에서 확인을 마쳤다면 [새 앱 배포](app-deployment-guide.md#7-새-앱-배포)로 진행합니다. 배포에 앞서 앱 프로젝트에서 `npm run verify`를 실행하세요.
