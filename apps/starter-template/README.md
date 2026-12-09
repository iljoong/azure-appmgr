# 게이트웨이 앱 스타터

게이트웨이(BFF) 뒤에서 동작하는 정적 React + TypeScript + Vite 앱의 최소 시작점입니다. Vite + React 시작 화면과 카운터, 게이트웨이 로그인 프로필을 표시합니다. 별도 백엔드 API 예제는 포함하지 않으며, 게이트웨이 페어링·계약 계층과 배포 도구는 유지됩니다.

에이전트 지침은 [AGENTS.md](AGENTS.md), 계약 설명은 [게이트웨이 계약](.github/references/gateway-contract.md), 오류 조치는 [문제 해결](.github/references/troubleshooting.md)에 있습니다. `app.config.json`의 `apis`는 기본적으로 비어 있습니다. 백엔드가 필요하면 [백엔드 API 추가](#백엔드-api-추가)를 참고하세요.

필요한 것: Node.js 22.18 이상, PowerShell 7(`pwsh`). Azure CLI는 배포하거나 등록 요청서의 사용자 UPN을 `az account show`에서 가져올 때 필요합니다. 게이트웨이 주소와 배포 대상 Azure 리소스 이름은 관리자에게 받으세요.

## 흐름 (5단계)

| 단계 | 하는 일 | 스킬 / 명령 |
|---|---|---|
| 1. 다운로드 | 템플릿 압축을 풀고 `npm install` | `npm install` |
| 2. 앱 정보 수정 | [앱 정보 설정](#앱-정보-설정)에 따라 직접 수정 | `node scripts/app-config.mjs validate` |
| 3. 등록 요청 | [게이트웨이 등록 요청](#게이트웨이-등록-요청)에 따라 관리자에게 요청 | `node scripts/register-app.mjs` |
| 4. 로컬 개발 | 게이트웨이와 페어링해 실제 로그인·API로 개발 | `local-dev` 스킬, `npm run dev` |
| 5. 배포 | Azure Container Apps에 배포하고 `staticUpstream` 갱신 요청 | `azure-deploy` 스킬, `pwsh scripts/deploy.ps1` |

로컬 개발과 배포는 각 스킬(`.github/skills/<name>/SKILL.md`)에서 안내합니다.

공통 실행 도구는 `scripts`, 배포 템플릿은 `.github\skills\azure-deploy\assets\app.bicep`에 있습니다. `Dockerfile`과 `nginx.conf.template`은 저장소 루트에 유지합니다.

## 앱 정보 설정

1. `app.config.json`의 `app`(앱 ID), `displayName`, `description`(선택), `port`(5173~5179), `gatewayUrl`을 직접 수정합니다. 로컬 게이트웨이는 `http://localhost:8080`을 사용할 수 있습니다. 로컬 개발에서는 `.env`의 `GATEWAY_URL`이 설정 파일보다 우선합니다.
2. 앱 ID를 바꿨다면 이전 앱의 배포 주소가 남지 않도록 `deploy.fqdn`을 `""`로 비웁니다. 표시명을 바꿨다면 `index.html`의 `<title>`도 맞춥니다. 템플릿을 내 앱으로 꾸밀 때는 README의 제목·설명과 `package.json`의 `name`도 정리합니다.
3. `node scripts/app-config.mjs validate`로 앱 ID, 포트, 게이트웨이 URL 형식을 검증합니다.

## 게이트웨이 등록 요청

최초 등록은 `node scripts/register-app.mjs --member name@example.com`으로 요청서를 만듭니다. 기존 등록을 바꿀 때는 `--update`를 붙입니다. `--member`는 여러 번 지정할 수 있으며, 생략하면 Azure CLI에 로그인한 계정의 UPN을 사용합니다.

`registration/<app>.request.md`를 게이트웨이 관리자에게 전달합니다. 요청서는 전체 레코드를 담으므로 기존 설정 중 유지할 개발 사용자와 접근 범위도 확인하세요. 스크립트는 파일만 만들며, 실제 변경은 `Gateway.Admin` 역할이 있는 관리자가 `/gw/admin`에서 처리합니다.

## 백엔드 API 추가

1. OpenAPI 문서를 기준으로 요청·응답 타입과 `src/api/<api>.ts` 클라이언트를 추가합니다. [게이트웨이 계약](.github/references/gateway-contract.md#2-앱-계약)에 따라 `apiFetch`에 `api/<api>/...` 상대 경로를 전달합니다.
2. `app.config.json`의 `apis`에 게이트웨이 카탈로그의 API 이름을 추가하고 `node scripts/register-app.mjs --update`로 변경을 요청합니다. API가 카탈로그에 없으면 관리자에게 카탈로그 등록과 필요한 위임 권한·동의도 요청합니다.
3. 관리자 반영 후 로컬 페어링을 통해 API 호출을 확인합니다.

## 자주 쓰는 명령

```powershell
npm run dev        # 개발 서버 (http://localhost:<port>/app/<app>/)
npm run verify     # typecheck + lint + check + test + build
```

작업을 마치기 전에 `npm run verify`가 통과해야 합니다.

## 템플릿 zip 만들기

`node_modules`, `dist`, `.env`, `registration/`이 들어가지 않도록 Git 추적 파일만 압축합니다.

```powershell
git archive --format zip -o app-template.zip HEAD
```

## 주의

- `.env`에는 `GATEWAY_URL`(선택)만 둡니다. 토큰, secret, 쿠키를 코드나 저장소에 넣지 마세요.
- 커밋하는 `app.config.json`의 `gatewayUrl`과 `deploy.*` 값은 빈 문자열을 유지하는 것이 템플릿 규칙입니다. 내 앱 저장소에서는 리소스 이름(secret 아님)을 채워 커밋해도 됩니다.
