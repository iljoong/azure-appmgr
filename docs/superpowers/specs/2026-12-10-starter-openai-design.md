# Azure OpenAI(Foundry) `openai` API와 `starter-openai` 챗봇 설계

- 작성일: 2026-12-10 · 상태: 구현됨 · 구현 계획: [2026-12-10 · starter-openai](../plans/2026-12-10-starter-openai.md)
- 근거: [Azure OpenAI Responses API·SDK·SSE 호환성 리서치](../../research/azure-openai-responses-api-catalog-analysis.md)

## 1. 의도

Foundry의 Azure OpenAI v1 endpoint(`https://caldova-ikaifoundry.services.ai.azure.com/openai/v1`)를 `pgapi`·`todo`와 같은 API 카탈로그 항목 `openai`로 등록해, 게이트웨이 뒤의 독립 앱이 OpenAI SDK로 Responses API를 호출하게 한다. 사용자마다 Azure RBAC를 주지 않고 **게이트웨이 관리 ID(`ikgw-gateway-mi`, Foundry User 역할)** 로만 호출한다. `apps/starter-openai`는 이 연동을 보여주는 간단한 스트리밍 챗봇 샘플이다.

## 2. 목표·비목표

**목표**
- API 레코드별 인증 방식 선택: 사용자 위임(기존) 또는 게이트웨이 관리 ID.
- 공유 관리 ID가 열 수 있는 upstream 작업을 API 레코드별 허용 목록으로 제한.
- 브라우저 OpenAI JS SDK가 게이트웨이 경유로 `POST /responses`(SSE 포함)를 호출하는 샘플 앱.

**비목표**
- 게이트웨이 내부 OpenAI SDK, API key 인증, Node/Python SDK의 게이트웨이 직접 호출.
- `store: true`, `previous_response_id`, background, retrieve/delete/cancel, 파일·도구·이미지 입력, Realtime.
- API별 timeout, 서버측 모델 허용 목록·사용량 제한, `packages/gateway-dev`의 SSE flush 보강(후속 과제).

**반목표(되면 실패)**
- 기존 `pgapi`·`todo` 레코드나 동작이 바뀌는 것.
- 관리 ID 경로가 로그인·앱 접근·`apis` 검사를 건너뛰는 것.
- 브라우저에 Azure 토큰·키가 노출되는 것.

## 3. API 레코드 스키마 확장

`auth`·`operations`는 신규 필드다. 기존 검증기는 이 필드를 버렸으므로, 검증·직렬화·관리 화면에서 모두 보존해야 한다.

| 필드 | 값 | 의미 |
|---|---|---|
| `auth` | 생략 또는 `"user"` | 기존 동작: 세션 사용자 MSAL silent 토큰 |
| `auth` | `"managed-identity"` | 게이트웨이 Azure credential(`AZURE_CLIENT_ID`가 가리키는 사용자 할당 관리 ID)의 토큰 |
| `operations` | 생략 또는 `null` | 모든 메서드·경로 허용(기존 동작) |
| `operations` | `["POST /responses"]` | 나열한 작업만 허용 |
| `operations` | `[]` | `INVALID_API` 오류 |

- 정규화 결과는 항상 `auth`와 `operations`(`null` 또는 배열)를 포함한다. 기존 레코드는 마이그레이션 없이 `auth: "user"`, `operations: null`이 된다.
- 작업 형식: `^(GET|POST|PUT|PATCH|DELETE) /\S*$`. 경로는 upstream 기준 상대 경로이며 요청 경로(query 제외)와 정확히 일치해야 한다. 중복은 제거한다. 와일드카드는 지원하지 않는다.
- `openai` 등록값:

```json
{
  "name": "openai",
  "upstream": "https://caldova-ikaifoundry.services.ai.azure.com/openai/v1",
  "devUpstream": null,
  "scopes": ["https://ai.azure.com/.default"],
  "auth": "managed-identity",
  "operations": ["POST /responses"]
}
```

## 4. 게이트웨이 동작

요청 처리 순서(`/app/{app}/api/{api}/...`): 로그인·개발 세션 확인 → 앱 접근·same-origin 검사 → `app.apis` 포함 확인 → 레코드 조회 → **`operations` 검사** → **인증 방식별 토큰 취득** → 프록시.

- 허용되지 않은 작업은 upstream 호출·토큰 취득 없이 403 `OPERATION_NOT_ALLOWED`.
- `managed-identity`: `auth.acquireAppToken(scopes)`가 credential `getToken(scopes)`를 호출한다. 실패하면 502 `UPSTREAM_AUTH_UNAVAILABLE`을 반환하고, 로그에는 API 이름과 오류 이름만 남긴다. 사용자 세션은 유지하며 `CONSENT_REQUIRED`·재로그인으로 바꾸지 않는다. 토큰 캐시·갱신은 `@azure/identity`에 맡긴다.
- credential은 `index.mjs`에서 `DefaultAzureCredential` 하나를 만들어 Table Storage와 auth 계층이 공유한다. ACA에서는 `AZURE_CLIENT_ID`로 `ikgw-gateway-mi`를 선택하고, 로컬 `--dev`에서는 개발자의 Azure CLI 로그인을 사용한다.
- 프록시는 클라이언트의 `api-key` 헤더도 제거한다(모든 API 공통). 응답 `content-type`이 `text/event-stream`이면 `writeHead()` 직후 `flushHeaders()`를 호출한다.
- 관리 화면 API 폼에 인증 방식(select)과 허용 작업(textarea, 한 줄에 하나, 비우면 전체 허용)을 추가하고, 목록에 인증 방식을 표시한다.
- (최종 리뷰 반영) `managed-identity` API는 게이트웨이 신원 권한을 공유하므로 `Gateway.Admin`만 앱 `apis`에 새로 연결할 수 있다. 개발자 API(`POST`/`PUT /gw/api/dev/apps`)에서 기존 레코드에 없던 관리 ID API를 추가하면 403 `API_REQUIRES_ADMIN`이며, 이미 연결된 항목은 유지할 수 있다.

## 5. `apps/starter-openai`

`apps/starter-template` 복사본(독립 배포 단위). `packages/gateway-dev`는 수정하지 않는다.

- `app.config.json`: `app: "starter-openai"`, `displayName: "OpenAI 챗봇"`, `port: 5176`, `apis: ["openai"]`. 커밋 값의 `gatewayUrl`·`deploy.*`는 빈 문자열.
- 의존성 `openai`(JS SDK). SDK 생성은 계약 계층 `src/gateway/openai.ts`에만 둔다.
  - `baseURL`은 `import.meta.env.BASE_URL` + `api/openai/`의 절대 URL, `apiKey`는 비밀이 아닌 placeholder, `dangerouslyAllowBrowser: true`, `maxRetries: 0`.
  - 사용자 지정 `fetch`는 같은 출처 쿠키를 쓰고, 401 `AUTH_REQUIRED`면 기존 `safeLoginUrl` 규칙으로 로그인 이동한다. 성공 응답 본문은 소비하지 않는다.
  - SDK가 붙이는 placeholder `Authorization`은 게이트웨이·gateway-dev가 제거·교체한다. 앱 코드에 인증 헤더 조작을 두지 않는다(계약 검사 준수).
- 챗봇(`src/chat/*`, `App.tsx`)
  - deployment `gpt-6.1-sol`, system instructions, `max_output_tokens`는 `src/chat/settings.ts` 상수.
  - 멀티턴: `store: false`, 매 요청에 최근 대화(최대 20 메시지)를 `input`으로 전송.
  - `stream: true`; `response.output_text.delta`를 누적하고 `response.completed`만 성공. `response.failed`·`response.incomplete`·`error`·terminal 없는 종료는 미완료로 표시.
  - 중지 버튼(AbortController), 새 대화 버튼, Enter 전송/Shift+Enter 줄바꿈. 대화는 메모리에만 보관. 텍스트는 `pre-wrap`.
  - 오류: 게이트웨이 `{code}`는 기존 `describeError` 문구, OpenAI SDK 오류는 상태별 한국어 문구(401/403/404/429/5xx). 중지는 오류로 표시하지 않음.

## 6. 빌더 재량(내가 정한 사항)

- 작업 문자열 정확 일치·대문자 메서드만 허용.
- 프록시의 `api-key` 제거를 모든 API에 적용(사용자 위임 API에서도 브라우저가 공급자 키를 보낼 이유가 없음).
- `max_output_tokens`는 2048, 최근 대화 20 메시지.
- 오류 코드 이름 `OPERATION_NOT_ALLOWED`, `UPSTREAM_AUTH_UNAVAILABLE`.

## 7. 검증

- 게이트웨이: 검증기·레지스트리 round trip, 작업 허용 목록, 관리 ID 토큰 경로·오류, `api-key` 제거, SSE flush 단위 테스트. `npm test`, `npm run lint`.
- 앱: 모의 SSE로 delta 누적·완료/미완료·중지·401 이동·오류 문구. `npm run verify`.
- 실제 Azure: 게이트웨이 재배포 → `openai` 등록 → 로컬 페어링·ACA 양쪽 챗봇 스트리밍, 허용 외 경로 403 확인. 기록은 로컬 [환경별 `deployments.md`](../../../infra/environments/README.md).
