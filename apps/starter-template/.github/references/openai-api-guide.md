# SDK와 스트리밍: OpenAI Responses 예시

SDK가 동일 출처 `baseURL`과 사용자 지정 `fetch`를 지원하는지 먼저 확인합니다. 지원하지 않으면 직접 외부 주소를 쓰지 말고 [Gateway 요청 방식](backend-api-guide.md)을 사용합니다.

`openai` 연결과 `POST /responses`, 사용 가능한 모델 배포 이름을 확인합니다. 이 기능을 요청받은 앱에서만 `npm install openai`로 런타임 의존성을 추가합니다. `src/gateway/openai.ts` 예시:

```ts
import OpenAI from 'openai'
import { createGatewayTransport } from './client'

export function createOpenAIClient() {
  return new OpenAI({
    ...createGatewayTransport('openai'),
    apiKey: 'gateway-managed',
    dangerouslyAllowBrowser: true,
    maxRetries: 0,
  })
}
```

`gateway-managed`는 SDK용 고정 자리 값입니다. 실제 키를 넣지 않습니다. Gateway가 인증을 처리하고 브라우저가 보낸 인증 헤더는 업스트림으로 전달하지 않습니다. SDK의 기본 외부 주소를 사용하지 않습니다.

`src/chat/stream.ts` 등에서 클라이언트를 받아 사용합니다.

```ts
const stream = await client.responses.create(
  { model, input, stream: true, store: false },
  { signal },
)
let completed = false
for await (const event of stream) {
  if (event.type === 'response.output_text.delta') onDelta(event.delta)
  if (event.type === 'response.completed') completed = true
  if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') break
}
if (!completed && !signal.aborted) throw new Error('응답이 완료되지 않았습니다.')
```

`model`은 실제 배포 이름입니다. 입력·이력·출력 길이를 제한하세요. 취소와 중간 종료를 구별하고 미완료 응답을 성공 이력에 넣지 않습니다. SDK 취소 오류는 조용히 처리하고, HTTP 오류는 상태와 코드만 `ApiError`로 변환해 `describeError`를 사용합니다. 원본 오류나 대화 전문을 로그에 남기지 않습니다.

공통 전송기는 401 `AUTH_REQUIRED`만 로그인 이동으로 처리하며 SDK가 읽을 본문을 보존합니다. SDK 없는 SSE도 동일한 전송기로 응답 상태를 확인한 뒤 스트림을 읽습니다. 네트워크 청크가 이벤트 하나라는 가정은 금지합니다. 테스트에서는 STAGE의 `POST /app/<app>-stage/api/openai/responses`, 청크 분할, 취소·중간 실패와 중복 호출 방지를 확인합니다.
