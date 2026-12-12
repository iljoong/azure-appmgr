# OpenAI 챗봇 샘플

게이트웨이(BFF) 뒤에서 동작하는 React + TypeScript + Vite 챗봇 샘플입니다. [starter-template](../starter-template/)을 복사해 만들었으며, 공식 `openai` JS SDK로 Azure OpenAI(Foundry) **Responses API**를 스트리밍 호출합니다. 게이트웨이 페어링·계약 계층과 배포 도구는 템플릿과 같습니다.

에이전트 지침은 [AGENTS.md](AGENTS.md), 계약 설명은 [게이트웨이 계약](.github/references/gateway-contract.md), 오류 조치는 [문제 해결](.github/references/troubleshooting.md)에 있습니다. `app.config.json`의 `apis`는 `["openai"]`입니다. 다른 백엔드가 필요하면 [백엔드 API 추가](#백엔드-api-추가)를 참고하세요.

## 동작 방식

- SDK `baseURL`은 앱 base 기준 `api/openai`(배포 시 `/app/starter-openai/api/openai`)입니다. 게이트웨이가 사용자 세션과 앱 권한을 확인한 뒤 **게이트웨이 관리 ID** 토큰(scope `https://ai.azure.com/.default`)으로 Foundry `/openai/v1`에 전달합니다.
- 브라우저에는 키나 토큰이 없습니다. SDK가 요구하는 `apiKey`는 비밀이 아닌 자리 값이며, 게이트웨이와 gateway-dev가 업스트림 전달 전에 제거합니다(`src/gateway/openai.ts`).
- 요청은 `POST responses`(`stream: true`, `store: false`)만 사용합니다. 대화는 서버에 저장하지 않고 최근 메시지(`HISTORY_LIMIT`)를 매 요청에 함께 보냅니다.
- `response.output_text.delta`를 누적해 표시하고 `response.completed`를 받아야 완료로 봅니다. 그 밖의 종료는 "응답이 완료되지 않았습니다"로 표시합니다. **중지**는 요청을 취소하고 받은 내용까지 남깁니다.
- 모델 배포 이름·지시문·최대 출력 토큰·기록 개수는 `src/chat/settings.ts`에서 바꿉니다.

## 필요한 게이트웨이 설정

1. API 카탈로그에 `openai` 등록: `upstream` `https://<foundry-resource>.services.ai.azure.com/openai/v1`, `scopes` `["https://ai.azure.com/.default"]`, `auth` `managed-identity`, `operations` `["POST /responses"]`. 저장소의 [레지스트리 등록 가이드](../../manual/registry-app-api-registration-guide.md)를 참고하세요.
2. 게이트웨이 관리 ID에 Foundry 리소스의 `Foundry User` 역할 부여.
3. 앱 레코드 `apis`에 `openai` 포함. 관리자가 카탈로그에서 허용 작업을 지정하고 **개발 앱 연결 허용**을 켜면 개발자가 `/gw/dev` 또는 `gwctl`로 직접 연결할 수 있습니다. 허용하지 않은 관리 ID API의 신규 연결만 관리자에게 요청합니다.

필요한 것: Node.js 22.18 이상, PowerShell 7(`pwsh`). Azure CLI는 Azure 배포에 필요합니다. 게이트웨이 주소와 배포 대상 Azure 리소스 이름은 관리자에게 받으세요.

## 흐름 (5단계)

| 단계 | 하는 일 | 스킬 / 명령 |
|---|---|---|
| 1. 다운로드 | 템플릿 압축을 풀고 `npm install` | `npm install` |
| 2. 앱 정보 수정 | [앱 정보 설정](#앱-정보-설정)에 따라 직접 수정 | `node scripts/app-config.mjs validate` |
| 3. 앱 등록 | [게이트웨이 앱 등록](#게이트웨이-앱-등록) | `gwctl apps add` 또는 `/gw/dev` |
| 4. 로컬 개발 | 게이트웨이와 페어링해 실제 로그인·API로 개발 | `local-dev` 스킬, `npm run dev` |
| 5. 배포 | Azure Container Apps에 배포하고 `staticUpstream` 갱신 | `azure-deploy` 스킬, `pwsh .github\skills\azure-deploy\scripts\deploy.ps1` |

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

1. OpenAPI 문서를 기준으로 요청·응답 타입과 `src/api/<api>.ts` 클라이언트를 추가합니다. [게이트웨이 계약](.github/references/gateway-contract.md#2-앱-계약)에 따라 `apiFetch`에 `api/<api>/...` 상대 경로를 전달합니다.
2. `app.config.json`의 `apis`에 유지할 **전체 API 목록**을 지정하고 `/gw/dev`에서 반영하거나 아래처럼 미리 봅니다. 확인 후 `--dry-run` 없이 실행해 승인하세요. 관리 ID API는 카탈로그에서 **개발 앱 연결 허용**이 켜져 있어야 개발자가 새로 연결할 수 있습니다.

   ```powershell
   $config = Get-Content -Raw app.config.json | ConvertFrom-Json
   $changes = ConvertTo-Json -Compress @{ apis = $config.apis }
   gwctl apps set $config.app --json $changes --dry-run
   ```
3. 앱의 API 목록을 반영한 뒤 로컬 페어링을 통해 API 호출을 확인합니다.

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
