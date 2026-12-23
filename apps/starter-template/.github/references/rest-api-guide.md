# JSON REST

`src/api/<api>.ts`에 요청 타입과 응답 검증을 둡니다. `apiFetch<T>`의 타입 인수만으로는 실제 응답이 검증되지 않습니다. 아래는 `todo`가 `GET /api/todos`에서 `items` 배열을 반환한다는 계약의 예입니다.

```ts
import { ApiError, apiFetch } from '../gateway/client'

const TODOS = 'api/todo/api/todos'

export async function listTodos(cursor?: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ limit: '50' })
  if (cursor) query.set('cursor', cursor)
  const page = await apiFetch<unknown>(`${TODOS}?${query}`, { signal })
  if (!page || typeof page !== 'object' || !('items' in page) || !Array.isArray(page.items)) {
    throw new ApiError(502, { code: 'INVALID_RESPONSE' })
  }
  return page.items.map((item: unknown) => {
    if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string') {
      throw new ApiError(502, { code: 'INVALID_RESPONSE' })
    }
    return { id: item.id }
  })
}
```

- 기본은 GET입니다. POST·PUT·PATCH는 `body`에 객체를 전달합니다. 직접 JSON 문자열로 변환하지 않습니다. DELETE 등 204 계약은 `apiFetch<void>`로 호출합니다.
- 경로에 넣는 ID는 계약대로 검증하고 `encodeURIComponent`를 적용합니다. 페이지를 이어 읽을 때는 응답의 다음 커서도 검증해 보존합니다.
- 조건부 수정 예: `apiFetch(path, { method: 'PATCH', ifMatch: todo.etag, body: changes, signal })`. 버전은 조회한 원본 그대로 사용합니다. 헤더에만 ETag가 있으면 [원본 응답](backend-api-guide.md)을 사용해 `response.headers.get('ETag')`를 읽습니다. 412이면 재조회하고 사용자가 다시 확인하도록 합니다.
- 화면 전환 시 `AbortController`로 이전 요청을 취소합니다. 오류는 `describeError`로 표시합니다. 쓰기는 응답이 끊겨도 성공했을 수 있으므로 무조건 재시도하지 않습니다.
- 테스트: 경로·쿼리, 요청 본문과 `If-Match`, 빈 목록·204, 잘못된 응답, 401·403·412·429, 요청 취소를 확인합니다.
