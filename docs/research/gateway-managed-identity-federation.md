# Gateway 로그인에서 ACA 관리 ID를 앱 등록의 자격 증명으로 쓰기

**결론(2026-12-11):** 가능하다. Azure Container Apps(ACA)에 연결한 **사용자 할당 관리 ID(UAMI)**를 기존 Microsoft Entra 앱 등록이 신뢰하도록 하고, MSAL Node의 `ConfidentialClientApplication`(CCA)에 `clientSecret` 대신 `auth.clientAssertion` 콜백을 준다. 바뀌는 것은 **서버가 토큰 엔드포인트에서 자신을 인증하는 방법**이다. 로그인하는 사용자, 앱 등록의 client ID, redirect URI, PKCE, 사용자 동의 및 위임 권한은 그대로다. [Entra의 UAMI 신뢰 조건][fic]과 [MSAL Node 7.2.4 소스][config]에 근거하며, 운영 테넌트 설정이나 실제 토큰 교환 성공을 확인한 결과는 아니다. Azure 리소스를 조회하거나 변경하지 않았다.

## 현재 구현: 사용자는 로그인하고, Gateway는 secret으로 자신을 인증한다

1. **사용자 로그인.** 브라우저가 `/auth/login`에 접근하면 Gateway가 PKCE challenge, `state`, `nonce`를 만들어 사용자를 Entra 로그인 화면으로 보낸다. 로그인 후 브라우저는 access token이 아니라 일회용 authorization code를 `/auth/callback`에 전달한다. [로그인 코드](../../gateway/src/auth.mjs#L41-L79)
2. **Gateway의 코드 교환.** Gateway는 `acquireTokenByCode`에 code와 PKCE verifier를 넘긴다. 이때 MSAL은 `ENTRA_CLIENT_ID`와 `ENTRA_CLIENT_SECRET`으로 **Gateway 앱**을 인증한다. secret으로 사용자를 인증하거나, 사용자의 access token을 assertion으로 제출하는 OBO(On-Behalf-Of) 흐름이 아니다. 브라우저에는 세션 쿠키만 돌려주고, Gateway는 세션의 MSAL 클라이언트와 사용자 계정으로 `acquireTokenSilent`를 호출해 API에 필요한 위임 토큰을 얻는다. [코드 교환과 위임 토큰 취득](../../gateway/src/auth.mjs#L70-L104) · [세션 구조](../../gateway/README.md)
3. **현재 관리 ID의 역할.** [ACA 배포 템플릿](../../infra/gateway.bicep#L69-L97)에서 Gateway UAMI는 Key Vault의 secret을 읽는 데 쓰인다. ACA가 그 값을 `ENTRA_CLIENT_SECRET`으로 컨테이너에 주입하므로, **secret을 가져올 때는 관리 ID를 쓰지만 Entra에 제시하는 것은 여전히 secret**이다. Table Storage 접근과 `auth: managed-identity` API 호출에 쓰는 관리 ID 토큰은 이 로그인 흐름과 별개다. [자격 증명 생성](../../gateway/index.mjs#L35-L39) · [API별 토큰 선택](../../gateway/src/server.mjs#L138-L148)

## FIC를 제안하는 배경: 사용자 위임은 유지하고 secret 교체 작업은 없앤다

[현재 배포 절차](../../manual/app-deployment-guide.md#L181-L197)는 운영자가 유효기간 1년인 앱 secret을 발급해 Key Vault에 저장하고 만료일을 관리하도록 한다. Key Vault는 값을 코드 밖에 보관해 주지만, Entra의 앱 secret을 대신 갱신하지는 않는다. 제때 교체하지 못하면 로그인 화면은 열려도 Gateway가 콜백의 code를 교환하지 못한다. 기존 세션도 새 위임 토큰을 발급받아야 할 때 영향을 받는다.

**FIC(federated identity credential)**를 제안하는 이유는 ACA에 이미 연결된 UAMI로 Gateway 앱의 신원을 증명할 수 있기 때문이다. 기존 앱 등록이 이 UAMI를 신뢰하도록 구성하면 MSAL은 장기 secret 대신 UAMI의 단기 토큰을 `client_assertion`으로 제시한다. 따라서 **이 로그인용 secret**의 발급·보관·교체가 필요 없어지며, 기존 사용자 동의와 API 위임 권한은 유지된다. 반대로 UAMI를 사용할 수 있는 다른 워크로드도 같은 앱으로 인증할 수 있으므로, 전환 전에 해당 ID가 Gateway 전용인지 확인해야 한다. [Entra의 관리 ID 신뢰 모델][fic]

## 1. 무엇이 무엇을 신뢰하는가

| 구분 | 설정값과 의미 |
| --- | --- |
| 신뢰를 설정할 위치 | **Gateway의 앱 등록** → Certificates & secrets → Federated credentials → Managed Identity. UAMI에 FIC를 추가하는 역방향 구성이 아니다. 앱 자격 증명 갱신 권한이 필요하다. ACA는 시스템·사용자 할당 ID를 모두 지원하지만 **앱 자격 증명으로 쓸 수 있는 것은 UAMI뿐**이다. [Entra][fic] · [ACA][aca] |
| `issuer` / `subject` | 공용 Azure의 issuer는 `https://login.microsoftonline.com/{tenantId}/v2.0`. subject는 ACA에 할당한 **UAMI의 Object (Principal) ID**로, 토큰의 `sub`와 대소문자까지 일치해야 한다. UAMI와 앱 등록은 같은 테넌트여야 한다. 다른 테넌트의 리소스 접근은 같은 클라우드에서 다중 테넌트 앱을 대상 테넌트에 프로비전한 경우 가능하다. 클라우드 간 교환은 지원하지 않는다. [Entra][fic] |
| `audiences` / SDK scope | 공용 Azure의 FIC에는 **`api://AzureADTokenExchange`** 하나를 등록하고, Azure Identity의 `getToken`에는 **`api://AzureADTokenExchange/.default`**를 전달한다. 미국 정부·중국 클라우드는 각각 `api://AzureADTokenExchangeUSGov`, `api://AzureADTokenExchangeChina`를 쓴다. 여기에 Graph·업무 API scope나 로그인 token endpoint를 넣지 않는다. [Entra 설정과 Node.js 예제][fic] |
| 두 client ID | `ManagedIdentityCredential({ clientId: … })`는 **UAMI client ID**로 ACA에서 ID를 선택한다. CCA의 `auth.clientId`는 **Gateway 앱 등록의 Application (client) ID**다. 둘 다 FIC `subject`의 principal ID와 용도가 다르다. ACA는 여러 UAMI를 가질 수 있으므로 암묵적인 기본 ID 선택에 의존하지 않는다. [ACA][aca] · [Entra][fic] |
| 권한과 변경 전파 | FIC는 UAMI가 앱의 자격 증명 역할을 하도록 허용할 뿐 사용자 위임 권한이나 API 동의를 부여하지 않는다. 같은 UAMI를 다른 워크로드에 연결하면 그 워크로드도 앱 자격 증명을 얻을 수 있어 할당 범위를 제한해야 한다. 앱당 FIC는 최대 20개이며 `issuer` + `subject` 조합은 고유해야 한다. 잘못된 값도 저장될 수 있고, 올바른 변경 직후에도 전파 지연으로 `AADSTS70021`이 발생할 수 있다. [Entra][fic] · [FIC 제한과 전파][limits] |

## 2. 버전별 MSAL Node 콜백 계약

로컬 lock 버전으로 전달받은 **`@azure/msal-node@7.2.4`**를 기준으로 한다. 아래는 `dev` 브랜치가 아니라 Microsoft의 **릴리스 태그**에서 확인한 비교다. [7.2.4의 패키지 의존성][pkg]은 `@azure/msal-common@16.17.0`이다.

| 확인한 Node 릴리스 | CCA의 `auth.clientAssertion` 계약 |
| --- | --- |
| [1.18.4][v1], [2.7.0][v27] | `string`만 허용한다. 시작 시 발급한 UAMI 토큰을 고정하면 만료 후에도 자동 교체되지 않는다. |
| [2.8.0 변경 이력][introduced], [2.8.0 타입][v28], [3.8.10 타입][v38] | 2.8.0에서 콜백을 추가했다. 문자열도 허용한다. 콜백은 인자 하나 `{ clientId: string, tokenEndpoint?: string }`를 받고 `Promise<string>`을 반환한다. |
| [5.6.0][v56], [6.0.0][v60], [7.2.4][type] | 콜백 인자에 선택적 `fmiPath?: string`이 있다. 반환값은 여전히 JWT **문자열**이다. [5.3.0 변경 이력][fmi]에 나오는 FMI/`user_fic` 전용 grant는 이 문서의 일반 사용자 로그인에 필요하지 않다. |

**7.2.4에 전달할 값:** CCA 설정은 [문자열 또는 비동기 콜백][config]을 받고, [일반 코드 교환·silent에 쓰이는 설정 생성부][build]는 앱 등록의 client ID와 발견한 `authority.tokenEndpoint`를 넘긴다(`fmiPath` 미지정). [호출 유틸리티][invoke]가 이를 객체 하나로 묶는다. 인자를 사용하지 않아도 되며, 반환값은 `{ token, expiresOnTimestamp }`, `{ assertion, assertionType }` 또는 `Bearer …`가 아니다. **Azure Identity가 반환한 `AccessToken`의 `.token`만** 반환한다. MSAL이 [호출자가 준 JWT를 재서명 없이 사용][jwt]하고 JWT bearer assertion type을 붙인다. 인증서나 secret과 assertion을 동시에 지정하면 [CCA 생성자가 거부][cca]한다.

```js
// 공용 Azure, 서버 측 예시. 아래 두 client ID는 서로 다른 주체다.
const mi = new ManagedIdentityCredential({ clientId: uamiClientId });
const auth = {
  authority: `https://login.microsoftonline.com/${tenantId}`,
  clientId: gatewayAppClientId,
  clientAssertion: async () => {
    const result = await mi.getToken("api://AzureADTokenExchange/.default");
    if (!result?.token) throw new Error("UAMI assertion을 받지 못했습니다.");
    return result.token;
  },
};
```

`mi` 인스턴스는 재사용하되, 발급된 문자열 자체를 프로세스 수명 동안 저장하지 않는다. FIC 모드의 실패를 secret이나 개발자 자격 증명으로 자동 우회하지 않는다. [Microsoft의 Node 예제][fic]는 `@azure/identity`의 `ClientAssertionCredential`로 Key Vault를 호출하는 **앱 전용** 예제다. 여기서 차용하는 것은 UAMI 토큰의 발급 방식뿐이며, 해당 객체를 사용자 로그인 CCA 대신 쓰지 않는다.

## 3. 사용자 로그인과 silent에 적용되는 근거

| 단계 | 7.2.4에서 실제로 일어나는 일 |
| --- | --- |
| 브라우저 로그인 | [`getAuthCodeUrl`][authorize]이 사용자 로그인 URL을 만든다. 이 단계에는 UAMI JWT를 보내지 않는다. 사용자는 기존 앱에 로그인·동의하고 등록된 redirect URI로 authorization code를 받는다. [MSAL Node 흐름 설명][flows] |
| 콜백: `acquireTokenByCode` | [Node 클라이언트][code]가 CCA의 공통 설정을 만든 뒤 `AuthorizationCodeClient`를 사용한다. [요청 본문 생성부][codebody]가 `authorization_code` 요청에 `client_assertion`과 `client_assertion_type`을 넣는다. 기존 `code`·`redirect_uri`·`code_verifier`를 대체하지 않는다. [OAuth 문서][oauth]는 인증서 예시로 이 두 필드를 설명한다. UAMI JWT 자체를 신뢰하는 근거는 별도의 [Entra FIC 문서][fic]다. |
| 사용자 토큰: `acquireTokenSilent({ account, scopes })` | [Node 실행 순서][silent]는 **공통 설정 생성 → 캐시 조회 → 갱신이 필요하면 refresh token 교환**이다. 따라서 캐시 적중으로 보통 OAuth `/token` 호출이 없어도 **assertion 콜백은 먼저 호출될 수 있다**. 이것이 매번 ACA에 네트워크 호출한다는 뜻은 아니다. [선제 갱신 경로][proactive]도 있다. silent 성공만으로 Entra가 FIC를 검증했다고 판단하면 안 된다. |
| silent 갱신 | 사용자 refresh token이 있는 경우 [RefreshTokenClient 요청 본문][rtbody]에도 같은 CCA의 assertion과 type이 포함된다. 결과는 여전히 요청한 사용자의 위임 토큰이다. refresh token이 없거나 상호작용이 필요하면 재로그인해야 하며, UAMI로 사용자를 대신 만들 수는 없다. [MSAL Node 흐름 설명][flows] |

즉, **공식 문서가 직접 보장하는 범위**(UAMI를 앱 자격 증명으로 신뢰, 각 OAuth 흐름)와 **릴리스 소스를 결합해 확인한 범위**(동일한 CCA 설정을 코드 교환·silent 갱신에도 전달)를 구분한다. 이 조합이 이 Gateway의 운영 테넌트에서 성공한다는 실증은 아직 없다.

## 4. 이 저장소에서 바꿀 경계와 검증 기준

- **현행 로그인:** [`config.mjs` 84–102행](../../gateway/src/config.mjs#L84-L102)은 `ENTRA_CLIENT_SECRET`을 필수로 받는다. [`auth.mjs` 41–101행](../../gateway/src/auth.mjs#L41-L101)의 공유 `clientOptions`에서 자격 증명 모드만 선택하도록 바꾸는 것이 적용 지점이다. PKCE/code 교환과 세션별 CCA·account를 사용한 silent는 유지한다. 제공된 앱 ID는 환경 설정값이지, 배포된 앱 등록·테넌트·동의의 확인 결과가 아니다.
- **기존 관리 ID와의 차이:** [`index.mjs` 35–39행](../../gateway/index.mjs#L35-L39)의 `DefaultAzureCredential`은 Table/API용이며 로그인 자격 증명이 아니다. [`auth.mjs` 107–119행](../../gateway/src/auth.mjs#L107-L119)과 [`server.mjs` 140–147행](../../gateway/src/server.mjs#L140-L147)의 앱 전용 API 분기도 사용자 위임 토큰 교환과 분리해 유지한다. [배포 워크플로의 GitHub OIDC](../../.github/workflows/deploy.yml#L37-L41)는 배포 주체의 인증이지 ACA 런타임 UAMI에 대한 신뢰가 아니다.
- **배포 경계:** [Gateway Bicep](../../infra/gateway.bicep#L18-L97) 18–23, 49–54, 73–78, 91–97행은 UAMI와 Key Vault/`secretRef`를 설정한다. [배포 가이드의 부트스트랩](../../manual/app-deployment-guide.md#L189-L197)과 [설정 단계](../../manual/app-deployment-guide.md#L250)도 영향을 받는다. UAMI 연결만으로 앱 등록에 FIC가 생기지는 않는다. secret을 즉시 삭제하지 말고 기존 revision으로 되돌릴 수 있게 둔다.
- **후속 운영 검증(미실행):** [Gateway의 세션 운영 제약](../../gateway/README.md)에 따라 후보 revision은 단일 replica로 검증하고 트래픽 분할을 쓰지 않는다. 로그인 시작과 등록된 callback이 같은 revision에 도달해야 state·PKCE·세션을 유지할 수 있다. secret이 없는 후보에서 새 로그인/code 교환, 같은 사용자의 위임 scope 확인, **캐시 적중과 실제 refresh token 교환**(예: 동일 account의 `forceRefresh: true`)을 분리해 확인한다. 앱 전용 API와 Table 접근도 별도 확인한 뒤 전환한다. 검증 로그에는 토큰·코드·secret 원문을 남기지 않는다.

### 제안 설정: `ENTRA_CLIENT_AUTH_MODE` (기본값 `fic`, 미구현)

| Gateway 환경 변수 | 용도 | MSAL에 전달할 자격 증명 |
| --- | --- | --- |
| 미설정 또는 `ENTRA_CLIENT_AUTH_MODE=fic` | ACA 기본값. `ENTRA_CLIENT_ID`는 Gateway 앱 등록 ID, `AZURE_CLIENT_ID`는 Gateway UAMI의 client ID다. 새 revision에 `ENTRA_CLIENT_SECRET`을 주입하지 않는다. | UAMI 토큰을 반환하는 `clientAssertion`만 전달한다. |
| `ENTRA_CLIENT_AUTH_MODE=secret` | PC에서 **Gateway 자체**를 검증할 때만 로컬 Gateway의 `.env`에서 명시적으로 선택한다. `ENTRA_CLIENT_SECRET`이 필수이며 실제 값은 Git에 포함하지 않는다. | 해당 앱 등록의 `clientSecret`만 전달한다. |

`--dev`로 실행하거나 secret 값이 존재한다는 이유로 `secret`을 선택하지 않는다. 지원하지 않는 모드나 선택한 모드의 필수 설정 누락은 시작 시 오류로 처리한다. FIC 토큰 취득·교환에 실패해도 secret으로 재시도하지 않는다. 이 설정은 Gateway 전용이며 페어링하는 Vite 앱에는 추가하지 않는다.

**앱 등록에서의 공존과 프로세스에서의 선택은 별개다.** 같은 Entra 앱 등록에 [FIC][fic]와 client secret을 함께 둘 수 있지만, [각 MSAL 클라이언트에는 하나만 지정한다][cca]. 따라서 코드 변경 외에도 앱 등록에 UAMI를 신뢰하는 FIC를 추가하고 ACA의 환경 변수와 secret 참조를 조정해야 한다. 같은 앱 등록으로 로컬 검증을 하면 그 secret으로도 운영 Gateway와 동일한 앱 신원을 인증할 수 있고, secret의 만료·교체 책임도 남는다. 운영 앱 신원을 FIC 전용으로 제한하려면 로컬 검증에는 별도 개발용 앱 등록의 secret을 사용한다.

## 5. 로컬 개발 영향: 무엇을 로컬에서 실행하는지가 기준이다

| 개발 방식 | FIC 전환 후 달라지는 점 |
| --- | --- |
| **로컬 Vite 앱 → ACA Gateway 페어링** | **로컬 앱·플러그인·`.env` 변경 없음.** 같은 Gateway URL과 앱 ID를 쓴다. MSAL과 UAMI는 ACA에서 실행되므로 개발자 PC에는 앱 secret, UAMI, `az login`이 필요 없다. 개발자는 기존처럼 브라우저에서 Entra에 로그인하고 앱의 개발 권한으로 페어링을 승인한다. |
| **Gateway 프로세스 자체를 PC에서 실행** | 일반 개발 PC에는 [ACA 관리 ID 엔드포인트][aca]가 없다. `az login`은 UAMI를 대신하지 않는다. `ENTRA_CLIENT_AUTH_MODE=secret`을 선택하고 사용할 앱 등록에 로컬 Gateway의 redirect URI(기본 `http://localhost:8080/auth/callback`)를 등록한다. 이 방식은 로그인·콜백·위임 API를 검증하는 것이지 FIC를 검증하는 것은 아니다. FIC 자체는 개발용 ACA Gateway와 UAMI로 검증한다. |

### 페어링의 두 콜백과 API 호출

1. **Entra → Gateway `/auth/callback`.** Vite가 브라우저를 `/dev/pair`로 보내면, Gateway는 로그인 세션이 없을 때만 `/auth/login`으로 보낸다. FIC가 쓰이는 곳은 이 **Gateway 서버의 Entra 코드 교환**이다. 이미 로그인한 사용자의 페어링 승인 자체에는 Entra 토큰 교환이 없다. [Gateway 페어링 처리](../../gateway/src/pairing.mjs)
2. **Gateway → Vite `localhost:<port>/__gw/callback`.** 앱 멤버 또는 관리자가 승인하면 Gateway는 Entra 코드가 아닌 **60초짜리 일회용 페어링 코드**를 발급한다. Vite 서버는 `state`를 확인하고 코드와 자체 verifier를 Gateway의 `/dev/token`에 보내 불투명한 개발 세션 자격 증명을 받는다. 이 자격 증명은 Vite 서버 메모리에만 보관한다. localhost 콜백은 Entra redirect URI가 아니므로 FIC 전환을 위해 Entra에 추가하지 않는다. [코드 발급·소비](../../gateway/src/dev-sessions.mjs) · [Vite의 코드 교환](../../apps/starter-template/packages/gateway-dev/src/pairing.mjs)
3. **Vite → Gateway → API.** [Vite 프록시](../../apps/starter-template/packages/gateway-dev/src/proxy.mjs)는 `/auth/me`와 해당 앱의 API 요청에 `X-Gateway-Dev-Session`을 붙인다. [Gateway](../../gateway/src/server.mjs#L90-L169)는 개발 세션이 가리키는 사용자 세션을 확인한다. `auth: user` API는 기존처럼 **그 사용자의 위임 토큰**을 사용하며, 실제 갱신 시 Gateway가 FIC로 자신을 인증한다. `auth: managed-identity` API는 기존처럼 **대상 API용 관리 ID 토큰**을 사용한다. 두 경우 모두 assertion이나 upstream Bearer를 로컬 앱에 전달하지 않으며 `devUpstream` 선택과 앱별 접근 제한도 그대로다.

### 구현·전환 시 확인할 항목

- **설정과 테스트:** [설정 로더](../../gateway/src/config.mjs)에서 자격 증명 모드를 명시적으로 구분한다. secret 모드는 secret을, FIC 모드는 UAMI client ID를 요구한다. [MSAL 생성부](../../gateway/src/auth.mjs#L41-L76)는 로그인용·세션용 클라이언트 모두에 선택한 자격 증명 하나만 넘긴다. [인증 테스트](../../gateway/src/auth.test.mjs)에는 두 모드와 assertion 취득 실패를 추가하고, [로컬 설정 예시](../../gateway/.env.example)·[CI smoke 설정](../../.github/workflows/ci.yml)·[레지스트리 seed](../../gateway/scripts/seed-registry.mjs)도 새 설정 규칙과 맞춘다. 페어링 엔드포인트나 스타터 플러그인 변경은 필요 없다.
- **전환 직후:** FIC 등록 자체가 개발 세션을 폐기하지는 않는다. 다만 사용자 세션·페어링 코드·개발 세션은 Gateway 프로세스 메모리에 있으므로 **새 revision으로 트래픽이 넘어가면 이전 연결을 이어 쓸 수 없다**. [Vite 플러그인](../../apps/starter-template/packages/gateway-dev/index.mjs)은 `401 DEV_SESSION_INVALID`를 받으면 보관한 자격 증명을 지우고 재페어링 URL을 돌려준다. 개발자는 로컬 앱에서 다시 연결하면 된다. 진행 중이던 일회용 코드 교환도 처음부터 다시 시작한다.
- **검증 기준(미실행):** secret 없는 개발용 ACA revision에 로컬 스타터를 연결해 새 로그인 → 페어링 승인 → 로컬 `/auth/me`에서 같은 사용자 확인 → 허용된 `auth: user` API 호출과 실제 토큰 갱신까지 확인한다. `/auth/me`만 성공하면 세션 연결을 확인한 것이지 FIC로 위임 토큰을 갱신한 것은 아니다. revision 교체 뒤에는 기존 개발 세션이 거부되고 재페어링으로 복구되는지도 확인한다. 새 로그인이나 위임 토큰 갱신이 실패하면 로컬 secret을 추가하지 말고 Gateway의 UAMI 선택과 앱 등록의 FIC를 점검한다.

[fic]: https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation-config-app-trust-managed-identity
[aca]: https://learn.microsoft.com/en-us/azure/container-apps/managed-identity
[limits]: https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation-considerations
[flows]: https://learn.microsoft.com/en-us/entra/msal/javascript/node/acquire-token-requests
[oauth]: https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow#redeem-a-code-for-an-access-token
[pkg]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-node/package.json#L83
[config]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-node/src/config/Configuration.ts#L25-L39
[v1]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v1.18.4/lib/msal-node/src/config/Configuration.ts#L37
[v27]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v2.7.0/lib/msal-node/src/config/Configuration.ts#L45
[introduced]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-node/CHANGELOG.md#L914-L922
[v28]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v2.8.0/lib/msal-common/src/account/ClientCredentials.ts#L6-L21
[v38]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v3.8.10/lib/msal-common/src/account/ClientCredentials.ts#L6-L21
[v56]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v5.6.0/lib/msal-common/src/account/ClientCredentials.ts#L6-L21
[v60]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v6.0.0/lib/msal-common/src/account/ClientCredentials.ts#L6-L21
[type]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-common/src/account/ClientCredentials.ts#L6-L21
[fmi]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-node/CHANGELOG.md#L193-L201
[invoke]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-common/src/utils/ClientAssertionUtils.ts#L11-L26
[jwt]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-node/src/client/ClientAssertion.ts#L87-L117
[cca]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-node/src/client/ConfidentialClientApplication.ts#L85-L129
[build]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-node/src/client/ClientApplication.ts#L594-L635
[authorize]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-node/src/client/ClientApplication.ts#L127-L150
[code]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-node/src/client/ClientApplication.ts#L194-L226
[codebody]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-common/src/client/AuthorizationCodeClient.ts#L402-L425
[silent]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-node/src/client/ClientApplication.ts#L340-L395
[proactive]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-node/src/client/ClientApplication.ts#L406-L441
[rtbody]: https://github.com/AzureAD/microsoft-authentication-library-for-js/blob/msal-node-v7.2.4/lib/msal-common/src/client/RefreshTokenClient.ts#L486-L509
