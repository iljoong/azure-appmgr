# BFF 확장 구조를 위한 인증 방식 전략

## 1. 목적

이 문서는 Dashboard와 Todos가 공유하는 Microsoft Entra 인증 구조를 설명하고,
앱과 API를 추가하거나 서비스 간 호출이 필요할 때 선택할 인증 전략을 구분한다.
앱 연결과 동의 설정은 [클라이언트 앱 개발 가이드](client-app-gateway-token-guide.md)를 참고한다.

## 2. 현재 인증 방식

Gateway는 `ENTRA_CLIENT_ID`의 앱 등록을 confidential client로 사용한다. 앱마다 해당
API의 audience와 위임 scope가 다르며, 브라우저 UI에는 별도 앱 등록이 필요하지 않다.

| 앱 | 공개 경로 예시 | 대상 API | 명시적 위임 scope 예시 |
|---|---|---|---|
| Dashboard | `/app/dashboard1/` | PgApi | `api://<pgapi-app-id>/PG.ReadWrite` |
| Todos | `/app/todos/` | Todo API | `api://<todo-api-app-id>/Todos.ReadWrite` |

앱과 API는 게이트웨이 레지스트리(Table Storage)에 등록하며 [배포 가이드](../infra/README.md)의 절차를 따른다.
Todos 연결에는 별도의 앱 배포·레지스트리 등록과 Todo API 위임 동의가 필요하다.

현재 흐름은 다음과 같다.

```text
사용자 브라우저
  └─ 로그인 및 BFF 세션 쿠키
       ↓
Gateway
  ├─ Authorization Code + PKCE로 사용자 로그인
  ├─ acquireTokenSilent()로 요청 라우트의 API delegated token 획득
  └─ Authorization: Bearer <route API token>
       ↓
Dashboard 또는 Todos 서버
  └─ 동일한 Authorization 헤더 전달
       ↓
대상 API(PgApi 또는 Todo API)
  └─ token 서명, audience, 만료, scope/권한 검증
```

### 구현 근거

- `gateway/src/config.mjs`는 라우트별 scope와 기본 로그인 scope(`openid`, `profile`,
  `offline_access`)를 정의한다. `gateway/src/server.mjs`는 검증한 `returnTo`에 해당하는
  등록 라우트를 선택한다. 앱을 지정하지 않으면 기본 scope만 요청한다.
- `gateway/src/auth.mjs`는 선택한 scope를 인가 요청과 `acquireTokenByCode()`에서
  동일하게 사용한다. 로그인 이후에는 사용자 계정과 라우트 scope로
  `acquireTokenSilent({ account, scopes })`를 호출한다.
- `gateway/src/proxy.mjs`는 브라우저의 인증 헤더나 쿠키를 넘기지 않고 새 Bearer 헤더를
  주입한다. `apps/dashboard/server/index.mjs`와 `apps/todos/src/server.js`는 해당 헤더를
  각자의 허용된 API 경로로만 전달한다.

## 3. 현재 방식의 정확한 분류

현재 방식은 다음과 같이 분류할 수 있다.

> Delegated 사용자 인증과 token relay를 사용하는 Authorization Code + PKCE 기반
> BFF/Gateway 방식

이 방식은 **OBO가 아니며 app-only 인증도 아니다.**

### OBO가 아닌 이유

OBO(On-Behalf-Of)는 중간 API가 받은 사용자 access token을 `assertion`으로 Entra에
제출해 downstream API용 token으로 교환하는 방식이다. 일반적으로 다음과 같은 요소가
포함된다.

```text
requested_token_use=on_behalf_of
grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer
acquireTokenOnBehalfOf()
```

현재 구현에는 OBO token exchange가 없다. Gateway가 발급받은 API용 token을 앱 서버가
다른 audience의 token으로 교환하지 않고 대상 API로 전달한다.

### App-only 인증이 아닌 이유

App-only 인증은 일반적으로 `client_credentials` grant와 application permission
또는 app role을 사용하며, token에 로그인한 사용자 identity가 없다.

현재는 다음 요소를 사용한다.

- 사용자의 대화형 로그인
- 라우트별 delegated scope(예: `PG.ReadWrite`, `Todos.ReadWrite`)
- Authorization Code + PKCE
- 사용자 세션별 account와 MSAL token cache
- `acquireTokenByCode()` 및 `acquireTokenSilent()`

Gateway의 client secret은 confidential client 자신을 Entra에 인증하기 위한 수단일
뿐이다. client secret의 존재만으로 token이 app-only가 되지는 않는다.

## 4. 세 가지 인증 방식 비교

| 항목 | 현재 방식: Delegated token relay | OBO | App-only / Managed Identity |
|---|---|---|---|
| 사용자 신원 유지 | 유지 | 유지 | 유지하지 않음 |
| 주요 grant | Authorization Code | JWT bearer OBO grant | client credentials |
| 토큰 audience | 최초 요청한 downstream API | 교환 후 다음 downstream API | 호출 대상 API |
| 사용자별 권한 평가 | 가능 | 가능 | 애플리케이션 정책으로 별도 구현 필요 |
| 구현 난이도 | 낮음 | 높음 | 낮음 |
| Entra consent 설정 | Delegated permission | 중간 API와 downstream API 간 delegated permission 및 consent | Application permission 또는 app role |
| 여러 API 체인 | 직접 호출에는 API별 token 필요 | API 체인에 적합 | 사용자 맥락 없이 API 체인 호출 |
| 장점 | 단순하고 사용자 감사 추적 가능 | 사용자 신원을 유지하며 audience를 변환 가능 | 자동화에 안정적이고 상호작용이 없음 |
| 단점 | token relay 범위가 넓어질 수 있음 | 설정, caching, 재인증 처리가 복잡함 | 광범위한 애플리케이션 권한이 될 위험이 있음 |
| 적합한 사용처 | BFF가 직접 또는 신뢰된 앱 서버를 통해 대상 API를 호출 | 독립 API가 사용자를 대신해 다음 API를 호출 | batch, synchronization, cache 갱신, 이벤트 처리 |

## 5. 현재 방식의 장점과 한계

### 장점

- Authorization Code + PKCE와 Entra 표준 로그인 흐름을 사용한다.
- 브라우저에는 access token을 노출하지 않는다. Gateway가 세션별 MSAL 캐시를 보관한다.
- 사용자 identity, scope, app role, group을 downstream API의 인가에 활용할 수 있다.
- API마다 라우트와 scope를 분리하므로 앱을 추가해도 기존 앱의 로그인 scope가 바뀌지 않는다.
- `acquireTokenSilent()`를 사용하므로 세션 내 token을 재사용할 수 있다.

### 한계

현재는 Gateway가 token을 획득한 뒤 Dashboard 또는 Todos 서버에 전달한다. 각 앱
서버가 같은 token을 대상 API로 중계하므로, 서버 코드도 Bearer에 접근할 수 있다.
앱 서버를 내부 ingress에 두고 토큰 전달 대상을 고정하는 이유다.

앱 수나 개발자가 늘어나면 다음 문제가 커질 수 있다.

- token이 통과하는 신뢰 경계 증가
- 악성 또는 실수로 인한 token 유출 가능성 증가
- 신규 API별 scope, consent, audience 관리 증가
- Dashboard별 접근 권한 정책이 분산될 가능성
- token을 로그 또는 오류 정보에 남길 위험

현재 방식 자체보다 **token을 여러 애플리케이션 코드에 relay하는 것**이 확장 시 주요
한계다.

## 6. 확장 시 선택 가능한 중앙 BFF 구조

앱 서버에 Bearer를 전달하지 않는 것이 요구사항이 되면 중앙 BFF가 API를 직접
호출하도록 바꿀 수 있다. 아래는 그런 경우의 목표 구조이며 현재 구현도가 아니다.

```text
Browser
  └─ HttpOnly session cookie
       ↓
Central BFF
  ├─ Delegated token (audience=PgApi) ─────→ PgApi
  ├─ Delegated token (audience=API-A) ─────→ API-A
  ├─ Delegated token (audience=API-B) ─────→ API-B
  └─ Managed Identity token ────────────────→ 사용자 비종속 작업

API-A
  └─ OBO token exchange ────────────────────→ API-B 또는 다른 서비스
```

권장 원칙은 다음과 같다.

1. **사용자 요청의 기본은 Delegated 인증으로 유지한다.**
2. **중앙 BFF만 token을 소유한다.**
3. **Dashboard와 Todos 앱 서버는 bearer token에 접근하지 않는다.**
4. **downstream API마다 audience에 맞는 token을 획득한다.**
5. **독립 API가 다시 다른 API를 호출해야 할 때만 OBO를 사용한다.**
6. **사용자와 무관한 batch 작업에는 Managed Identity 또는 app-only를 사용한다.**

즉, OAuth 방식과 인가 경계를 역할에 따라 분리한다.

## 7. 호출 유형별 권장 인증

| 호출 유형 | 권장 방식 |
|---|---|
| Browser → 중앙 BFF | HttpOnly session cookie |
| 중앙 BFF → PgApi | 현재 사용자에 대한 delegated access token |
| 중앙 BFF → 다른 API | 해당 API audience와 scope에 대한 delegated access token |
| 독립 API A → API B | 사용자 컨텍스트를 유지해야 한다면 OBO |
| 야간 수집, 동기화, cache 갱신 | Managed Identity 또는 app-only |
| Dashboard별 사용자 인가 | BFF 또는 API의 역할, 그룹, 정책 평가 |
| 사용자별 Database 데이터 접근 | API에서 사용자 인가 후 RLS 또는 필터링 적용 |

## 8. 여러 downstream API 추가 시 설계

서로 다른 audience의 API에 같은 token을 재사용하지 않는다. 현행 Gateway에서는
이미 라우트별로 API와 scope를 선언한다. 신규 앱도 같은 방식으로 추가할 수 있다.

```json
{
  "name": "finance",
  "upstream": "https://<finance-app>.internal.<defaultDomain>",
  "scopes": ["api://<finance-api-app-id>/Finance.Read"]
}
```

```json
{
  "name": "sales",
  "upstream": "https://<sales-app>.internal.<defaultDomain>",
  "scopes": ["api://<sales-api-app-id>/Sales.Read"]
}
```

라우트 하나는 한 API 리소스의 scope로 구성한다. 세션별 MSAL 캐시에서 현재 사용자와
라우트 scope로 token을 얻고, 아직 동의되지 않아 상호작용이 필요하면 해당 라우트로
대화형 로그인을 시작한다. 이때 그 API의 scope만 추가로 요청하므로 라우트 순서에
의존하지 않는다. 그 라우트의 로그인 직후에도 상호작용이 필요하면 Gateway가
403 `ROUTE_AUTH_REQUIRED`를 반환하며, Entra의 사용자 동의 정책을 우회하지 않는다.

## 9. OBO 도입 기준

OBO는 “API가 여러 개 생겼다”는 이유만으로 도입하지 않는다. 다음 조건이 생길 때
도입한다.

```text
중앙 BFF → 독립 API A → 다른 downstream API B
```

API A가 BFF의 사용자 token을 근거로 API B를 사용자 대신 호출해야 한다면 OBO가
필요하다.

반대로 중앙 BFF가 PgApi와 API A를 각각 직접 호출한다면, BFF가 각 audience에 대한
delegated token을 직접 획득하는 방식이 더 단순하다.

OBO를 사용할 때 추가로 고려할 항목은 다음과 같다.

- API A가 OBO client로 설정되어 있는지
- API A에 downstream API의 delegated permission이 부여되어 있는지
- 필요한 관리자 또는 사용자 consent가 완료되었는지
- token exchange 실패 및 `interaction_required` 처리 경로가 있는지
- token cache와 refresh 처리 정책이 준비되어 있는지
- API A가 원본 token과 교환 token을 로깅하지 않는지

## 10. Database와 사용자별 권한

사용자마다 다른 database 또는 데이터에 접근해야 한다면 OAuth scope만으로 모든
세부 권한을 표현해서는 안 된다.

역할은 다음과 같이 나누는 것이 좋다.

- **scope:** 호출자가 어떤 API 기능을 수행할 수 있는지
- **app role 또는 group:** 사용자에게 어떤 업무 역할이 있는지
- **BFF/API 정책:** 특정 Dashboard, 사업부, 프로젝트에 접근할 수 있는지
- **Database authorization:** 실제로 어떤 schema, table, row를 볼 수 있는지
- **Managed Identity:** 애플리케이션이 Database에 연결할 때 사용하는 시스템 신원

예를 들어 Dashboard가 DB 연결 계정만으로 직접 SQL을 실행하고 사용자 identity를
전달하지 않는 구조는 피해야 한다. API가 사용자 role과 접근 정책을 확인한 뒤
필요한 필터를 적용하거나 Database Row-Level Security에 사용자 정보를 전달하는
방식이 권장된다.

Database가 직접 Entra 사용자 token을 사용하지 않는 경우에도 API는 반드시 다음을
적용해야 한다.

1. access token의 audience, issuer, 서명, 만료 확인
2. scope 또는 permission 확인
3. 사용자 또는 group별 인가 정책 확인
4. Database query에 허용 범위 반영
5. 감사 로그에 사용자와 요청 결과 기록

## 11. 운영 점검과 확장 우선순위

### 현재 환경 운영

- Authorization Code + PKCE 및 delegated token 방식 유지
- PgApi와 Todo API의 라우트 scope, 개인/조직 consent, API token validation 확인
- client secret은 Key Vault 등 비밀 저장소에서 관리
- token, cookie, secret이 로그에 기록되지 않도록 유지

### 선택: 중앙 BFF 경계 강화

- 앱 서버에 token을 전달하지 않고 BFF가 대상 API 요청을 직접 수행
- BFF가 앱별 endpoint와 요청 정책을 제공하고, 브라우저는 API 응답과 HttpOnly 세션만 사용
- upstream bearer token은 Gateway/BFF 프로세스 내부로 제한

### 신규 downstream API 등록 시

- 기존 라우트별 API audience와 scope 선언 방식 사용
- 필요한 위임 동의와 사용자 접근 정책 확인. 동의와 사용자·그룹 할당은 별개

### 선택: OBO 도입

- 독립 API가 사용자 대신 다른 API를 호출하는 서비스 체인이 생길 때 도입
- 중간 API별 OBO permission과 consent 설정
- OBO token 교환, cache, 실패 처리 테스트 추가

### 선택: App-only 작업 분리

- 사용자와 무관한 batch, scheduler, synchronization 작업만 Managed Identity 사용
- 사용자 API 경로와 app-only 작업 경로를 권한상 분리
- Managed Identity에는 필요한 최소 API permission 또는 DB permission만 부여

## 12. 최종 권장안

**사용자 요청의 기본 전략은 라우트별 Delegated 사용자 인증이다.**

- 현재 Dashboard와 Todos는 **Delegated Authorization Code + PKCE**와 내부 앱 서버의
  token relay를 사용한다.
- 앱 서버의 Bearer 접근을 없애야 할 때만 **중앙 BFF의 직접 호출**을 검토한다.
- 다른 API마다 **해당 API audience의 delegated token**을 별도로 획득한다.
- 독립 API가 다시 다른 API를 호출해야 할 때 **해당 경계에서만 OBO**를 도입한다.
- 사용자와 무관한 작업은 **Managed Identity/app-only 인증**으로 분리한다.

따라서 OBO를 전체 시스템의 기본 인증 방식으로 채택할 필요는 없다. 사용자별 권한과
감사 추적이 필요한 Dashboard에는 Delegated 인증이 기본이고, OBO는 서비스 체인에서,
app-only는 비사용자 작업에서 보완적으로 사용해야 한다.

## 13. 검토 항목

향후 실제 구축 전에 다음 사항을 확인한다.

- 신규 Dashboard는 하나의 API만 호출하는가, 여러 API를 조합하는가?
- Dashboard별 백엔드는 중앙 BFF 내부 모듈인가, 독립 서비스인가?
- 독립 API가 다른 downstream API를 호출하는 체인이 있는가?
- 사용자 권한은 scope, app role, group 중 무엇으로 모델링할 것인가?
- Database는 사용자별 Entra 토큰을 직접 받는가, API가 연결 identity를 중계하는가?
- Row-Level Security 또는 애플리케이션 수준 필터링 중 무엇을 사용할 것인가?
- 각 downstream API에 incremental consent를 적용할 수 있는가?
- 사용자별 접근 정책과 실제 데이터 접근을 감사 로그로 추적할 수 있는가?
