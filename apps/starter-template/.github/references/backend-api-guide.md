# 백엔드 API 연동 절차

## 1. 계약 확인

관리자가 등록한 **카탈로그 이름**과 이 앱이 호출 가능한 **`apis` 목록**은 다릅니다. OpenAPI 또는 제공된 명세에서 메서드, 경로, 쿼리, 본문, 응답 형식, 오류, 변경 시 필요한 버전을 확인합니다. 명세가 없으면 해당 작업의 예시와 필수 필드를 요청합니다.

- `api/todo/api/todos?limit=50`에서 `todo`는 카탈로그 이름이고 `/api/todos`는 백엔드 경로입니다. 카탈로그 upstream에 이미 포함된 접두사를 중복하지 않습니다.
- `operations`가 지정되면 쿼리를 뺀 메서드와 경로가 정확히 일치해야 합니다. 예: `POST /responses`. 다른 SDK 작업까지 허용된 것은 아닙니다.
- [인증 방식](gateway-contract.md#6-로그인-scope와-동의)은 Gateway가 처리합니다. 관리 ID API를 개발자가 연결하려면 관리자가 허용 작업과 `allowDevAttach`를 설정해야 합니다. 연결할 수 없다면 관리자에게 요청하세요.

## 2. 기존 개발 앱 설정 보존

대상 프로필과 앱 ID를 확인합니다. 새 앱이면 먼저 [앱 등록](../../README.md#게이트웨이-앱-등록)을 마칩니다.

```powershell
$app = (Get-Content -Raw app.config.json | ConvertFrom-Json).app
gwctl apps show $app
gwctl apps sync $app --dry-run
```

웹의 표시명·설명·`apis`가 우선입니다. 로컬에서만 바꾼 값은 먼저 비교하고 승인 후 `gwctl apps sync $app`으로 가져옵니다. sync는 웹을 변경하지 않습니다. 아래는 `todo`가 이미 있는 앱에 `openai`를 추가하는 예입니다.

```powershell
$config = Get-Content -Raw app.config.json | ConvertFrom-Json
$apis = @(($config.apis + @('openai')) | Select-Object -Unique)
$changes = ConvertTo-Json -Compress @{ apis = $apis }
gwctl apps set $app --json $changes --dry-run
```

`apis`는 전체 교체이며 `[]`는 전부 해제합니다. 적용 직전에 `show`로 다시 확인하고 변경이 있으면 처음부터 비교합니다. 승인 후 `--dry-run` 없이 반영하거나 `/gw/dev`에서 저장하고 다시 sync합니다. CLI가 없으면 웹의 전체 목록과 로컬 설정을 맞춥니다. `apps deploy`는 로컬 `apis`를 웹에 게시하는 명령이 아닙니다.

## 3. 요청 방식 선택

- [JSON REST](rest-api-guide.md): `apiFetch`를 사용합니다. [SDK·SSE](openai-api-guide.md)와 파일은 별도 어댑터를 사용합니다. [여러 API를 연결하는 모델 도구](tool-calling-guide.md)는 각 클라이언트를 조합합니다.
- 원본 응답이 필요한 경우 `src/gateway/<api>.ts` 안에서 실제 카탈로그 이름을 고정하고 응답 상태를 먼저 확인합니다.

```ts
const { baseURL, fetch: send } = createGatewayTransport('files')
const response = await send(`${baseURL}/download`, { signal })
if (!response.ok) throw toApiError(response.status, await readJson(response))
return response.blob()
```

`createGatewayTransport`, `readJson`, `toApiError`는 `./client`에서 가져옵니다. 위 경로는 예시입니다. 파일은 Gateway·로컬 프록시·백엔드의 지원 형식, 크기와 시간 제한을 먼저 확인합니다. 업로드는 계약에 맞는 `FormData`를 `body`로 전달하고 multipart 경계는 브라우저에 맡깁니다. 다운로드 URL은 사용 후 해제합니다.

## 4. 검증

로컬 페어링, PROD `/app/<app>/api/...`, STAGE `/app/<app>-stage/api/...`와 딥링크를 확인합니다. STAGE도 `devUpstream`이 없으면 운영 백엔드를 공유할 수 있습니다. 실제 변경 대신 테스트 응답을 우선 사용합니다. [오류별 조치](troubleshooting.md)를 확인하고 `npm run verify`를 실행합니다.
