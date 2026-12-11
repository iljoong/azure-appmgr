# 스타터 앱에서 OpenAI API 사용하기

- 대상: `starter-template`으로 만든 클라이언트 앱에 게이트웨이의 `openai` API(Azure OpenAI Responses API)를 연결하는 개발자와 AI 코딩 도구
- 완성 예시: 저장소의 [`apps/starter-openai`](../apps/starter-openai/) 챗봇. 이 문서의 코드는 이 구현에서 그대로 가져왔습니다.
- 관련 문서: [관리 ID 인증 API 등록](registry-app-api-registration-guide.md#81-관리-id-인증-api), [게이트웨이 인증과 API 토큰](gateway-authentication-guide.md), [클라이언트 앱 개발](client-app-development-guide.md)

**AI 코딩 도구:** [작업 절차](#3-작업-절차)를 순서대로 진행하고, 각 단계의 **완료 조건**을 확인한 다음 단계로 넘어갑니다. 코드를 바꾸기 전에 [2장](#2-사전-조건-관리자-영역)과 [4장](#4-규칙)을 읽으세요. 앱의 `AGENTS.md` 필수 규칙도 그대로 적용됩니다.

## 1. 동작 방식

```text
브라우저 (openai SDK, apiKey 자리 값)
  │  POST {앱 base}/api/openai/responses   ← 동일 출처, 세션 쿠키
  ▼
게이트웨이: 로그인 세션 → 앱 접근 권한 → 앱 apis에 openai 포함 여부 → operations 허용 목록
          → 브라우저의 Authorization·api-key·쿠키 제거 → 관리 ID 토큰(https://ai.azure.com/.default) 첨부
  ▼
Foundry: https://<resource>.services.ai.azure.com/openai/v1/responses
```

이 구조에서 앱 코드가 따라야 할 결과:

- **브라우저에는 키도 토큰도 없습니다.** SDK가 요구하는 `apiKey`에는 자리 값만 넣고, 게이트웨이(로컬에서는 `gateway-dev`)가 업스트림으로 전달하기 전에 이 헤더를 제거합니다.
- **허용 작업은 API 카탈로그의 `operations`가 결정합니다.** 기본 등록값은 `POST /responses`뿐입니다. `GET /responses/{id}`, `previous_response_id`로 서버 저장 대화 잇기, Conversations, Files, Vector stores, Embeddings, Chat Completions를 호출하면 403 `OPERATION_NOT_ALLOWED`입니다. 이런 기능이 필요하면 관리자에게 `operations` 추가를 요청합니다.
- **대화 상태는 클라이언트가 관리합니다.** `store: false`로 호출하고 최근 메시지를 매 요청 `input`에 담아 보냅니다.
- **업스트림에는 사용자 신원이 전달되지 않습니다.** 모델 호출은 게이트웨이 관리 ID 권한으로 실행됩니다.

## 2. 사전 조건 (관리자 영역)

API 카탈로그, 게이트웨이 관리 ID 역할, 모델 배포는 관리자가 준비합니다. 관리자가 개발 앱 연결을 허용하면 개발자는 자신의 개발 앱에 API를 직접 연결할 수 있습니다.

| 항목 | 기대 상태 | 빠졌을 때 앱이 받는 응답 |
| --- | --- | --- |
| API 카탈로그 `openai` | `upstream` = `https://<resource>.services.ai.azure.com/openai/v1`, `scopes` = `https://ai.azure.com/.default`, `auth` = `managed-identity`, `operations` = `POST /responses` | 403 `API_NOT_ALLOWED` 또는 404 |
| 게이트웨이 관리 ID 역할 | Foundry 리소스에 `Foundry User`(또는 동등한 데이터 평면 역할) | 403(게이트웨이 코드 없음) |
| 앱 레코드 `apis` | `openai` 포함. 카탈로그에서 **개발 앱 연결 허용**을 켜면 개발자가 `/gw/dev` 또는 `gwctl`로 자기 개발 앱에 연결 가능 | 403 `API_NOT_ALLOWED` |
| 모델 배포 이름 | Foundry 리소스의 배포 이름(예: `gpt-6.1-sol`) | 404(게이트웨이 코드 없음) |

카탈로그 `auth`를 `user`(로그인 사용자 위임)로 바꾸면, 게이트웨이 앱 등록에 Azure Machine Learning Services(`https://ai.azure.com`)의 위임 권한 `user_impersonation`과 관리자 동의가 필요합니다. 없으면 403 `CONSENT_REQUIRED`입니다. 이때는 각 사용자에게도 Foundry 역할이 필요합니다. 앱 코드는 두 모드에서 같습니다.

## 3. 작업 절차

작업 디렉터리는 앱 프로젝트 루트(`app.config.json`이 있는 곳)입니다.

### 단계 1. SDK 설치

```powershell
npm install openai
```

**완료 조건:** `package.json`의 `dependencies`에 `openai`(v7 이상)가 있습니다. `devDependencies`에 설치하면 안 됩니다.

### 단계 2. 앱 설정에 API 추가

`app.config.json`의 `apis`에 카탈로그 이름을 추가합니다. 다른 필드는 바꾸지 않습니다.

```json
"apis": ["openai"]
```

**완료 조건:** `npm run check`가 통과합니다.

### 단계 3. 빌드 테스트가 SDK를 링크하도록 수정

`test/build.test.ts`의 "production build succeeds without gateway-dev" 테스트는 임시 디렉터리에 `react`, `react-dom`만 링크합니다. 이 상태로 `openai`를 import하면 빌드 테스트가 실패하므로, 링크 목록을 `package.json`의 `dependencies`에서 읽도록 바꿉니다.

```ts
// 변경 전
for (const name of ['vite', 'react', 'react-dom', 'scheduler']) {
// 변경 후
const { dependencies } = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
for (const name of ['vite', 'scheduler', ...Object.keys(dependencies)]) {
```

`readFileSync`가 import되어 있지 않으면 `node:fs` import에 추가합니다.

**완료 조건:** 루프가 `dependencies` 전체를 링크합니다.

### 단계 4. 게이트웨이 오류 문구 추가

`src/gateway/client.ts`의 `CODE_COPY`에 두 코드를 추가하고, 코드별 문구 조회 함수를 export합니다. 게이트웨이 계약이 바뀌는 변경이므로 `src/gateway` 수정이 허용됩니다.

```ts
const CODE_COPY: Record<string, string> = {
  // ...기존 항목 유지
  OPERATION_NOT_ALLOWED: '이 API에서 허용되지 않은 작업입니다. 레지스트리의 API operations 설정을 확인하세요.',
  UPSTREAM_AUTH_UNAVAILABLE: '게이트웨이가 API 호출용 토큰을 받지 못했습니다. 게이트웨이 관리자에게 문의하세요.',
}

export function codeCopy(code: string): string | undefined {
  return Object.hasOwn(CODE_COPY, code) ? CODE_COPY[code] : undefined
}
```

**완료 조건:** `codeCopy`가 export되고, 기존 `describeError` 동작은 그대로입니다.

### 단계 5. SDK 클라이언트 팩토리 추가

`src/gateway/openai.ts`를 새로 만듭니다. 앱에서 OpenAI 클라이언트를 만드는 곳은 이 파일 하나뿐입니다.

```ts
import OpenAI, { APIConnectionError, APIError, APIUserAbortError } from 'openai'
import { ApiError, codeCopy, describeError, loginFallback, readJson, resolveDeps, safeLoginUrl, type GatewayDeps } from './client'

// 게이트웨이가 사용자 세션을 확인하고 관리 ID 토큰으로 바꿔 전달하므로 브라우저에는 비밀 값이 없다.
// SDK가 요구하는 apiKey 자리 값은 게이트웨이와 gateway-dev가 업스트림 전달 전에 제거한다.
const PLACEHOLDER_KEY = 'gateway-managed'

export function createOpenAIClient(deps: GatewayDeps & { origin?: string } = {}): OpenAI {
  const { fetchImpl, navigate, location } = resolveDeps(deps)
  const base = import.meta.env.BASE_URL.endsWith('/') ? import.meta.env.BASE_URL : `${import.meta.env.BASE_URL}/`
  const origin = deps.origin ?? window.location.origin

  const gatewayFetch: typeof fetch = async (input, init) => {
    const response = await fetchImpl(input, { ...init, credentials: 'same-origin' })
    if (response.status === 401) {
      const body = await readJson(response.clone())
      const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      if (record.code === 'AUTH_REQUIRED') navigate(safeLoginUrl(record.loginUrl) ?? loginFallback(location))
    }
    return response
  }

  return new OpenAI({
    baseURL: new URL(`${base}api/openai`, origin).href,
    apiKey: PLACEHOLDER_KEY,
    dangerouslyAllowBrowser: true,
    maxRetries: 0,
    fetch: gatewayFetch,
  })
}

export function isAbort(error: unknown): boolean {
  return error instanceof APIUserAbortError || (error instanceof DOMException && error.name === 'AbortError')
}

export function describeChatError(error: unknown): string {
  if (isAbort(error)) return ''
  if (error instanceof APIConnectionError) return '네트워크 오류로 요청하지 못했습니다.'
  if (error instanceof APIError) {
    const code = typeof error.code === 'string' ? error.code : undefined
    const copy = code ? codeCopy(code) : undefined
    if (copy) return copy
    switch (error.status) {
      case undefined: return '응답 스트림 처리 중 오류가 발생했습니다. 다시 시도하세요.'
      case 401: return '로그인이 필요합니다. 로그인 화면으로 이동합니다.'
      case 403: return '모델을 호출할 권한이 없습니다. 게이트웨이 관리 ID의 Foundry 역할을 확인하세요.'
      case 404: return '모델 배포를 찾을 수 없습니다. 모델 배포 이름을 확인하세요.'
      case 429: return '요청이 많아 잠시 제한되었습니다. 잠시 후 다시 시도하세요.'
    }
    if (error.status >= 500) return 'OpenAI 서비스가 응답하지 못했습니다. 잠시 후 다시 시도하세요.'
    return describeError(new ApiError(error.status, { code }))
  }
  return describeError(error)
}
```

옵션별 이유:

| 옵션 | 이유 |
| --- | --- |
| `baseURL` = 앱 base + `api/openai` | 앱은 `/app/<app>/` 아래에서 실행되므로 base 경로를 하드코딩하지 않고 `import.meta.env.BASE_URL`에서 만듭니다. SDK가 뒤에 `/responses`를 붙입니다. |
| `fetch: gatewayFetch` | 세션 쿠키를 보내고(`same-origin`), 401 `AUTH_REQUIRED`이면 검증한 `loginUrl`로 이동합니다. `apiFetch`와 같은 계약입니다. |
| `apiKey` 자리 값 | SDK 필수 값일 뿐이며 업스트림에 전달되지 않습니다. 실제 키를 넣으면 안 됩니다. |
| `dangerouslyAllowBrowser: true` | 브라우저 실행에 필요합니다. 브라우저에 비밀 값이 없으므로 안전합니다. |
| `maxRetries: 0` | 게이트웨이 거부(403·429)를 SDK가 조용히 반복하지 않게 하고, 사용자가 다시 시도하게 합니다. |

**완료 조건:** `npm run typecheck`와 `npm run check`가 통과합니다.

### 단계 6. Responses API 호출 코드 추가

모델 설정은 한 파일에 모읍니다. `src/chat/settings.ts`:

```ts
// Foundry 리소스의 모델 배포 이름. 배포를 바꾸면 이 값만 수정한다.
export const MODEL = 'gpt-6.1-sol'
export const INSTRUCTIONS = '당신은 친절한 한국어 도우미입니다. 간결하고 정확하게 답하세요.'
export const MAX_OUTPUT_TOKENS = 2048
// store:false이므로 서버에 대화가 남지 않는다. 최근 메시지만 매 요청에 함께 보낸다.
export const HISTORY_LIMIT = 20
```

스트리밍 호출은 `src/chat/stream.ts`에 둡니다.

```ts
import type OpenAI from 'openai'
import { HISTORY_LIMIT, INSTRUCTIONS, MAX_OUTPUT_TOKENS, MODEL } from './settings'

export type ChatMessage = { role: 'user' | 'assistant'; content: string }
export type ReplyResult = { status: 'completed' | 'incomplete'; text: string }

export async function streamReply(
  client: OpenAI,
  history: ChatMessage[],
  options: { signal?: AbortSignal; onDelta?: (text: string) => void } = {},
): Promise<ReplyResult> {
  const input = history
    .filter(message => message.content.trim())
    .slice(-HISTORY_LIMIT)
    .map(({ role, content }) => ({ role, content }))
  const stream = await client.responses.create(
    { model: MODEL, instructions: INSTRUCTIONS, input, max_output_tokens: MAX_OUTPUT_TOKENS, store: false, stream: true },
    { signal: options.signal },
  )

  let text = ''
  for await (const event of stream) {
    if (event.type === 'response.output_text.delta') {
      text += event.delta
      options.onDelta?.(text)
    } else if (event.type === 'response.completed') {
      return { status: 'completed', text }
    } else if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') {
      return { status: 'incomplete', text }
    }
  }
  return { status: 'incomplete', text }
}
```

스트리밍이 필요 없으면 한 번에 받습니다.

```ts
const response = await client.responses.create({ model: MODEL, input: '질문', store: false })
const text = response.output_text
```

**완료 조건:** 모든 호출에 `store: false`가 있고, 모델 이름은 `settings.ts`에서만 읽습니다.

### 단계 7. 화면에 연결

`src/App.tsx`에서 다음 규칙을 지킵니다. 전체 예시는 [`apps/starter-openai/src/App.tsx`](../apps/starter-openai/src/App.tsx)에 있습니다.

- 클라이언트는 컴포넌트당 한 번 만듭니다: `const [client] = useState(() => injected ?? createOpenAIClient())`. 테스트에서 주입할 수 있게 `client` prop을 둡니다.
- 요청마다 `AbortController`를 만들어 `signal`로 넘기고, 중지 버튼·새 대화·언마운트에서 `abort()`합니다.
- **중지 판정은 신호로 합니다.** SDK 스트림은 중지되면 예외 없이 끝날 수 있으므로, `streamReply`가 반환된 뒤 `controller.signal.aborted`를 확인해 "중지됨"으로 표시합니다. `catch`에서도 `isAbort(caught) || controller.signal.aborted`이면 오류를 표시하지 않습니다.
- 그 밖의 오류는 `describeChatError(caught)`를 `role="alert"`로 표시합니다.
- 한글 IME 입력 중 Enter로 전송하지 않도록 `event.nativeEvent.isComposing`을 확인합니다.

**완료 조건:** 응답이 스트리밍으로 누적 표시되고, 중지하면 오류 없이 "중지됨"으로 표시됩니다.

### 단계 8. 테스트

전역 `fetch`를 모킹하고 SSE 응답을 돌려줍니다. `/auth/me`는 계정 표시용으로 따로 응답합니다.

```ts
function sse(events: object[]): Response {
  const body = events.map(event => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}
const delta = (text: string) => ({ type: 'response.output_text.delta', delta: text })
const completed = { type: 'response.completed', response: { status: 'completed' } }

vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
  if (String(input).endsWith('/auth/me')) return Response.json({ name: '테스트 사용자', username: 'test@example.com' })
  return sse([delta('안녕'), delta('하세요'), completed])
}))
```

최소한 다음을 검증합니다(예시: [`App.test.tsx`](../apps/starter-openai/src/App.test.tsx)).

- 요청 URL이 앱 base 아래 `api/openai/responses`이고, 본문에 `model`, `store: false`, `stream: true`가 있습니다.
- 델타가 누적 표시됩니다.
- 게이트웨이 오류 `{ "code": "OPERATION_NOT_ALLOWED" }`(403)가 해당 한국어 문구로 표시됩니다.
- 중지하면 오류 없이 중지 상태가 됩니다.

**완료 조건:** 위 테스트가 통과합니다.

### 단계 9. 검증과 API 연결

```powershell
npm run verify                          # typecheck + lint + check + test + build
# 카탈로그에서 개발 앱 연결을 허용하면 /gw/dev에서 기존 API 목록에 openai를 추가합니다.
npm run dev                             # 앱에 연결한 뒤 페어링해 실제 응답 확인
```

**완료 조건:** `npm run verify`가 통과합니다. 앱에 `openai`를 연결한 뒤에는 로컬 페어링에서 실제 모델 응답이 스트리밍으로 표시됩니다. 연결 전에는 403 `API_NOT_ALLOWED`가 발생합니다.

## 4. 규칙

`npm run check`(`scripts/check.mjs`)는 소스 줄 단위로 아래 패턴을 거부합니다. SDK 코드도 예외가 아닙니다.

| 규칙 | 걸리는 예 | 대신 쓸 것 |
| --- | --- | --- |
| `no-authorization-header` | `authorization`이라는 단어(대소문자 무관, 주석 포함) | 헤더를 다루지 않습니다. 인증은 게이트웨이가 처리합니다. |
| `no-bearer` | `Bearer ` 문자열 | 위와 같습니다. |
| `no-direct-fetch` | `src/gateway` 밖의 `fetch(` | SDK 호출은 `createOpenAIClient()`를 통해서만 합니다. |
| `relative-api-path` | `'/api/openai'`처럼 `/`로 시작하는 API 경로 | 앱 base에서 만든 `baseURL`을 씁니다. |
| `no-app-base-path` | `'/app/<app>/'` 하드코딩 | `import.meta.env.BASE_URL` |
| 토큰 저장·MSAL·`@azure/identity` | 브라우저 토큰 취득·저장 | 사용하지 않습니다. |

추가 규칙:

- OpenAI 클라이언트는 `src/gateway/openai.ts`의 `createOpenAIClient()`로만 만듭니다. `new OpenAI(...)`를 다른 파일에 쓰지 않습니다.
- `.env`에 OpenAI 키·엔드포인트를 넣지 않습니다. `.env`에는 `GATEWAY_URL`만 둡니다.
- `packages/gateway-dev`는 수정하지 않습니다. 이 패키지는 이미 `authorization` 헤더를 제거하고 SSE 응답을 그대로 스트리밍합니다.
- 사용자에게 보이는 문구는 한국어로 씁니다.

## 5. 오류 대응

| 증상 | 원인 | 조치 |
| --- | --- | --- |
| 403 `API_NOT_ALLOWED` | 앱 레코드 `apis`에 `openai`가 없음 | 자기 개발 앱의 API 목록에 `openai` 추가 |
| 403 `API_REQUIRES_ADMIN` (앱 설정 저장 시) | 카탈로그에서 관리 ID API의 개발 앱 연결을 허용하지 않음 | 관리자에게 `openai`의 **개발 앱 연결 허용** 요청 |
| 403 `OPERATION_NOT_ALLOWED` | `operations`에 없는 작업 호출(예: `GET /responses/{id}`, `previous_response_id`, Files) | `POST /responses`만 쓰거나 관리자에게 `operations` 추가 요청 |
| 403 `CONSENT_REQUIRED` | 카탈로그 `auth`가 `user`인데 `user_impersonation` 동의가 없음 | [2장](#2-사전-조건-관리자-영역) 참고, 관리자에게 동의 요청 |
| 502 `UPSTREAM_AUTH_UNAVAILABLE` | 게이트웨이가 관리 ID 토큰을 받지 못함 | 운영자가 게이트웨이 `AZURE_CLIENT_ID`와 관리 ID 연결을 확인 |
| 403 (게이트웨이 코드 없음) | 관리 ID(또는 위임 모드의 사용자)에 Foundry 역할 없음 | 관리자에게 `Foundry User` 역할 부여 요청 |
| 404 (게이트웨이 코드 없음) | 모델 배포 이름 또는 upstream 경로(`/openai/v1`) 불일치 | `settings.ts`의 `MODEL`과 카탈로그 `upstream` 확인 |
| 400 (게이트웨이 코드 없음) | 요청 본문 오류(모델이 지원하지 않는 파라미터 등) | 응답 `error.message`를 확인하고 파라미터 수정 |
| 빌드 테스트만 실패(`openai` 모듈을 찾지 못함) | [단계 3](#단계-3-빌드-테스트가-sdk를-링크하도록-수정) 누락 | 링크 목록을 `dependencies` 기준으로 변경 |
| 401 후 로그인 화면으로 이동 | 세션 만료(정상 동작) | 다시 로그인. 로컬 페어링이면 다시 **연결** |

그 밖의 로그인·페어링 오류는 앱의 `.github/references/troubleshooting.md`를 따릅니다.
