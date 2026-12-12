# 문제 해결

증상별 원인과 조치입니다. 오류 확인 시 토큰, 쿠키, 인가 코드가 담긴 콜백 URL, HAR 원본은 공유하지 말고 경로·상태 코드·오류 코드만 확인하세요. 배경은 [gateway-contract.md](gateway-contract.md).

스타터의 프로필에서 로그인 사용자 이름과 로그아웃을 확인할 수 있습니다. 백엔드 API 응답 관련 항목은 해당 API를 추가한 경우에만 적용합니다.

## 1. 로컬 개발(페어링)

| 증상 | 원인과 조치 |
|---|---|
| `npm run dev`가 `gatewayDev: the "gateway" option is required`로 실패 | 게이트웨이 주소가 없음. `app.config.json`의 `gatewayUrl` 또는 `.env`의 `GATEWAY_URL` 설정 |
| `... must use https (http is allowed only for loopback)` | 주소를 `https://`로. HTTP는 `localhost`·`127.0.0.1` 게이트웨이만 |
| `Port <port> is already in use` | 다른 프로세스가 포트 사용 중. `Get-NetTCPConnection -LocalPort <port> -ErrorAction SilentlyContinue`로 PID 확인 후 `Stop-Process -Id <PID>` (결과가 비어 있으면 포트는 비어 있음. 포트를 임의로 바꾸지 않음) |
| 페어링 화면 대신 400 `{"code":"INVALID_PORT"}` | 앱 포트가 게이트웨이 `GATEWAY_DEV_PORTS` 밖. `5173`~`5179` 포트 사용, 또는 운영자에게 범위 확대 요청 |
| 400 `INVALID_PAIRING_REQUEST` | 페어링 URL 매개변수 손상. 앱 주소를 처음부터 다시 엶 |
| 페어링 화면이 404 `NOT_FOUND` | 게이트웨이에 앱이 없거나 `enabled: false`. [게이트웨이 앱 등록](../../README.md#게이트웨이-앱-등록) 또는 관리자에게 확인 |
| 페어링 화면 "권한 없음 / 이 앱의 개발 권한이 없습니다."(403) | 앱 `members`에 내 UPN·object id가 없고 `Gateway.Admin`도 없음. 관리자에게 `members` 추가 요청 후 재시도(역할은 재로그인 필요) |
| **연결**을 누르면 403 `{"code":"ORIGIN_NOT_ALLOWED"}` | 게이트웨이가 오래된 버전(페이지가 `no-referrer`여서 브라우저가 `Origin: null` 전송). 게이트웨이 운영자에게 최신 이미지로 업데이트 요청 |
| callback에서 "페어링 실패"(400) | code 만료(60초)·재사용, plugin 대기(10분) 초과, 또는 개발 서버 재시작. 앱 주소를 다시 열어 페어링 |
| API 401 `DEV_SESSION_INVALID` 후 다시 페어링 화면 | 세션 만료·취소(유휴 2시간, 절대 12시간 등). 다시 **연결** |
| API 403 `DEV_SESSION_NOT_ALLOWED` | 개발 자격증명으로 허용되지 않는 경로 호출. 앱 경로의 `api/<api>/...`와 `/auth/me`만 사용 |
| API 403 `API_NOT_ALLOWED` | 앱 레코드 `apis`에 해당 API가 없음. `app.config.json`의 `apis`에 추가하고 `/gw/dev` 또는 `gwctl apps set`으로 유지할 전체 API 목록 반영 |
| 앱 설정 저장 시 403 `API_REQUIRES_ADMIN` | 관리 ID API의 개발 앱 연결이 허용되지 않음. 관리자에게 API 카탈로그의 허용 작업과 **개발 앱 연결 허용** 설정 확인 요청 |
| API 403 `OPERATION_NOT_ALLOWED` | API 카탈로그 `operations`에 없는 메서드·경로 호출. 경로(예: `POST /responses`)를 확인하거나 관리자에게 `operations` 추가 요청 |
| API 502 `UPSTREAM_AUTH_UNAVAILABLE` | `auth: managed-identity` API에서 게이트웨이 관리 ID 토큰 취득 실패. 운영자가 게이트웨이 로그의 원인(`AZURE_CLIENT_ID`, 관리 ID 연결)을 확인 |
| OpenAI 403 / 404 (게이트웨이 코드 없음) | 403은 게이트웨이 관리 ID의 Foundry 역할 누락, 404는 `src/chat/settings.ts`의 모델 배포 이름 또는 upstream 경로(`/openai/v1`) 확인 |
| API 403 `CONSENT_REQUIRED` | 게이트웨이 앱 등록에 API 위임 권한·관리자 동의가 필요. 관리자에게 요청 |
| API 502 `UPSTREAM_UNAVAILABLE` | plugin이 게이트웨이에 연결하지 못함(주소·네트워크·게이트웨이 상태) 또는 게이트웨이가 API에 연결하지 못함 |
| 503 `REGISTRY_UNAVAILABLE` | 게이트웨이가 레지스트리를 읽지 못함. 운영자에게 알림 |
| 게이트웨이 재배포 후 갑자기 페어링 화면 | 정상. 메모리 세션이 사라졌으므로 다시 로그인·연결 |
| 앱 정보를 바꿨는데 반영 안 됨 | `app.config.json` 변경 후 `npm run dev`를 다시 시작 |
| 개발 서버 시작 시 `"gateway" must be a valid URL` | 게이트웨이 주소가 비어 있거나 잘못됨. `app.config.json`의 `gatewayUrl` 또는 `.env`의 `GATEWAY_URL`을 올바른 URL(`https://<gateway-fqdn>`, 로컬은 `http://localhost:8080`)로 설정 |

## 2. 로그인·동의·배포 후 접속

| 증상 | 확인할 항목 |
|---|---|
| `/auth/callback`이 400 `LOGIN_FAILED` | Entra 로그인 로그에서 동의, 앱 할당, 조건부 액세스, 콜백 URL·쿠키 문제를 구분(운영자 확인) |
| 문서 이동이 로그인으로 302, fetch가 401 `AUTH_REQUIRED` | 세션이 없거나 만료. `loginUrl`로 이동(앱이 자동 처리) |
| 403 `CONSENT_REQUIRED` | 게이트웨이 앱의 API 위임 권한·동의와 API 카탈로그 `scopes` 확인. `AADSTS65001`이면 동의 누락 |
| 앱은 열리지만 API가 401/403 | 게이트웨이를 통과한 뒤 API가 거부한 것. 401은 토큰 검증(`aud`, 발급자), 403은 API 권한(`scp`)을 API 운영자와 확인 |
| `/app/<app>/`이 503 `APP_NOT_DEPLOYED` | 앱 레코드의 `staticUpstream`이 비어 있음. 배포 스크립트가 출력한 `gwctl apps set` 명령을 검토·승인하거나 `/gw/dev`에서 갱신 |
| `/app/<app>/`이 404 | 앱이 미등록·비활성, 또는 `members`/`access`로 접근 불가 |
| 배포 후에도 502/연결 오류 | `staticUpstream`이 실제 FQDN과 일치하는지(내부 도메인 `.internal.`) 관리자에게 확인 |

## 3. Azure 배포(`pwsh .github\skills\azure-deploy\scripts\deploy.ps1`)

| 증상 | 조치 |
|---|---|
| `Missing deploy settings in app.config.json: ...` | `deploy.resourceGroup`, `environmentName`, `registryName`, `pullIdentityId` 중 빈 값을 채움 |
| `app.config.json validation failed.` | `node scripts/app-config.mjs validate` 출력의 메시지를 고침 |
| `Managed Identity lookup failed.` / `ACA environment lookup failed.` / `ACR lookup failed.` | `az login` 상태와 구독, 리소스 이름·권한 확인(`az account show`) |
| `Container App '<app>' already exists and was not deployed from this project.` | 같은 이름의 다른 앱을 덮어쓰지 않으려는 보호 장치(`deploy.fqdn`이 비어 있음). 내 앱이 확실할 때만 `-Force`, 아니면 앱 이름 변경 |
| `Container App '<app>' already exists with FQDN '<x>' which does not match deploy.fqdn '<y>'.` | 같은 이름의 앱이 이미 있고 FQDN이 `deploy.fqdn`과 다름(앱 이름을 바꾸고 `deploy.fqdn`을 지우지 않았거나, 다른 팀 앱). 내 앱이면 `-Force`, 아니면 앱 이름 변경 후 `node scripts/app-config.mjs clear deploy.fqdn` |
| `ACR build failed.` | ACR build 권한과 빌드 로그 확인. 로컬에서 `npm run verify` 먼저 통과시킴 |
| ACR 로그 출력 중 `UnicodeEncodeError` / `'charmap' codec can't encode ...` | 로컬 Azure CLI 출력 오류와 원격 빌드 실패를 구분. 출력된 build ID로 `az acr task show-run --registry <registry> --run-id <build-id> --query "{status:status,images:outputImages}" -o json` 조회. 실행 중이면 완료를 기다리고, `Succeeded`이면 동일 작업의 앱·태그·digest를 확인해 이미지를 재사용. 전체 `deploy.ps1` 재실행은 새 빌드를 만들므로, 스크립트의 구독·기존 앱 소유권 보호 조건을 유지한 채 digest 조회 이후 배포·FQDN 저장 단계를 이어서 실행. `-Tag` 지정만으로는 빌드를 생략할 수 없음 |
| `Container App deployment failed.` | 리소스 그룹 배포 권한, 환경·workload profile 이름 확인. pull 관리 ID에 이 앱 이름의 AcrPull이 필요하면 관리자에게 요청 |
