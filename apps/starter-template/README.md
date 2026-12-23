# 게이트웨이 앱 스타터

게이트웨이(BFF) 뒤에서 동작하는 정적 React + TypeScript + Vite 앱의 최소 시작점입니다. Vite + React 시작 화면과 카운터, 게이트웨이 로그인 프로필을 표시합니다. 별도 백엔드 API 예제는 포함하지 않으며, 게이트웨이 페어링·계약 계층과 배포 도구는 유지됩니다.

에이전트 지침은 [AGENTS.md](AGENTS.md), 계약 설명은 [게이트웨이 계약](.github/references/gateway-contract.md), 오류 조치는 [문제 해결](.github/references/troubleshooting.md)에 있습니다. `app.config.json`의 `apis`는 기본적으로 비어 있습니다. 백엔드가 필요하면 [백엔드 API 추가](#백엔드-api-추가)를 참고하세요.

필요한 것: Node.js 22.18 이상, PowerShell 7(`pwsh`). Azure CLI는 Azure 배포에 필요합니다. 게이트웨이 주소와 배포 대상 Azure 리소스 이름은 관리자에게 받으세요.

## 흐름 (5단계)

| 단계 | 하는 일 | 스킬 / 명령 |
|---|---|---|
| 1. 다운로드 | 템플릿 압축을 풀고 `npm install` | `npm install` |
| 2. 앱 정보 수정 | [앱 정보 설정](#앱-정보-설정)에 따라 직접 수정 | `node scripts/app-config.mjs validate` |
| 3. 앱 등록 | [게이트웨이 앱 등록](#게이트웨이-앱-등록) | `gwctl apps add` 또는 `/gw/dev` |
| 4. 로컬 개발 | 게이트웨이와 페어링해 실제 로그인·API로 개발 | `local-dev` 스킬, `npm run dev` |
| 5. 배포 | 커밋한 개발 앱을 Azure Container Apps에 배포하고 Gateway에 연결 | 클라우드 배포가 활성화된 환경은 `gwctl apps deploy <app>`을 사용합니다. 운영자 로컬 배포는 [azure-deploy 절차](.github/skills/azure-deploy/SKILL.md)를 따릅니다. |

로컬 개발과 배포는 각 스킬(`.github/skills/<name>/SKILL.md`)에서 안내합니다.

공통 실행 도구는 `scripts`, 배포 스크립트와 템플릿은 각각 `.github\skills\azure-deploy\scripts\deploy.ps1`과 `.github\skills\azure-deploy\assets\app.bicep`에 있습니다. `Dockerfile`과 `nginx.conf.template`은 저장소 루트에 유지합니다.

## 앱 정보 설정

1. `app.config.json`의 `app`(앱 ID), `displayName`, `description`(선택), `port`(5173~5179), `gatewayUrl`을 직접 수정합니다. 로컬 게이트웨이는 `http://localhost:8080`을 사용할 수 있습니다. 로컬 개발에서는 `.env`의 `GATEWAY_URL`이 설정 파일보다 우선합니다.
2. 앱 ID를 바꿨다면 이전 앱의 배포 주소가 남지 않도록 `deploy.fqdn`을 `""`로 비웁니다. 표시명을 바꿨다면 `index.html`의 `<title>`도 맞춥니다. 템플릿을 내 앱으로 꾸밀 때는 README의 제목·설명과 `package.json`의 `name`도 정리합니다.
3. `node scripts/app-config.mjs validate`로 앱 ID, 포트, 게이트웨이 URL 형식을 검증합니다.

## 게이트웨이 앱 등록

설정된 `gwctl`에서 `gwctl auth login` 후 `app.config.json`의 앱 ID와 표시명을 사용합니다.

```powershell
$config = Get-Content -Raw app.config.json | ConvertFrom-Json
gwctl apps add $config.app --display-name $config.displayName --dry-run
```

대상 Gateway와 값을 확인한 후 사람이 `--dry-run` 없이 다시 실행해 승인합니다. 이미 있는 개발 앱은 `gwctl apps set`으로 필요한 필드만 변경합니다.

CLI가 없으면 `/gw/dev`를 사용하고, 개발자 권한이 없거나 운영 앱이면 관리자에게 `/gw/admin`에서 변경을 요청하세요.

## 백엔드 API 추가

1. [연동 절차](.github/references/backend-api-guide.md)에서 카탈로그 이름과 API 명세를 확인합니다. 기존 개발 앱은 웹 설정이 우선입니다. `gwctl apps sync <app> --dry-run`으로 먼저 비교하세요. `apis` 변경은 **전체 목록 교체**입니다.
2. [JSON REST](.github/references/rest-api-guide.md)는 `apiFetch`, [SDK·스트리밍](.github/references/openai-api-guide.md)은 `createGatewayTransport`로 연결합니다. 여러 API를 모델 도구로 결합할 때는 [도구 호출](.github/references/tool-calling-guide.md)을 참고하세요. 스타터에는 SDK나 샘플 API가 기본 설치되지 않습니다.
3. [add-backend-api 스킬](.github/skills/add-backend-api/SKILL.md)에 따라 구현하고 `npm run verify`와 로컬 페어링으로 확인합니다. 예: “기존 todo 연결을 유지하면서 openai Responses 스트리밍을 추가해 줘.”

## 자주 쓰는 명령

```powershell
npm run dev        # 개발 서버 (http://localhost:<port>/app/<app>/)
npm run verify     # typecheck + lint + check + test + build
```

작업을 마치기 전에 `npm run verify`가 통과해야 합니다.

## 템플릿 zip 만들기

공개 스타터 ZIP은 [GitHub Release의 최신 `starter-template.zip`](https://github.com/iljoong/azure-appmgr/releases/latest/download/starter-template.zip)에서 받거나 `gwctl apps create <앱 ID>`로 받습니다. 로컬에서 직접 만들 때는 `node_modules`, `dist`, `.env`, `registration/`이 들어가지 않도록 저장소 루트에서 Git 추적 파일만 압축합니다.

```powershell
git archive --format=zip --output=starter-template.zip HEAD:apps/starter-template
```

## 주의

- `.env`에는 `GATEWAY_URL`(선택)만 둡니다. 토큰, secret, 쿠키를 코드나 저장소에 넣지 마세요.
- 커밋하는 `app.config.json`의 `gatewayUrl`과 `deploy.*` 값은 빈 문자열을 유지하는 것이 템플릿 규칙입니다. 내 앱 저장소에서는 리소스 이름(secret 아님)을 채워 커밋해도 됩니다.
