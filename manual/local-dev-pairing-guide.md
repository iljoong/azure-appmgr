# 로컬 개발과 개발 페어링 가이드

로컬 Vite 개발 서버를 배포된 게이트웨이와 **페어링**해, 브라우저는 `localhost`의 개발 서버만 보면서 실제 Entra 로그인과 API(`pgapi`, Todo API)를 쓰는 방법을 설명합니다. Todos(`apps/todos`)를 예로 들고, 새 앱에 페어링을 설정하는 방법과 게이트웨이 자체를 로컬에서 실행하는 방법도 간단히 다룹니다.

- 관련 문서: [레지스트리 API·앱 등록 가이드](registry-app-api-registration-guide.md), [게이트웨이와 앱 Azure 배포 가이드](app-deployment-guide.md), [클라이언트 앱 게이트웨이 토큰 가이드](client-app-gateway-token-guide.md)
- 구현: [`packages/gateway-dev`](../packages/gateway-dev/README.md), [게이트웨이 README](../gateway/README.md#개발-페어링)

## 1. 동작 방식

```text
브라우저 ──▶ http://localhost:5174/app/todos/        (Vite 개발 서버 + gateway-dev plugin)
              ├─ HTML·JS·CSS·HMR: 로컬 소스
              └─ /app/todos/api/*, /auth/me ─(x-gateway-dev-session)─▶ https://<gateway-fqdn>
                                                                         └─ Bearer ─▶ Todo API
```

1. 자격증명 없이 앱을 열면 plugin이 게이트웨이의 `/dev/pair` 화면으로 보냅니다.
2. 게이트웨이에 로그인한 사용자가 **연결 승인**을 누르면, 게이트웨이가 60초짜리 1회용 code를 `http://localhost:<port>/__gw/callback`으로 돌려줍니다.
3. plugin이 code와 PKCE verifier를 `POST /dev/token`으로 교환해 **개발 자격증명**을 받습니다. 자격증명은 Vite 프로세스 메모리에만 있고 브라우저·파일·로그에 남지 않습니다.
4. 이후 API 요청은 plugin이 `x-gateway-dev-session` 헤더를 붙여 게이트웨이로 전달합니다. 브라우저의 `cookie`, `authorization`, `origin`, `referer`, `host`는 전달하지 않습니다.
5. 개발 자격증명으로는 해당 앱의 `/app/<app>/api/*`와 `/auth/me`만 호출할 수 있고, 게이트웨이는 레지스트리의 앱 `apis` 허용 목록과 API scope를 그대로 적용합니다.

## 2. 사전 준비

| 항목 | 확인 방법 |
|---|---|
| Node.js 22.18 이상 | `node --version` (`packages/gateway-dev`의 `engines` 요구) |
| 배포된 게이트웨이 주소 | `Invoke-RestMethod https://<gateway-fqdn>/healthz`가 `status: ok`, `registry: ok` |
| 레지스트리에 앱이 등록·활성화됨 | `/gw/admin`의 앱 표에서 `todos`가 `enabled: true`. [레지스트리 등록 가이드 5장](registry-app-api-registration-guide.md#5-앱-등록) |
| 개발 권한 | 앱 `members`에 내 UPN 또는 Entra object id가 있거나, 게이트웨이 앱 역할 `Gateway.Admin`이 있음. `Gateway.Developer`는 개발 앱을 만들 수 있게 할 뿐 다른 앱의 개발 권한을 주지는 않음 |
| 포트 | 앱 포트가 게이트웨이 `GATEWAY_DEV_PORTS`(기본 `5173-5179`) 안에 있고 비어 있음. Todos는 `5174`, Dashboard는 `5173` |

`members`나 역할이 바뀌면 개발 세션이 취소되므로 다시 페어링합니다. `Gateway.Admin`을 새로 받았다면 게이트웨이에서 로그아웃 후 다시 로그인해야 역할이 반영됩니다(`Gateway.Developer`도 같음).

개발자가 `/gw/dev`에서 앱을 직접 등록하면 만든 사람이 `members`에 자동으로 들어가므로 바로 페어링할 수 있습니다([레지스트리 등록 가이드 14장](registry-app-api-registration-guide.md#14-개발-앱과-승격)). 관리자가 앱을 운영으로 승격한 뒤에도 `members`는 유지되어 같은 사용자가 계속 로컬에서 개발할 수 있습니다. 개발 앱(`stage: dev`)은 홈에 나오지 않으므로 주소(`/app/<app>/`)로 직접 엽니다.

## 3. Todos로 페어링하기

프로젝트 루트에서 PowerShell로 실행합니다.

1. 의존성을 설치합니다.

   ```powershell
   npm ci --prefix apps/todos
   ```

   **확인:** 오류 없이 끝나고 `apps\todos\node_modules\@azure-pgapi\gateway-dev`가 있습니다.

2. 게이트웨이 주소를 `.env`에 넣습니다.

   ```powershell
   Copy-Item apps\todos\.env.example apps\todos\.env
   notepad apps\todos\.env    # GATEWAY_URL=https://<gateway-fqdn>
   git check-ignore apps/todos/.env
   ```

   **확인:** `git check-ignore`가 `apps/todos/.env`를 출력합니다(커밋되지 않음). `.env`에는 게이트웨이 주소만 두고 secret은 넣지 않습니다. `vite.config.mjs`는 `GATEWAY_` 접두사 변수만 읽습니다.

3. 개발 서버를 시작합니다.

   ```powershell
   npm --prefix apps/todos run dev
   ```

   **확인:** `Local: http://localhost:5174/app/todos/`가 출력됩니다. 포트가 사용 중이면 다른 포트로 바꾸지 않고 실패합니다(`strictPort`).

4. 브라우저에서 `http://localhost:5174/app/todos/`를 엽니다.

   **확인:** `https://<gateway-fqdn>/dev/pair?...`로 이동합니다. 게이트웨이에 로그인되어 있지 않으면 먼저 Entra 로그인 화면이 나오고, 로그인 후 페어링 화면으로 돌아옵니다. Vite 콘솔에 `[gateway-dev] pairing started for todos`가 출력됩니다.

5. "로컬 개발 서버 연결을 승인할까요?" 화면에서 문구 "Todos 앱을 localhost:5174의 개발 서버와 연결합니다."와 앱 ID·계정을 확인하고 **연결 승인**을 누릅니다. 본인이 시작하지 않았다면 **취소**를 누릅니다.

   **확인:** `http://localhost:5174/__gw/callback?...`을 거쳐 앱 화면으로 돌아오고, Vite 콘솔에 `[gateway-dev] pairing completed for todos`가 출력됩니다. 화면 오른쪽 위 계정 메뉴에 내 이름이 보입니다.

6. Todo를 조회·추가·수정·삭제합니다.

   **확인:** 브라우저 개발자 도구 Network 탭에서 요청이 `http://localhost:5174/app/todos/api/todo/api/todos`로 가고 2xx로 응답합니다. 요청에 `Authorization` 헤더가 없고, 응답에 게이트웨이 쿠키가 없습니다.

7. `apps/todos/src`의 파일을 수정하고 저장합니다.

   **확인:** 페이지가 HMR로 즉시 바뀌고 다시 페어링하지 않습니다.

8. 작업을 마칩니다.
   - 계정 메뉴의 **로그아웃**: plugin이 메모리의 자격증명만 지우고 `/app/todos/`로 돌려보냅니다. 게이트웨이 로그인은 유지되므로 다시 열면 페어링 화면(필요 시 **연결 승인**만 누름)으로 갑니다.
   - 터미널에서 `Ctrl+C`: 개발 서버와 자격증명이 함께 사라집니다. 다음 실행 때 다시 페어링합니다.

Dashboard도 같은 방법입니다(`apps/dashboard`, 포트 `5173`, `http://localhost:5173/app/dashboard/`).

## 4. 개발 세션 수명과 취소

| 항목 | 값·동작 |
|---|---|
| 페어링 code | 60초, 1회용 |
| plugin의 페어링 대기 | 10분 안에 **연결 승인**까지 마쳐야 함 |
| 개발 세션 | 마지막 사용 후 2시간(유휴), 발급 후 12시간(절대) |
| 자동 취소 | 게이트웨이 로그아웃, 앱 삭제, 앱 비활성화, 레지스트리 변경으로 개발 권한 상실(`members`, `access`), 관리 화면 **전체 취소** |
| 게이트웨이 재배포 | 개발 세션이 메모리에 있으므로 모두 사라짐 |

세션이 만료·취소되면 plugin이 자격증명을 지우고, 다음 화면 이동에서 페어링 화면으로 보냅니다. 개발자는 `/gw/dev`의 앱 편집 패널에서 **개발 세션**과 **전체 취소**로 세션을 보고 취소합니다. 관리자는 관리 API(`/gw/api/apps/{app}/dev-sessions`)를 쓰거나, 앱 멤버에서 사용자를 빼거나 앱을 비활성화해 취소합니다([레지스트리 등록 가이드 10장](registry-app-api-registration-guide.md#10-개발-세션-관리)).

## 5. 새 앱에 페어링 설정하기

`apps/<app>`이 Vite 앱이라고 가정합니다.

1. 레지스트리에 앱을 등록하고 내 계정을 `members`에 넣습니다(또는 `Gateway.Admin`). `Gateway.Developer`가 있으면 `/gw/dev`에서 직접 등록해도 됩니다(본인이 `members`에 자동 추가됨). 로컬 개발만 하려면 `staticUpstream`은 비워 둬도 됩니다. [레지스트리 등록 가이드 7장](registry-app-api-registration-guide.md#7-새-앱을-처음부터-추가하기)

   **확인:** `/gw/admin` 앱 표에 새 앱이 `enabled: true`로 보입니다.

2. plugin을 의존성으로 추가합니다.

   ```powershell
   npm install --prefix apps/<app> --save-dev ../../packages/gateway-dev
   ```

   **확인:** `apps/<app>/package.json`에 `"@azure-pgapi/gateway-dev": "file:../../packages/gateway-dev"`가 생깁니다.

3. `vite.config`에 plugin을 넣습니다. 포트는 `GATEWAY_DEV_PORTS` 안에서 다른 앱과 겹치지 않게 고릅니다.

   ```js
   import { defineConfig, loadEnv } from 'vite'
   import gatewayDev from '@azure-pgapi/gateway-dev'

   export default defineConfig(({ mode }) => {
     const { GATEWAY_URL: gateway } = loadEnv(mode, process.cwd(), 'GATEWAY_')
     return {
       envDir: false,
       server: { port: 5175 },
       plugins: [gatewayDev({ gateway, app: '<app>' })],
     }
   })
   ```

   - plugin이 `base`를 `/app/<app>/`로, 개발 모드에서 `server.host`를 `localhost`, `strictPort`를 `true`로 설정합니다.
   - TypeScript 설정 파일이면 `apps/dashboard/gateway-dev.d.ts` 같은 타입 선언을 추가합니다.
   - `gateway` 값은 HTTPS여야 하며 HTTP는 loopback(로컬 게이트웨이)만 허용됩니다.

4. 앱 코드는 같은 출처 상대 경로만 씁니다. API는 `/app/<app>/api/<api-name>/...`, 사용자 정보는 `/auth/me`, 401 `AUTH_REQUIRED` 응답의 `loginUrl`로 이동, 로그아웃은 `/auth/logout`에 `POST` form. 토큰이나 API 호스트를 코드에 두지 않습니다([클라이언트 앱 가이드](client-app-gateway-token-guide.md#2-앱-계약)).
5. `apps/<app>/.env.example`에 `GATEWAY_URL=https://<gateway-fqdn>`을 두고, 3장 2~6단계를 같은 방법으로 진행합니다.

   **확인:** `http://localhost:<port>/app/<app>/`가 페어링 후 열리고 API가 2xx로 응답합니다.

## 6. 게이트웨이를 로컬에서 실행하기

게이트웨이 코드를 고칠 때만 필요합니다. 자세한 내용은 [게이트웨이 README](../gateway/README.md#로컬-실행)를 따릅니다.

1. 게이트웨이 앱 등록에 리디렉션 URI `http://localhost:8080/auth/callback`이 있는지 확인합니다([배포 가이드 4.1](app-deployment-guide.md#41-entra-게이트웨이-앱-등록)).
2. `Copy-Item gateway\.env.example gateway\.env` 후 `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`을 채웁니다. `.env`는 커밋하지 않습니다.
3. 파일 레지스트리를 만들고 실행합니다.

   ```powershell
   cd gateway
   npm ci
   $env:REGISTRY_STORE = 'file'; $env:REGISTRY_FILE = './registry.json'
   node --env-file-if-exists=.env scripts/seed-registry.mjs registry.sample.json
   npm run dev
   ```

   **확인:** `http://localhost:8080/healthz`가 `status: ok`입니다. 샘플 앱은 `staticUpstream`이 `null`이므로 `http://localhost:8080/app/todos/`는 로그인 후 503 `APP_NOT_DEPLOYED`가 정상입니다. `registry.sample.json`의 `<...>` 자리표시자는 실제 API 주소·scope로 바꿔야 API가 동작합니다.

4. 로컬 게이트웨이에 앱 개발 서버를 페어링하려면 `apps/todos/.env`를 `GATEWAY_URL=http://localhost:8080`으로 바꾸고 3장 3단계부터 진행합니다. 내 계정이 `registry.json`의 앱 `members`에 있거나 `Gateway.Admin`이어야 합니다.

## 7. 문제 해결

| 증상 | 원인과 조치 |
|---|---|
| `npm run dev`가 `gatewayDev: the "gateway" option is required`로 실패 | `apps/<app>/.env`에 `GATEWAY_URL`이 없음. 2단계 확인 |
| `... must use https (http is allowed only for loopback)` | `GATEWAY_URL`을 `https://`로. HTTP는 `localhost`·`127.0.0.1` 게이트웨이만 |
| `Port 5174 is already in use` | 다른 프로세스가 포트 사용 중. 해당 프로세스를 종료(`Get-NetTCPConnection -LocalPort 5174`로 PID 확인 후 `Stop-Process -Id <PID>`) |
| "허용되지 않은 포트입니다" 화면(400, 오류 코드 `INVALID_PORT`) | 앱 포트가 게이트웨이 `GATEWAY_DEV_PORTS` 밖. 허용 범위 포트를 쓰거나 운영자가 범위를 넓힘 |
| "연결 요청이 올바르지 않습니다" 화면(400, `INVALID_PAIRING_REQUEST`) | 페어링 URL 매개변수 손상. 앱 주소를 처음부터 다시 엶 |
| "앱을 찾을 수 없습니다" 화면(404, `NOT_FOUND`) | 레지스트리에 앱이 없거나 `enabled: false`. 관리 화면 확인 |
| "이 앱의 개발 권한이 없습니다" 화면(403, `DEV_ACCESS_DENIED`) | 앱 `members`에 내 UPN·object id가 없고 `Gateway.Admin`도 없음. 추가 후 다시 시도(역할은 재로그인 필요) |
| "잠시 후 다시 시도하세요" 화면(503, `REGISTRY_UNAVAILABLE`) | 게이트웨이가 레지스트리 저장소를 읽지 못함. 잠시 후 앱 주소를 새로고침, 계속되면 운영자가 `/healthz`의 `registry` 확인 |
| **연결 승인**을 누르면 403 `{"code":"ORIGIN_NOT_ALLOWED"}` | 게이트웨이 이미지가 커밋 `4c40157` 이전(페이지가 `no-referrer`여서 브라우저가 `Origin: null` 전송). 게이트웨이를 최신 이미지로 업데이트([배포 가이드 6장](app-deployment-guide.md#6-게이트웨이-업데이트)) |
| callback에서 "페어링 실패" (400) | code 만료(60초)·재사용, 또는 plugin 대기(10분) 초과·개발 서버 재시작. 앱 주소를 다시 열어 페어링 |
| API 401 `DEV_SESSION_INVALID` 후 다시 페어링 화면 | 세션 만료·취소(4장). 다시 **연결 승인** |
| API 403 `DEV_SESSION_NOT_ALLOWED` | 개발 자격증명으로 허용되지 않는 경로 호출. 앱 경로의 `/api/*`와 `/auth/me`만 사용 |
| API 403 `API_NOT_ALLOWED` | 앱 레코드 `apis`에 해당 API가 없음 |
| API 403 `CONSENT_REQUIRED` | 게이트웨이 앱 등록에 API 위임 권한·관리자 동의 필요([레지스트리 등록 가이드 8장](registry-app-api-registration-guide.md#8-새-api의-entra-위임-권한과-동의)) |
| API 502 `UPSTREAM_UNAVAILABLE` | plugin이 게이트웨이에 연결하지 못함(주소·네트워크·게이트웨이 상태) 또는 게이트웨이가 API에 연결하지 못함 |
| 503 `REGISTRY_UNAVAILABLE` | 게이트웨이가 레지스트리를 읽지 못함. 운영자에게 알림([배포 가이드 9장](app-deployment-guide.md#9-문제-해결)) |
| 게이트웨이 재배포 후 갑자기 페어링 화면 | 정상. 메모리 세션이 사라졌으므로 다시 로그인·연결 |
