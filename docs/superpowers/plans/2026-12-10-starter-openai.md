# Azure OpenAI(Foundry) `openai` API 카탈로그 연동과 `starter-openai` 챗봇 샘플 구현 계획

- 작성일: 2026-12-10 · 브랜치: `feature/starter-openai` · 상태: **검토 대기**
- 근거: [Azure OpenAI Responses API·SDK·SSE 호환성 리서치](../../research/azure-openai-responses-api-catalog-analysis.md)
- 전제(사용자 제공): endpoint `https://caldova-ikaifoundry.services.ai.azure.com/openai/v1`, Gateway 관리 ID `ikgw-gateway-mi`에 Foundry User 역할 부여 완료

## 1. 목표

1. `pgapi`·`todo`처럼 API 카탈로그에 `openai` 항목을 등록하고, 앱은 `/app/<app>/api/openai/responses`로 호출한다.
2. Azure 호출 인증은 **로그인 사용자 위임이 아니라 Gateway 관리 ID(`ikgw-gateway-mi`)** 로 한다. 사용자 RBAC·위임 동의가 필요 없다.
3. `apps/starter-openai`에 **OpenAI JS SDK(`openai`)로 Responses API 스트리밍을 쓰는 간단한 챗봇**을 만든다.

비목표: Gateway 안에서 OpenAI SDK 사용, API key 인증, Node/Python SDK의 Gateway 직접 호출, 응답 저장(`store: true`)·`previous_response_id`·background·파일 업로드·도구 호출, Realtime/WebSocket.

## 2. 검토 결과: ACA 앱 매니저에서 고려할 사항

| # | 항목 | 현재 상태 | 계획 |
|---|---|---|---|
| A1 | **인증 모드** | 모든 API가 `auth.acquireToken(session, scopes)`(사용자 MSAL silent)만 사용. MI에 역할을 줘도 사용되지 않음 | API 레코드에 `auth: "user" \| "managed-identity"` 추가(기본 `user` → pgapi·todo 영향 없음). `managed-identity`는 `@azure/identity`의 credential `getToken(scopes)` 사용 |
| A2 | **credential 선택** | `AZURE_CLIENT_ID`(=`ikgw-gateway-mi`)는 이미 `gateway.bicep`에서 설정, Table Storage용 `DefaultAzureCredential` 존재 | 같은 credential 인스턴스를 재사용해 auth 계층에 주입. 로컬 `--dev`는 `az login` 사용자 자격증명으로 동작(로컬 사용자에게도 역할 필요) |
| A3 | **token audience(scope)** | 문서마다 `https://cognitiveservices.azure.com/.default` / `https://ai.azure.com/.default` 혼재 | Foundry endpoint(`*.services.ai.azure.com`)에 맞춰 `https://ai.azure.com/.default`로 확정(사용자 결정). 두 scope를 섞지 않음 |
| A4 | **오류 구분** | 토큰 실패 시 `CONSENT_REQUIRED`/재로그인으로 변환 | MI 실패는 502 `UPSTREAM_AUTH_UNAVAILABLE`(신규)로 구분하고 로그에 원인만 기록. 로그인 세션·앱 접근·`apis` 검사는 그대로 유지 |
| A5 | **공유 ID의 권한 범위** | 프록시는 upstream 아래 **모든 경로·메서드** 전달. `/openai/v1` 등록 시 files·vector stores·fine-tuning·다른 사용자의 `GET/DELETE /responses/{id}`까지 열림 | API 레코드에 `operations` 허용 목록 추가(예: `["POST /responses"]`). 생략·`null`이면 기존처럼 전체 허용(pgapi·todo 호환). 불일치 시 403 `OPERATION_NOT_ALLOWED` |
| A6 | **클라이언트 자격증명 헤더** | `authorization`은 제거·교체되지만 `api-key`는 그대로 전달 | Gateway 프록시에서 `api-key`도 제거. 앱 SDK는 비밀이 아닌 placeholder만 사용 |
| A7 | **SSE** | `pipeline` 기반 바이트 스트리밍은 이미 동작. `flushHeaders()` 없음 | `text/event-stream` 응답에서 `writeHead()` 직후 `flushHeaders()`(Gateway). 이벤트 파싱·재생성은 하지 않음 |
| A8 | **timeout** | 두 프록시 모두 최초 응답 **헤더**까지 30초(스트림 전체 제한 아님) | 샘플은 `stream: true`만 사용하므로 30초 유지. API별 timeout 필드는 이번 범위 제외(후속) |
| A9 | **CSRF·Origin** | 쿠키 POST는 same-origin 필요 | 브라우저 SDK는 같은 출처 `fetch`라 그대로 통과. 검사 완화 없음 |
| A10 | **본문 1 MiB** | API 본문 상한 1 MiB | `store: false`라 매 턴 대화 전체를 보냄 → 앱에서 최근 N턴(예: 20 메시지)만 전송 |
| A11 | **비용·모델 통제** | 프런트 제한만 가능 | 이번 범위: 앱 상수로 deployment 고정, `max_output_tokens` 지정. 서버측 모델 허용 목록·사용량 제한은 후속 과제로 문서화 |
| A12 | **네트워크** | Gateway는 VNet ACA 환경 | Foundry 리소스가 public network 차단이면 private endpoint + `privatelink.services.ai.azure.com`/`openai.azure.com` DNS 필요. 배포 전 확인(V3) |
| A13 | **ACA ingress·replica** | ingress request timeout 240초, Gateway replica 1(메모리 세션) | 챗봇 응답은 짧게(`max_output_tokens`) 유지. 장시간 생성은 범위 외. replica 증설 없음 |
| A14 | **로그·정보 보호** | 프록시는 본문을 로그하지 않음 | 프롬프트·응답을 로그에 남기지 않는 현행 유지. MI 오류 로그에 토큰 미포함 |
| A15 | **관리 화면** | API 폼은 `name/upstream/devUpstream/scopes`만 PUT → 새 필드가 저장 시 지워짐 | 폼에 인증 방식 선택과 허용 작업(줄 단위) 추가, 목록에 표시. ETag 전체 PUT에 새 필드 포함 |

## 3. 변경 설계

### 3.1 카탈로그 레코드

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

- `auth`·`operations`는 **신규 필드**다. 현재 `validateApi()`는 `name`, `upstream`, `devUpstream`, `scopes`만 반환하므로 지금 레코드에 넣어도 저장·로드 시 버려진다.
- 기존 API 호환 표기:

  | 필드 | 값 | 의미 |
  |---|---|---|
  | `auth` | 생략 또는 `"user"` | 기존 동작: 로그인 사용자 위임 토큰 |
  | `auth` | `"managed-identity"` | Gateway 관리 ID 토큰 |
  | `operations` | 생략 또는 `null` | **모든 메서드·경로 허용**(기존 동작) |
  | `operations` | `["POST /responses", ...]` | 나열한 작업만 허용 |
  | `operations` | `[]` | 검증 오류(`INVALID_API`). "전부 차단"과 혼동을 막기 위해 허용하지 않음 |

  기존 `pgapi`·`todo` 레코드는 수정·마이그레이션 없이 `auth: "user"`, `operations: null`로 정규화되어 동일하게 동작한다. 관리 화면은 `operations: null`을 "전체 허용"으로 표시하고, 입력란을 비우면 `null`로 저장한다.
- `operations` 형식: `METHOD /path`. 경로는 upstream 기준 상대 경로, 정확히 일치(쿼리 제외). `*` 패턴은 이번에 지원하지 않음.
- 앱 레코드: `starter-openai`의 `apis: ["openai"]`.

### 3.2 Gateway 변경 파일

| 파일 | 변경 |
|---|---|
| `gateway/src/registry/validate.mjs` | `auth`, `operations` 검증·반환 |
| `gateway/src/registry/registry.mjs` | 직렬화 round trip에 새 필드 보존 |
| `gateway/src/auth.mjs` | `acquireAppToken(scopes)`(credential `getToken`) 추가 |
| `gateway/index.mjs` | credential 1개 생성 후 Table store·auth에 공유 |
| `gateway/src/server.mjs` | `operations` 검사 → 인증 모드 분기 → 프록시. MI 오류는 `UPSTREAM_AUTH_UNAVAILABLE` |
| `gateway/src/proxy.mjs` | `api-key` 제거, SSE `flushHeaders()` |
| `gateway/src/admin-page.mjs`, `gateway/public/admin.js` | 인증 방식·허용 작업 편집/표시 |
| `gateway/registry.sample.json` | `openai` 예시 추가(가상 endpoint) |
| 테스트 | `validate.test`, `registry.test`, `auth.test`, `server.test`, `proxy.test`, `admin.test`에 새 동작 케이스 |

### 3.3 `apps/starter-openai`

`apps/starter-template`을 복사(`node_modules`, `dist`, `registration`, `.env` 제외)한 독립 앱. `packages/gateway-dev`는 수정하지 않는다.

- `app.config.json`: `app: "starter-openai"`, `displayName: "OpenAI 챗봇"`, `port: 5176`, `apis: ["openai"]`, `gatewayUrl`·`deploy.*`는 빈 문자열. `index.html` `<title>` 일치.
- 의존성: `openai`(npm 최신 v5+) 추가, lockfile 갱신.
- `src/gateway/openai.ts`(계약 계층, 직접 `fetch` 허용 위치):
  - `new OpenAI({ baseURL: new URL(\`${BASE_URL}api/openai/\`, location.origin).href, apiKey: 'gateway-session', dangerouslyAllowBrowser: true, maxRetries: 0, fetch: gatewayFetch })`
  - `gatewayFetch`: `credentials: 'same-origin'`, 401 `AUTH_REQUIRED`면 `safeLoginUrl`로 이동(기존 `apiFetch`와 동일 규칙). 성공 응답 본문은 읽지 않고 그대로 반환(SSE 유지).
  - SDK가 붙이는 placeholder `Authorization`은 Gateway·gateway-dev가 제거·교체하므로 클라이언트에서 헤더 조작 코드를 두지 않는다(계약 검사 `no-authorization-header`·`no-bearer` 준수).
  - `describeChatError`: Gateway `{code}` 오류는 기존 `describeError` 문구로, Azure `{error}` 오류는 상태별 한국어 문구로 변환(429 등).
- `src/chat/*` + `App.tsx`: 챗봇 UI
  - 메시지 목록(사용자/어시스턴트), 입력창(Enter 전송, Shift+Enter 줄바꿈), 전송·**중지**(AbortController)·새 대화 버튼.
  - `responses.create({ model, instructions, input: 최근 대화, stream: true, store: false, max_output_tokens })`, `response.output_text.delta` 누적, `response.completed`만 성공 처리, `failed`/`incomplete`/스트림 종료는 "응답이 완료되지 않았습니다" 표시.
  - 대화는 메모리에만 보관(새로고침 시 초기화). 텍스트는 `white-space: pre-wrap`으로 표시(마크다운 렌더링 없음).
  - `model`(deployment 이름)과 system instructions는 `src/chat/settings.ts` 상수.
- `README.md`·`AGENTS.md`: 앱 설명, `openai` API 등록 요청, deployment 상수 변경 방법을 추가.
- 테스트(vitest): SSE 응답을 흉내 낸 `fetchImpl`로 delta 누적·완료/미완료·중지·401 이동·오류 문구 검증. `npm run verify` 통과.

### 3.4 문서

- [게이트웨이 README](../../../gateway/README.md): API 레코드 `auth`·`operations`, `UPSTREAM_AUTH_UNAVAILABLE`/`OPERATION_NOT_ALLOWED`.
- [레지스트리 등록 가이드](../../../manual/registry-app-api-registration-guide.md): 관리 ID API 등록 절차, MI 역할 부여 명령 예시(값은 placeholder).
- [인프라 README](../../../infra/README.md): Gateway MI의 Foundry 역할·네트워크 확인 절차(재사용 가능한 절차만).
- [문서 인덱스](../../README.md): 이 계획 추가, 리서치 상태 `미구현` → `부분 구현`.

## 4. 작업 순서

1. Gateway: validate/registry(`auth`, `operations`) + 테스트
2. Gateway: auth MI 토큰 + server 분기·operations 검사 + 테스트
3. Gateway: proxy `api-key` 제거·SSE flush + 테스트
4. Gateway: 관리 화면 필드 + 테스트 → `npm test`, `npm run lint`
5. `apps/starter-openai` 복사·설정·SDK 계층·챗봇 UI·테스트 → `npm run verify`
6. 문서 갱신
7. 로컬 통합 확인(모의 SSE upstream으로 Gateway → 앱 경로)
8. 커밋(사용자의 미추적 `apps/starter-dashboard/`는 포함하지 않음)

## 5. 실제 환경 검증(구현 후, 사용자와 함께)

- **V1** Gateway 재배포 후 `/gw/admin`에 `openai` 레코드 등록, `starter-openai`에 연결.
- **V2** 관리 ID 토큰으로 `POST /responses`(JSON·SSE) 성공 확인(scope `https://ai.azure.com/.default`). 401이면 토큰 audience와 역할 할당 범위를 점검.
- **V3** 403/네트워크 오류 시 역할 할당 범위와 Foundry 네트워크(private endpoint·DNS) 점검.
- **V4** 로컬 페어링(`npm run dev`)과 ACA 배포 양쪽에서 챗봇 스트리밍·중지 확인. `GET /responses/x` 등 허용 외 경로가 403인지 확인.
- 배포·전환 기록은 로컬 [환경별 `deployments.md`](../../../infra/environments/README.md)에만 남긴다.

## 6. 결정 사항(2026-12-10 사용자 확인)

1. 모델 deployment: `gpt-6.1-sol` (`src/chat/settings.ts` 상수).
2. `operations` 허용 목록을 이번에 구현한다. `openai`는 `["POST /responses"]`만 허용.
3. API 이름 `openai`, 앱 ID `starter-openai`, 포트 `5176`.
4. 멀티턴은 클라이언트가 최근 대화를 매번 전송(`store: false`).
5. `packages/gateway-dev`의 SSE `flushHeaders()` 보강은 이번 범위에서 제외(후속 과제).
