# Azure OpenAI Responses API의 API 카탈로그 등록·OpenAI SDK·SSE 호환성 분석

- 조사일: 2026-12-09
- 원조사 저장소 기준: `c1c5efc` (현재 체크아웃의 Git 이력에는 없음)
- 범위: Gateway/BFF와 개발 프록시의 코드 분석, Microsoft/OpenAI/WHATWG 1차 자료 조사, 로컬 모의 upstream 실험. 애플리케이션 구현 변경과 실제 Azure 모델 호출·배포 검증은 포함하지 않는다.

> **기술 검토 · 운영 기능 아님.** 현재 체크아웃에는 Azure OpenAI 예제 앱·카탈로그 항목이나 SDK 통합이 없다.
> 아래 실험은 원조사 기록이다. 저장소 경로와 계약은 현재 코드에 맞췄으며 실제 Azure 인증·응답·ACA ingress는 검증하지 않았다.
> `pgapi`와 `todo`는 [레지스트리 샘플](../../gateway/registry.sample.json)의 예시다.

## 1. 결론

**현재 카탈로그 스키마는 Azure OpenAI Responses API upstream 경로를 표현할 수 있으며, SSE 본문도 기존 프록시에서 증분 전달할 수 있다.** 실제 사용자 위임·카탈로그 등록·운영 호환 여부는 별도로 검증해야 한다. 이 경로 자체에 별도의 WebSocket 서버나 Gateway 내부 OpenAI SDK는 필요하지 않다.

다만 다음 세 가지를 구분해야 한다.

| 구분 | 현재 상태 | 필요한 조치 |
|---|---|---|
| URL 라우팅·JSON 전달 | 기존 카탈로그와 프록시로 가능 | Azure OpenAI upstream 등록, 앱의 `apis`에 연결 |
| 공급자 인증 | 모든 API에 로그인 사용자의 delegated Bearer만 주입 | 사용자 방식은 실제 scope·위임 동의·RBAC 검증 필요. Gateway 관리 ID 또는 API key 방식이면 인증 분기 추가 |
| OpenAI SDK·SSE 운영 호환성 | HTTP 본문·상태·대부분의 헤더·SSE 바이트는 전달 가능 | SDK `baseURL`·BFF 세션 연동, 공급자 인증 헤더 정리, 최초 응답 대기 정책·헤더 flush 보강 |

**기존 사용자 위임 인증은 최소 변경 후보이고, 일반 사용자에게 Azure RBAC를 주지 않으려면 Gateway 관리 ID 방식이 적합하다.** 전자는 실제 테넌트에서 사용자 토큰 취득·추론이 되는지 확인해야 하며, 이번 분석에서 실서비스 동작을 입증한 것은 아니다. 관리 ID가 Responses API나 SSE의 필수조건인 것은 아니다. 반대로 API 이름과 URL만 등록하면 API key 방식까지 자동으로 지원되는 것도 아니다.

공식 v1 계약은 `POST .../openai/v1/responses`, `model`은 배포 이름, `stream: true`는 SSE다. `api-version`이 필요 없는 v1에 일반 `OpenAI` SDK를 연결하는 방식을 우선 권장한다. [S1][S2][S3]

## 2. 현재 구현에서 확인한 사실

### 2.1 호출 경로

```text
운영 브라우저
  POST /app/chat/api/aoai/responses
    → 앱 접근 권한·apis 허용 여부 확인
    → API scopes로 서버에서 토큰 취득
    → POST https://<resource>.openai.azure.com/openai/v1/responses

로컬 브라우저
  POST http://localhost:<port>/app/chat/api/aoai/responses
    → gateway-dev가 개발 세션 헤더 주입
    → 동일한 Cloud Gateway
    → 동일 Azure OpenAI endpoint
```

`parseAppPath()`가 `/app/{app}/api/{api}`를 제거하고, `proxyRequest()`가 upstream의 경로 뒤에 나머지를 붙인다. 따라서 upstream을 `/openai/v1`까지 등록하면 호출 측은 `/responses`만 붙이면 된다. query도 그대로 전달한다. [R1][R2]

### 2.2 카탈로그와 인증

- API 레코드는 `name`, `upstream`, `devUpstream`, `scopes`만 가진다. HTTPS upstream에 경로를 넣을 수 있지만 query·fragment·사용자 정보는 금지한다. `scopes`는 비어 있을 수 없다. [R3]
- `auth`, timeout 등 새 필드를 Table에 직접 추가해도 `validateApi()` 반환값에 없으면 로드·저장 과정에서 버려진다. **레코드만 바꿔서는 새로운 인증 모드나 timeout이 활성화되지 않는다.** [R3][R4]
- 모든 API 요청에 `auth.acquireToken(session, api.scopes)`를 실행한다. 구현은 로그인 때 만든 MSAL client의 `acquireTokenSilent({ account, scopes })`다. OAuth OBO grant를 호출하는 구현은 아니다. [R2][R5]
- `DefaultAzureCredential`은 현재 Table Storage client 생성에 쓰일 뿐, Azure OpenAI 호출 토큰을 자동으로 발급하는 경로가 아니다. [R6]
- 브라우저의 `Authorization`, `Cookie`, 개발 세션 헤더는 Azure upstream으로 넘기지 않고 서버의 Bearer로 교체한다. 다만 **`api-key`는 현재 제거하지 않는다.** Azure SDK가 보낸 `api-key`와 서버 Bearer가 함께 전달될 수 있어 인증 소유권을 명확히 해야 한다. [R1]

### 2.3 프록시는 이미 스트리밍 구조다

Gateway와 로컬 개발 프록시는 모두 `node:http`/`node:https`와 `pipeline(response, res, ...)`를 사용한다. 성공 응답을 먼저 `json()`, `text()`, `Buffer.concat()`으로 모으지 않는다. 개발 프록시에서 본문을 모으는 예외는 개발 세션 만료를 판별하는 **401 응답**뿐이다. [R1][R7]

이 구조는 SSE뿐 아니라 원래 바이트 스트림을 유지하며 backpressure도 Node stream 계층에 맡긴다. 공급자 응답의 `Content-Type`, 요청 ID, `Retry-After` 등도 hop-by-hop 헤더와 `Set-Cookie` 등을 제외하고 통과한다. SSE 지원을 위해 Gateway에서 이벤트를 파싱·재생성할 필요는 없다. [R1][R7]

### 2.4 현재 30초 제한의 정확한 의미

두 프록시의 `timeoutMs = 30_000`은 upstream 요청 생성 시 시작하고 **upstream `response` 이벤트, 즉 응답 헤더 수신 시 해제**된다. 따라서 “30초가 지나면 모든 SSE가 종료된다”는 해석은 틀리다. [R1][R7]

실제 주의점은 다음과 같다.

1. 비스트리밍 생성이나 최초 응답 헤더가 늦은 모델 요청은 30초에 502가 될 수 있다.
2. 개발 프록시의 대기 시간에는 Cloud Gateway의 레지스트리·토큰 취득 시간도 포함된다. Gateway 쪽 timeout만 늘리면 로컬 개발 경로는 여전히 먼저 실패할 수 있다.
3. 현재 두 프록시는 `writeHead()`만 호출하고 `flushHeaders()`는 호출하지 않는다. 공급자가 SSE 헤더만 먼저 보냈다면 다음 홉은 첫 본문까지 헤더를 받지 못할 수 있다.
4. 헤더 수신 이후의 응답 idle 제한·최대 지속시간을 이 코드가 별도로 관리하지는 않는다. Azure ingress나 클라이언트 계층 제한까지 없어지는 것은 아니다.

### 2.5 정적 앱 nginx는 API 스트림 경로에 없다

`/app/{app}/api/*`는 Gateway에서 Azure API로 바로 전달되고, 나머지 정적 경로만 앱 nginx로 간다. 따라서 현재 앱의 `nginx.conf`에 `proxy_buffering off`를 넣는 것으로 API 스트리밍이 개선되지는 않는다. 별도 nginx/APIM/Front Door 등을 API 경로에 추가했을 때 그 홉의 설정을 검토한다. [R2][R8]

## 3. 카탈로그 등록 방법과 인증 선택

### 3.1 기존 사용자 위임 인증을 유지하는 최소 구성

다음은 **현재 스키마로 등록 가능한 API 레코드**다.

```json
{
  "name": "aoai",
  "upstream": "https://<resource>.openai.azure.com/openai/v1",
  "devUpstream": null,
  "scopes": ["https://cognitiveservices.azure.com/.default"]
}
```

검증용 앱에서 시도하려면 `/gw/admin`의 API 카탈로그에 위 레코드를 만들고, 해당 앱의 연결 API에 `aoai`를 추가한다. 기존 앱이라면 사용 중인 API 항목을 유지한다. 관리 API로 수정할 때는 기존 레코드를 GET한 뒤 ETag를 `If-Match`에 넣어 **전체 레코드**를 PUT한다. [R2][R9]

```text
등록 upstream: .../openai/v1
SDK baseURL:  https://<gateway>/app/chat/api/aoai/
SDK method:   responses.create(...)
Azure 요청:   .../openai/v1/responses
```

SDK baseURL에도 `/openai/v1`을 덧붙이면 upstream 경로와 중복된다. `model`에는 Azure에 실제 배포한 deployment 이름을 사용한다. API key나 access token을 카탈로그에 저장하지 않는다.

Azure 쪽에서는 다음을 구분해서 준비한다. [S3][S4][S5]

1. 모델 deployment와 Entra 인증을 지원하는 리소스별 endpoint/custom subdomain을 준비한다.
2. Gateway 앱 등록에서 대상 리소스의 위임 권한이 실제로 제공되는지 확인하고 필요한 동의를 부여한다. 로그인 scope `openid profile offline_access`만으로 대상 API 권한이 자동 부여되지는 않는다.
3. 실제 호출 사용자가 해당 Azure OpenAI 리소스의 `Cognitive Services OpenAI User` 등 필요한 데이터 플레인 권한을 갖게 한다. 앱 동의와 사용자 RBAC는 별개의 조건이다.
4. 선택한 scope로 MSAL silent 취득이 되는지와 실제 Responses 호출을 모두 확인한다. 사용자 인증 요구와 리소스의 401/403을 구분한다.

**scope에 관한 공식 문서 차이가 있다.** 위 JSON은 REST 레퍼런스에 맞춘 예시다. 최신 how-to·v1 수명주기 예제는 `https://ai.azure.com/.default`를 사용하고, REST 레퍼런스는 `https://cognitiveservices.azure.com/.default`를 명시한다. 이 둘을 한 토큰 요청에 섞지 말고, 사용할 endpoint·인증 방식에 맞는 audience를 검증한 다음 카탈로그에 확정한다. [S1][S2][S3]

또한 이번 1차 자료 조사에서는 **커스텀 Gateway 앱에 `user_impersonation`을 추가하는 정확한 Azure OpenAI 위임 권한 등록 절차를 확정하지 못했다.** 그러므로 특정 permission ID를 하드코딩하거나 이 JSON만으로 실호출까지 보장하지 않는다. 사용자 방식이 테넌트에서 성립하지 않거나 사용자별 RBAC를 원치 않으면 3.3의 관리 ID 경로를 구현한다.

### 3.2 v1을 우선하고 legacy preview를 섞지 않는 이유

v1은 upstream에 `/openai/v1`을 넣으면 query 기본값이나 deployment 경로 변환 없이 기존 라우터를 재사용할 수 있다. Microsoft는 v1에 일반 `OpenAI` client를 쓰며 `api-version`은 더 이상 필요하지 않다고 안내한다. preview 기능은 기능별 헤더나 별도 경로가 필요할 수 있으므로 필요한 기능에 한해 확인한다. [S2]

기존 `AzureOpenAI` client는 `apiVersion`/`api_version`을 요구하고 Azure 전용 경로·헤더 규칙을 가진다. 확인한 SDK 소스에서 `/responses`는 `/deployments/{model}` 자동 삽입 대상이 아니다. 구 `/openai/responses?api-version=...` 계열을 유지하려면 해당 버전과 SDK 설정을 별도로 맞춰야 하며, Gateway는 현재 upstream URL 안의 query를 허용하지 않는다. 요청 query 전달은 가능하지만 기본 query 주입 기능은 없다. **처음부터 v1을 쓰는 편이 수정 범위가 작다.** [R1][R3][S6][S7]

### 3.3 Gateway 관리 ID로 호출하려는 경우

사용자가 Gateway에만 로그인하고 Azure OpenAI 리소스 권한은 Gateway 관리 ID에만 부여하려면 구현 변경이 필요하다.

- 카탈로그에 인증 모드 구분을 추가하고 기존 레코드는 사용자 위임으로 해석하여 `pgapi`·`todo` 동작을 유지한다.
- Azure OpenAI 항목만 `ManagedIdentityCredential` 또는 운영 환경에 명시적으로 제한한 credential로 Cognitive Services용 토큰을 받는다.
- 사용자 지정 관리 ID 선택은 기존 ACA identity와 `AZURE_CLIENT_ID`를 재사용할 수 있지만, 코드가 이를 Azure OpenAI 토큰 취득에 사용하도록 연결해야 한다.
- Azure OpenAI 리소스 범위에 해당 principal의 `Cognitive Services OpenAI User` 등 필요한 추론 권한을 부여한다. 로그인 세션 검증·앱 접근 권한·`app.apis` 검사는 관리 ID 모드에서도 유지한다. [S4]
- 관리 ID 오류를 사용자의 `CONSENT_REQUIRED`나 재로그인 요구로 잘못 변환하지 않는다. 서버 인증 장애로 구분한다.

예를 들면 아래처럼 확장할 수 있다. **제안 스키마이며 현재 구현에 넣어도 작동하지 않는다.**

```json
{
  "name": "aoai",
  "upstream": "https://<resource>.openai.azure.com/openai/v1",
  "devUpstream": null,
  "scopes": ["https://cognitiveservices.azure.com/.default"],
  "auth": { "type": "managed-identity" },
  "upstreamHeaderTimeoutMs": 180000
}
```

여기서 180초는 최초 검토용 **예시 정책값**이지 Azure나 SDK가 보장하는 최적값이 아니다. 실제 모델의 헤더 도착시간과 전체 네트워크 경로의 제한에 맞춰 정한다.

### 3.4 API key를 서버에서 주입하려는 경우

이 역시 현재 구조에서는 지원되지 않는다. 비밀 값은 Key Vault 또는 ACA secret으로 관리하고 카탈로그에는 비밀 자체 대신 서버에서 허용한 참조만 둔다. `scopes` 필수 규칙도 인증 모드에 맞게 바꿔야 한다. 모든 요청에 MSAL 토큰부터 받는 현재 코드에 key 헤더만 더하는 방식은 불필요한 사용자 동의 실패를 남긴다. Gateway가 key를 주입한다면 REST 레퍼런스의 `api-key` 헤더를 명시적으로 사용하고, Entra 방식은 `Authorization: Bearer <token>`을 사용한다. 두 인증을 클라이언트 입력에 따라 혼합하지 않는다. [R2][R3][R6][S3]

## 4. OpenAI SDK 호환성의 경계

### 4.1 경로·본문 호환성과 Gateway 인증은 다른 문제다

OpenAI SDK의 `responses.create()`가 만드는 HTTP 요청을 전달할 수 있어도, Gateway가 OpenAI API key 인증 서버가 되는 것은 아니다.

| 호출자 | Gateway 호출 조건 |
|---|---|
| 배포된 브라우저 앱 | 같은 출처의 HttpOnly 로그인 쿠키 사용. SDK가 Azure 비밀을 갖지 않도록 구성 |
| 로컬 Vite 브라우저 앱 | 기존 페어링을 유지. SDK는 localhost의 같은 출처 경로를 호출하고 plugin이 개발 자격증명을 주입 |
| Node/Python SDK에서 Gateway 직접 호출 | 기본 SDK의 Bearer key만으로는 인증되지 않음. 별도 Gateway 세션/개발 자격증명 또는 정식 서비스용 인증 설계 필요 |
| Node/Python SDK에서 Azure 직접 호출 | Azure key 또는 Entra credential 사용. 이 경우 Gateway 카탈로그를 거치는 경로는 아님 |

현재 Gateway 쿠키 모드의 POST는 `Origin`이 Gateway와 같아야 하며, `Origin`이 없거나 `null`이면 `Sec-Fetch-Site: same-origin`을 확인한다. 로컬 Vite 플러그인은 `Origin`이 없을 때만 이 검사로 대체한다. Node/Python SDK는 브라우저처럼 이 정보를 자동으로 넣지 않는다. 원조사의 로컬 모의 호출에서도 **유효한 쿠키만 넣은 POST는 403 `ORIGIN_NOT_ALLOWED`**였다. SDK 호환을 이유로 CSRF 검사를 없애거나 외부 호출자에게 헤더 위조를 인증 방식처럼 안내해서는 안 된다. [R2][R10]

### 4.2 브라우저 연동에 필요한 요소

일반 JS SDK는 브라우저에서 `dangerouslyAllowBrowser: true` opt-in이 필요하다. 아래 예시는 비밀 없는 placeholder와 같은 출처 BFF만 사용하는 **연동 검토용 예시**다. 스타터에 그대로 복사하는 절차가 아니다. 스타터를 확장할 때는 [게이트웨이 계약](../../apps/starter-template/.github/references/gateway-contract.md#2-앱-계약)에 맞춰 스트리밍용 transport를 계약 계층에서 다뤄야 한다. 기존 `apiFetch`는 성공 응답을 JSON으로 읽으므로 SSE 본문을 직접 전달하지 않는다. Gateway 인증·Azure 권한 준비는 별개이며 OpenAI SDK 의존성은 호출 앱에만 필요하다. [S6]

```js
import OpenAI from 'openai'

const client = new OpenAI({
  baseURL: new URL(`${import.meta.env.BASE_URL}api/aoai/`, location.origin).href,
  apiKey: 'bff-session-not-a-secret',
  dangerouslyAllowBrowser: true,
  maxRetries: 0,
  fetch: (input, init) => {
    const request = new Request(input, init)
    const headers = new Headers(request.headers)
    headers.delete('authorization')
    headers.delete('api-key')
    return globalThis.fetch(new Request(request, {
      headers,
      credentials: 'same-origin',
    }))
  },
})

const controller = new AbortController()
const stream = await client.responses.create({
  model: '<azure-deployment-name>',
  input: '안녕하세요',
  stream: true,
  store: false,
}, { signal: controller.signal })

let terminal
for await (const event of stream) {
  if (event.type === 'response.output_text.delta') console.log(event.delta)
  if (['response.completed', 'response.failed', 'response.incomplete'].includes(event.type)) {
    terminal = event.type
  }
}
if (terminal !== 'response.completed') {
  throw new Error(`Response did not complete: ${terminal ?? 'stream ended'}`)
}
```

스타터는 `app.config.json`을 읽어 Vite `BASE_URL`을 `/app/<app>/`로 설정하며, 로컬·운영에서 같은 경로를 쓴다. 실제 UI는 delta를 누적하고, 취소 버튼에서 `controller.abort()`를 호출하며, `try/catch`로 SDK 오류·중단·불완전 응답을 구분한다. 예제의 `store: false`는 저장을 쓰지 않는 초기 검증 선택이며 모든 보존 정책을 끄는 옵션은 아니다. [R10][S1][S6]

요구되는 계약은 다음과 같다.

- OpenAI generic client의 base URL을 `/app/<app>/api/aoai/`로 설정한다.
- 진짜 Azure key나 access token을 브라우저에 넣지 않는다. SDK 설정상 key가 필요한 경우 비밀이 아닌 placeholder만 사용하고, custom fetch 및 Gateway에서 공급자 자격증명 헤더를 제거한다.
- custom fetch는 같은 출처 쿠키를 사용하고 성공한 SSE 응답을 그대로 반환한다. 성공 응답에 `response.json()`을 호출하면 스트리밍이 깨진다.
- 401 Gateway 오류의 `loginUrl`은 기존 앱처럼 검증한 다음 로그인·재페어링으로 연결한다. 모델 호출 POST를 로그인 후 묵시적으로 재전송하지 않는다.
- Gateway 고유 오류 `{ "code": "..." }`와 Azure/OpenAI 오류 `{ "error": { ... } }`를 구분한다. SDK의 예외 형식에 맞추려면 클라이언트 adapter에서 변환할 수 있으나 기존 앱의 오류 계약을 전역 변경하지 않는다.
- SDK 자동 retry는 중복 생성·비용과 연결될 수 있다. 초기에 `maxRetries: 0`으로 명확히 시작하고 429·서버 오류의 재시도 정책을 별도로 검증한다.

### 4.3 Python SDK도 HTTP 계약은 같지만 인증 수단이 필요하다

다음은 **정상적인 페어링 흐름으로 별도 발급받은 해당 앱용 개발 세션**을 이미 가진 경우의 개발 자동화 예시다. 이 개발 자격증명을 브라우저에 노출하거나 운영용 장기 서비스 key처럼 사용하지 않는다. 현재 저장소에 Python용 페어링 CLI가 있다는 뜻도 아니다.

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url="https://<gateway>/app/chat/api/aoai/",
    api_key="bff-session-not-a-secret",
    default_headers={
        "X-Gateway-Dev-Session": os.environ["GATEWAY_DEV_SESSION"],
    },
    max_retries=0,
)

with client.responses.create(
    model="<azure-deployment-name>",
    input="hello",
    stream=True,
    store=False,
) as stream:
    terminal = None
    for event in stream:
        if event.type == "response.output_text.delta":
            print(event.delta, end="", flush=True)
        if event.type in ("response.completed", "response.failed", "response.incomplete"):
            terminal = event.type
    if terminal != "response.completed":
        raise RuntimeError(f"Response did not complete: {terminal or 'stream ended'}")
```

Gateway는 개발 세션을 검증하고 Bearer placeholder를 서버 토큰으로 바꾸며, 해당 세션의 앱 경로만 허용한다. 세션 만료·멤버 제거·재시작 시 다시 발급해야 한다. 장기 운영용 M2M 호출이 요구되면 Gateway의 별도 Entra access token 검증·app role·API별 인가를 설계해야 한다. 외부 서비스에 개발 자격증명을 배포하는 것으로 대체하지 않는다. [R2][R10][S7]

Azure를 **직접** 호출할 때는 두 SDK 모두 base URL을 `https://<resource>.openai.azure.com/openai/v1/`로 두고 서버에서 Azure key 또는 Entra token provider를 구성한다. 이는 Microsoft가 문서화한 사용법이지만 Gateway 카탈로그·앱 인가를 우회하는 별개 경로다. [S1][S2]

### 4.4 “완전한 OpenAI 대체 endpoint”까지는 별도 범위다

이 분석의 목표는 Azure가 지원하는 **Responses HTTP API와 스트리밍을 해당 앱에서 쓰는 것**이다. OpenAI의 모든 API, 모든 모델·tool, 임의 SDK 확장, WebSocket Realtime API까지 그대로 지원한다는 뜻은 아니다.

현재 프록시는 등록된 upstream 아래의 임의 suffix·HTTP 메서드를 전달한다. `/openai/v1`을 등록하면 이름이 `aoai`인 카탈로그가 자동으로 `/responses`만 허용하지는 않는다. Responses 전용 서비스로 공개하려면 허용 경로·메서드를 서버에서 제한해야 한다. [R1][R2]

| Responses 작업 | 상대 경로 | 공개할 때 고려할 점 |
|---|---|---|
| 생성 | `POST /responses` | 기본 JSON·SSE 검증 범위 |
| 조회 | `GET /responses/{id}` | 저장·소유권, 지원 시 `stream`·`starting_after` 재개 |
| 삭제 | `DELETE /responses/{id}` | response ID 소유권·삭제 정책 |
| 취소 | `POST /responses/{id}/cancel` | background로 만든 응답에만 적용 |
| 입력 항목 조회 | `GET /responses/{id}/input_items` | 입력 데이터 접근 권한·pagination |

위 경로는 공식 REST/SDK 계약이다. 기능별 Azure 지원·API 버전·보존 조건과 모델·리전 지원을 사용 시점에 확인한다. 처음에는 저장·background 없이 생성만 허용하고 필요한 수명주기 API를 추가하는 편이 범위가 명확하다. [S1][S3][S6][S7][S11]

## 5. SSE 지원과 필요한 보강

### 5.1 유지해야 하는 구현

Azure REST 레퍼런스는 성공 응답으로 JSON과 `text/event-stream`을 모두 명시한다. `stream: true`가 스트리밍 동작을 결정하며 `Accept` 헤더만 바꾸는 기능이 아니다. Responses는 Chat Completions의 `choices[].delta`가 아니라 `type`별 의미 이벤트를 사용한다. [S1][S3][S8]

다음은 SSE 프레이밍을 설명하는 **축약 예시**이지 실제 Azure 패킷 캡처가 아니다.

```text
event: response.output_text.delta
data: {"type":"response.output_text.delta","delta":"안녕하세요","sequence_number":2}

event: response.completed
data: {"type":"response.completed","response":{"status":"completed"},"sequence_number":3}

```

이벤트의 JSON `type`과 SDK가 제공하는 typed event를 기준으로 처리하고 알 수 없는 새 이벤트는 통과·무시할 수 있게 한다. 정상 완료는 `response.completed`, 실패·불완전은 `response.failed`·`response.incomplete`로 구분한다. **`data: [DONE]`만 기다리는 Chat Completions 전용 소비자를 재사용해서는 안 된다.** [S6][S7][S8]

- 브라우저 기본 `EventSource`는 GET 방식이고 JSON POST 본문·임의 인증 헤더를 설정하지 못한다. `POST /responses`에는 fetch 기반 OpenAI SDK 또는 fetch와 SSE parser를 사용한다. [S9]
- 요청의 `stream: true`, 공급자의 `text/event-stream` 응답, `event:`/`data:` 및 빈 줄 경계를 변경하지 않는다.
- HTTP chunk와 SSE 이벤트는 1:1이 아니다. Gateway는 UTF-8을 디코딩하지 않고 바이트로 전달하고, 클라이언트는 SDK의 streaming parser를 사용한다.
- hop-by-hop 헤더는 현재처럼 제거한다. `Transfer-Encoding: chunked`나 `Connection: keep-alive`를 직접 강제하지 않는다.
- `pipeline()`의 backpressure와 클라이언트 연결 종료 시 upstream `destroy()`를 유지한다. UTF-8·줄 분할·여러 `data:` 줄 처리 등은 SDK parser에 맡긴다. [S9]
- 스트림을 그대로 전달한다면 `Content-Encoding`·`Content-Length`를 임의로 지우거나 본문만 재가공하지 않는다. 본문을 실제로 변환하면 헤더도 함께 재검토해야 한다. [R1][R7]

### 5.2 우선 수정할 부분

| 우선순위 | 수정 | 이유 |
|---|---|---|
| P0 | 양쪽 프록시의 최초 헤더 대기 timeout을 API별 또는 개발 plugin 옵션으로 조정 | 모델·인증 지연으로 인한 30초 502 방지. 일반 API 기본값은 유지 |
| P0 | SSE 응답의 `writeHead()` 직후 양쪽에서 `flushHeaders()` | 헤더만 먼저 온 경우 다음 홉이 첫 본문까지 기다리지 않게 함 |
| P0 | Gateway와 개발 프록시에서 외부 `api-key`도 제거하고 서버가 정한 인증만 주입 | AzureOpenAI client와 Bearer 주입의 충돌 방지 |
| P1 | 스트리밍용 캐시 정책을 명시하고 중간 프록시의 buffering·compression 동작 점검 | 현재 `cache-control`은 없을 때만 기본값을 넣으므로 upstream 정책까지 점검 |
| P1 | 헤더 대기와 스트림 idle·최대 지속시간 정책을 구분 | 스트림 도중 30초 전체 제한을 새로 넣는 회귀 방지 |
| P1 | 최초 응답 지연·전체 지속시간·중단 원인·429·완료 상태 계측 | 단순 HTTP 200만으로 생성 성공을 판단하지 않음 |

idle 제한을 추가할 경우 이벤트가 아니라 실제 수신 바이트 기준으로 초기화하는 편이 투명 프록시 구조와 맞는다. 너무 짧게 두면 정상적인 reasoning/tool 대기를 끊을 수 있다. Gateway가 임의로 모델 완료 이벤트를 만들거나 본문 중간에 JSON 오류를 덧붙여서는 안 된다.

### 5.3 오류·완료·취소 처리

응답 헤더 전의 인증 실패·429·upstream 연결 실패는 일반 HTTP 오류로 다룬다. SSE가 시작된 뒤에는 HTTP 상태를 4xx/5xx로 바꿀 수 없으므로 공급자의 오류·실패 이벤트를 보존하거나 연결을 종료하고 클라이언트가 미완료로 판단하게 한다. 현재 `errorResponse()`도 헤더 전송 뒤에는 JSON 대신 연결을 종료한다. [R1]

브라우저의 중지 버튼은 `AbortController` 또는 SDK가 제공하는 스트림 중단 수단을 사용한다. 현재 코드는 연결 종료를 upstream으로 전파한다. 다만 **HTTP 연결 종료가 공급자의 background 작업 취소·과금 중단까지 보장한다는 뜻은 아니다.** 명시적 cancel endpoint는 background로 생성한 응답에만 적용되므로 해당 작업은 별도로 처리한다. [S1][S6][S7][S11]

Microsoft how-to는 스트림 도중 HTTP 200 상태에서 `error` 이벤트가 올 수 있음을 설명한다. 확인한 SDK parser는 스트림 오류를 예외로 올릴 수 있으므로 이벤트 분기뿐 아니라 반복문 전체의 오류 처리도 필요하다. 네트워크 EOF만 도착하고 정상 terminal event가 없으면 성공으로 표시하지 않는다. [S1][S6][S7]

### 5.4 ACA ingress: 로컬 가능과 운영상 무제한은 다르다

공식 ACA ingress 문서는 HTTP request timeout을 **240초**로 명시한다. 별도 환경 설정 문서는 premium ingress의 **idle request timeout**을 기본 4분, 최소 4분, 최대 30분으로 설명한다. 이 둘을 “SSE는 반드시 240초에 끊긴다” 또는 “heartbeat만 있으면 무제한이다”로 단순화할 수 없다. **활성 SSE의 장시간 지속 동작, 사용 환경의 ingress mode, idle·request timeout의 적용 관계는 실제 ACA를 통과해 확인해야 한다.** [S10]

현재 `infra/gateway.bicep`은 `transport: auto`인 HTTP ingress를 쓰고 환경은 기존 리소스로 참조한다. 이 파일만으로 실제 환경이 default/premium인지 알 수 없고 premium timeout 설정도 관리하지 않는다. 변경이 필요하면 앱 Bicep의 임의 속성을 추가하는 대신 환경 수준 ingress 구성을 검토해야 한다. [R12][S10]

장시간 생성에는 Azure 지원 범위 내에서 `background` 생성 후 조회·polling/재개를 검토할 수 있다. 단, background의 일시 저장·응답 ID 인가·서비스 제한을 별도로 다뤄야 하며, OpenAI의 기능·보존 설명을 Azure에 자동으로 동일 적용하지 않는다. 단순 SSE 지원만을 위해 WebSocket으로 전환할 필요는 없다. [S1][S11]

## 6. 변경 파일과 영향 범위

| 파일·영역 | 최소 사용자 위임 검증 | 운영 보강·선택 기능 |
|---|---|---|
| API 카탈로그·앱 `apis` | `aoai` 등록과 연결 | 별도 배포 없이 레코드 변경 가능 |
| `gateway/src/registry/validate.mjs` | 기존 필드로 가능 | auth·timeout·요청 크기·operation 정책을 추가하면 명시적으로 검증·반환 |
| `gateway/src/registry/registry.mjs` | 현행 URL 직렬화 재사용 | 새 필드의 저장·로드 round trip 보존 확인 |
| `gateway/src/registry/table-store.mjs` | 변경 불필요 | JSON `data` 저장이므로 이 기능만으로 새 Table/컬럼은 불필요 |
| `gateway/src/server.mjs` | 사용자 토큰 경로 재사용 | 인증 전략 분기와 API별 transport 정책 전달. 기존 접근 검사는 유지 |
| `gateway/src/auth.mjs`, `gateway/index.mjs` | delegated MSAL 재사용 | 관리 ID·key credential provider 선택 시 추가 연결 |
| `gateway/src/proxy.mjs` | raw streaming 재사용 | `api-key` 제거, SSE flush, timeout 선택·계측 |
| `apps/starter-template/packages/gateway-dev/`의 `src/proxy.mjs`, `index.mjs` | 개발 페어링 재사용 | 공급자 key 제거, SSE flush, cloud와 맞는 timeout 옵션 |
| `gateway/src/admin-page.mjs`, `gateway/public/admin.js` | 기존 폼으로 등록 | 새 필드의 편집·표시·PUT 본문 보존. 폼이 필드를 누락해 지우지 않게 함 |
| 호출 앱의 API client·`package.json` | fetch 사용이면 SDK 불필요 | SDK를 쓸 앱에만 `openai` 추가하고 lockfile 갱신. SSE UI·중지·오류 처리 |
| `infra/gateway*.bicep`, 환경 배포 구성 등 | delegated라면 AOAI용 MI 역할 불필요 | MI RBAC 또는 Key Vault secret 연결, 네트워크·환경 수준 ingress 정책 검토 |
| 관련 테스트·매뉴얼 | 기존 계약 유지 | 아래 수용 기준 추가, 등록·권한·SDK·streaming 운영 안내 |

Table store가 JSON을 보존한다는 사실만으로 스키마 확장이 끝나는 것은 아니다. 실제로 새 필드를 보존할 책임은 validator·serializer·관리 화면의 전체 레코드 PUT에도 있다. [R3][R4][R9][R11]

## 7. 운영 전에 결정해야 할 정책

1. **사용자 위임 또는 공유 관리 ID:** 모든 사용자의 Azure OpenAI RBAC를 운영할지, 앱 권한은 Gateway에서만 관리할지 결정한다.
2. **요청 크기:** 현재 Gateway API 본문 상한은 1 MiB다. 긴 대화·이미지 base64는 이 한도를 넘을 수 있다. 무제한으로 바꾸지 말고 파일 업로드 전략과 API별 상한을 정한다. [R2]
3. **비용·동시성:** 사용자·앱별 요청량, 허용 deployment, 최대 출력량을 서버에서 통제할 필요가 있는지 결정한다. 프런트의 제한만으로는 강제되지 않는다.
4. **저장·소유권:** 응답 저장과 `previous_response_id`, retrieve/delete/cancel을 제공한다면 `(app, 사용자 oid, response_id)` 소유권을 Gateway/전용 backend에서 관리하는 방안을 검토한다. 특히 공유 관리 ID에서는 Azure 인증을 통과했다는 사실을 앱별 데이터 접근 권한으로 대신하지 않는다.
5. **정보 보호:** prompt·응답·도구 입력·API key·토큰·쿠키를 일반 access log에 남기지 않는다. 상태, API 이름, deployment, 요청 ID, 지연, 사용량처럼 허용한 metadata 중심으로 기록한다.
6. **확장과 재배포:** 현재 Gateway는 메모리 세션 때문에 `minReplicas = maxReplicas = 1`이다. SSE 동시 연결 증가에 맞춰 replica만 늘리면 기존 로그인·페어링이 깨질 수 있다. 공유 세션·MSAL cache 또는 기존 단일 replica 제약을 함께 고려한다. 재배포 시 진행 중 스트림의 종료·사용자 복구 UX도 필요하다. [R6][R12]

Azure how-to는 기본 응답 보존 기간을 30일로 설명한다. `store: false`나 background 사용 여부는 Azure의 실제 지원과 저장 정책을 확인한 다음 서비스 기본값으로 정한다. 이를 설정했다고 조직의 모든 보존·감사 요구나 zero data retention이 자동으로 충족되지는 않는다. [S1][S11]

도입 순서는 **① 인증 방식과 허용 deployment 확정 → ② 카탈로그·앱 연결 → ③ 양쪽 프록시의 헤더 정리·flush·대기 정책 보강 → ④ 앱 SDK·UI 연동 → ⑤ 실제 Azure/ACA 수용 기준 확인**을 권장한다. 관리 ID를 선택하면 ② 이전에 validator·인증 전략·RBAC부터 구현해야 한다.

## 8. 검증 결과와 구현 시 수용 기준

### 8.1 이번 분석에서 직접 확인한 범위

별도 테스트 파일이나 애플리케이션 수정 없이, Node inline 실험에서 실제 Gateway와 개발 프록시 모듈을 loopback 모의 공급자에 연결했다. 로그인·토큰은 mock이며 Azure endpoint, 실제 SDK package, ACA ingress 검증을 대신하지 않는다.

| 실험 | 결과 |
|---|---|
| 기존 스키마에 `/openai/v1` upstream 등록 | 허용. `/app/chat/api/aoai/responses`가 `/openai/v1/responses`로 전달 |
| 비스트리밍 Responses 형태 JSON | 정상 전달 |
| 실제 Gateway 경유 SSE | 응답 종료 전 첫 바이트 수신, 이벤트 본문 유지 |
| 개발 프록시 + Gateway 경유 SSE | 동일. 개발 헤더 대기 500ms 설정에서도 총 750ms 이상 스트림 성공 |
| 한글 UTF-8 바이트와 이벤트를 여러 chunk로 분할 | 최종 바이트·텍스트·terminal event 보존 |
| upstream이 헤더만 flush하고 첫 본문은 900ms 뒤 전송 | 개발 대기 500ms에서 502. 중간 Gateway의 헤더 미flush 영향 재현 |
| 두 프록시 경유 `AbortController` 중단 | 모의 공급자 HTTP 연결 종료 확인. Azure job cancel 검증은 아님 |
| SDK 유사 POST에 유효 쿠키만 전송 | 403 `ORIGIN_NOT_ALLOWED` 확인 |
| 클라이언트 Bearer와 `api-key`를 함께 전송 | Bearer는 서버 토큰으로 교체되지만 `api-key`는 유지되는 현행 동작 확인 |
| upstream에 `?api-version=...` 직접 등록 | `INVALID_API`로 거부 |
| 현행 레코드에 제안 `auth`, timeout 필드 추가 | 검증 결과에서 제거됨 |

### 8.2 구현 후 필요한 수용 기준

- 기존 pgapi·Todo 호출, 로그인·동의·멤버 권한·개발 페어링 동작을 유지한다.
- 선택한 실제 Azure deployment에서 JSON과 SSE를 모두 호출한다. 브라우저 `OpenAI` SDK를 운영·로컬 페어링 양쪽에서 확인한다.
- Node/Python을 Gateway client로 지원한다면 공식 인증 계약을 먼저 정한 뒤 두 SDK도 별도로 검증한다. 브라우저 테스트로 대체하지 않는다.
- 최초 헤더가 30초 이상 늦는 경우와, 헤더는 빠르지만 첫 이벤트가 늦는 경우를 각각 확인한다.
- 스트림 총 지속시간이 30초를 넘는 정상 경우, UTF-8/CRLF/이벤트 분할·병합, 느린 소비자의 backpressure를 확인한다.
- upstream의 HTTP 400/401/403/429/5xx와 요청 ID·`Retry-After` 보존, 스트림 시작 뒤 failed/error/끊김을 확인한다.
- UI 중단이 upstream 연결을 정리하고, background cancel은 별도 작업 취소 정책대로 동작하는지 확인한다.
- 1 MiB 경계·이미지 입력, 비활성 앱·허용하지 않은 API·세션 만료·권한 없는 response ID 접근을 확인한다.
- 실제 ACA를 통과하는 장시간 연결을 측정하고 HTTP 200 이후의 실패도 관측할 수 있게 한다.

## 9. 저장소 근거

- [R1] [`gateway/src/proxy.mjs:15-139`](../../gateway/src/proxy.mjs#L15-L139): 경로 분리, 인증·응답 헤더 처리, URL 결합, 헤더 대기 timer, `pipeline`, 연결 종료 처리.
- [R2] [`gateway/src/server.mjs:40-156`](../../gateway/src/server.mjs#L40-L156): same-origin·세션·앱/API 접근 제어, 사용자 토큰 취득, API body 1 MiB, upstream 선택.
- [R3] [`gateway/src/registry/validate.mjs:9-19,71-90`](../../gateway/src/registry/validate.mjs#L71-L90): upstream URL 제한, 필수 scope, 허용 필드 반환.
- [R4] [`gateway/src/registry/registry.mjs:35-76,146-159`](../../gateway/src/registry/registry.mjs#L35-L76): 직렬화, 재로드 시 검증, API 레코드 생성·수정.
- [R5] [`gateway/src/auth.mjs:41-108`](../../gateway/src/auth.mjs#L41-L108), [`config.mjs:84-107`](../../gateway/src/config.mjs#L84-L107): Auth Code + PKCE, 기본 로그인 scope, 세션 계정의 silent token 취득.
- [R6] [`gateway/index.mjs:1-60`](../../gateway/index.mjs#L1-L60): 현재 Azure credential 사용과 프로세스 메모리 세션·cache 구성.
- [R7] [`apps/starter-template/packages/gateway-dev/src/proxy.mjs`](../../apps/starter-template/packages/gateway-dev/src/proxy.mjs): 개발 자격증명 주입, 401 처리, 응답 streaming, timeout과 중단 전파.
- [R8] [`apps/starter-template/nginx.conf.template`](../../apps/starter-template/nginx.conf.template): 앱 nginx는 정적 파일 제공 역할.
- [R9] [`gateway/src/admin.mjs:77-110`](../../gateway/src/admin.mjs#L77-L110), [`gateway/public/admin.js:243-250`](../../gateway/public/admin.js#L243-L250): ETag 기반 전체 PUT, 현재 API 폼이 보내는 필드.
- [R10] [`apps/starter-template/packages/gateway-dev/index.mjs`](../../apps/starter-template/packages/gateway-dev/index.mjs), [`vite.config.ts`](../../apps/starter-template/vite.config.ts): 로컬 same-origin, 페어링 credential, 앱 base 설정.
- [R11] [`gateway/src/registry/table-store.mjs:8-51`](../../gateway/src/registry/table-store.mjs#L8-L51): `data: JSON.stringify(...)` 방식 저장.
- [R12] [`infra/gateway.bicep:50-123`](../../infra/gateway.bicep#L50-L123): 현재 HTTP ingress, 선택된 관리 ID, 단일 replica 제한.

## 10. 외부 1차 자료와 확인 한계

- [S1] [Microsoft: Azure OpenAI Responses how-to](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/responses): deployment 기반 호출, Python/JS 스트리밍, 오류 이벤트, 저장·background·모델/리전 관련 안내.
- [S2] [Microsoft: API version lifecycle](https://learn.microsoft.com/en-us/azure/foundry/openai/api-version-lifecycle): 일반 `OpenAI` client, `/openai/v1/`, `api-version` 없는 v1, 기능별 preview opt-in.
- [S3] [Microsoft: Responses REST reference](https://learn.microsoft.com/en-us/rest/api/microsoft-foundry/azureopenai/responses?view=rest-microsoft-foundry-v1-preview): JSON/SSE 응답 media type, 인증 헤더, OAuth scope, Responses 작업. URL의 reference view 이름만으로 사용하는 모든 기능이 GA라고 판단하지 않는다.
- [S4] [Microsoft: Microsoft Entra authentication](https://learn.microsoft.com/en-us/azure/foundry-classic/openai/how-to/managed-identity), [Azure OpenAI RBAC](https://learn.microsoft.com/en-us/azure/foundry-classic/openai/how-to/role-based-access-control): custom subdomain, 사용자·관리 ID의 추론 역할, keyless 인증.
- [S5] [Microsoft Entra: scopes, permissions and `.default`](https://learn.microsoft.com/en-us/entra/identity-platform/scopes-oidc): 위임/앱 권한과 정적 동의, 리소스별 scope 의미. 이 문서 자체가 Azure OpenAI 커스텀 위임 앱의 구성 성공을 입증하지는 않는다.
- [S6] [openai-node client](https://github.com/openai/openai-node/blob/v7.71.0/src/client.ts), [Azure client](https://github.com/openai/openai-node/blob/v7.71.0/src/azure.ts), [streaming parser](https://github.com/openai/openai-node/blob/v7.71.0/src/core/streaming.ts), [Responses resource](https://github.com/openai/openai-node/blob/v7.71.0/src/resources/responses/responses.ts): `baseURL`, custom fetch, 브라우저 opt-in, 인증·retry 옵션, Azure 경로, 이벤트 타입·리소스 메서드.
- [S7] [openai-python README](https://github.com/openai/openai-python/tree/v3.66.0), [Azure client](https://github.com/openai/openai-python/blob/v3.66.0/src/openai/lib/azure.py), [streaming parser](https://github.com/openai/openai-python/blob/v3.66.0/src/openai/_streaming.py): Python client 설정·Azure 특성·streaming·close 동작.
- [S8] [OpenAI: streaming Responses](https://developers.openai.com/api/docs/guides/streaming-responses), [Responses create reference](https://developers.openai.com/api/reference/resources/responses/methods/create.md), [Chat Completions reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create.md): typed event와 Chat Completions의 `[DONE]` 관례 차이.
- [S9] [WHATWG HTML: Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html): UTF-8, 빈 줄 프레이밍, 복수 `data:` 줄, 주석, buffering 주의, EventSource 인터페이스.
- [S10] [Microsoft: ACA ingress](https://learn.microsoft.com/en-us/azure/container-apps/ingress-overview), [environment ingress configuration](https://learn.microsoft.com/en-us/azure/container-apps/ingress-environment-configuration), [premium ingress](https://learn.microsoft.com/en-us/azure/container-apps/premium-ingress): HTTP 240초 표기, premium idle timeout과 환경 수준 설정. 활성 SSE 최대 지속시간과 동일하다고 확정하지 않는다.
- [S11] [OpenAI: background mode](https://developers.openai.com/api/docs/guides/background.md), [Microsoft Responses how-to](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/responses): background·일시 저장·조회·재개·취소 논의. Azure는 Azure 문서의 실제 지원 범위를 우선한다.

SDK 소스 인용은 조사에 사용한 `openai-node v7.71.0`, `openai-python v3.66.0` 기준이며, 현재 저장소에 해당 SDK를 설치하거나 두 SDK 예제를 실행한 것은 아니다. 도입 시 사용할 버전을 lockfile로 고정하고 실제 조합을 검증한다.

확정하지 않은 항목은 **① 커스텀 앱 사용자 위임 권한의 테넌트별 제공·동의 절차, ② 선택 endpoint의 실제 token audience, ③ 실제 Azure SSE의 raw `event:`/`[DONE]` 표기, ④ 실제 ACA ingress의 장시간 활성 스트림 처리, ⑤ 선택 모델·tool·preview 기능의 조합**이다. 이 불확실성은 코드에서 확인한 “카탈로그 라우팅과 raw SSE 전달 자체는 가능하다”는 결론과 구분한다.
