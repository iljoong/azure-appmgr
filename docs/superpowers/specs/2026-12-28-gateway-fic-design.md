# Gateway 로그인: UAMI 기반 FIC 인증 설계

2026-12-28 · 저장소 구현 완료, Azure 검증 대기 · [구현 계획](../plans/2026-12-28-gateway-fic.md) · [기술 근거와 MSAL 소스](../../research/gateway-managed-identity-federation.md)

## 목표와 경계

ACA에서 Gateway Web 앱의 장기 client secret을 사용자 할당 관리 ID(UAMI)의 단기 JWT로 대체한다. 기존 앱 등록이 Federated Identity Credential(FIC)로 UAMI를 신뢰한다. **서버가 Entra 토큰 엔드포인트에서 자신을 증명하는 수단만 변경한다.** 제공된 `ACA_MSAL_Node_FIC_ClientAssertion_Guide.md`의 예제와 저장소 리서치는 설계 근거이며 실제 테넌트의 성공 증거가 아니다.

기존 Web client ID, redirect URI, state·nonce·PKCE, 로그인 scope, 사용자 동의·역할, 세션별 계정과 토큰 캐시를 유지한다. Easy Auth 도입, 앱 전용 토큰으로 사용자 대체, `gwctl` Bearer 검증, Vite 페어링 프로토콜, Worker·앱 pull ID, GitHub Actions OIDC 변경은 범위 밖이다.

## 런타임 계약

`ENTRA_TENANT_ID`와 `ENTRA_CLIENT_ID`는 두 모드 모두 기존 Web 앱 기준이다.

| `ENTRA_CLIENT_AUTH_MODE` | 추가 입력 | MSAL `auth` 자격 증명 |
| --- | --- | --- |
| 미설정 또는 `fic` | `AZURE_CLIENT_ID` = Gateway UAMI client ID(GUID). 배포 기능이 꺼져 있어도 필수 | `clientAssertion` 콜백만 사용 |
| `secret` | 비어 있지 않은 `ENTRA_CLIENT_SECRET` | `clientSecret`만 사용 |

미설정만 기본값으로 처리한다. 공백 제거 후 빈 값, 미지원 모드, 필수값 누락은 시작 오류다. `--dev`나 기존 secret의 유무로 모드를 추론하지 않는다. FIC에서는 잔존 secret을 설정 객체에 복사하지 않고, 오류 시 secret이나 개발자 계정으로 재시도하지 않는다. 배포 기능 자체의 UAMI 요구 사항은 별개로 유지한다.

로컬 Gateway는 `.env`에 `secret`을 명시한다. 운영 앱을 FIC 전용으로 만들려면 개발용 Web 앱 등록과 로컬 callback을 별도로 사용한다. ACA Gateway에 연결하는 로컬 앱에는 새 환경변수가 없다.

## 토큰 교환과 실패 처리

1. `gateway/index.mjs`는 FIC에서만 `ManagedIdentityCredential({ clientId: config.azureClientId })`을 한 번 생성한다. 기존 Table·Graph·관리 ID API용 `DefaultAzureCredential`과 분리한다.
2. `gateway/src/auth.mjs`의 `createAuth`는 로그인용과 세션별 `ConfidentialClientApplication`에 동일한 자격 증명 선택 규칙을 적용한다. CCA나 사용자 캐시를 세션 간 공유하지 않는다.
3. 콜백은 호출마다 `getToken('api://AzureADTokenExchange/.default')`의 비어 있지 않은 `token`만 반환한다. JWT 문자열을 고정하지 않고 관리 ID 토큰 캐시는 SDK에 맡긴다. 사용자 scope에 교환용 scope를 추가하지 않는다.
4. `acquireTokenByCode`와 같은 세션의 `acquireTokenSilent`를 유지한다. MSAL Node 7.2.4는 silent 캐시 조회 전에 콜백을 호출할 수 있다. 콜백 호출 횟수는 실제 갱신 횟수가 아니다.
5. assertion 취득·교환 실패는 기존 로그인 `LOGIN_FAILED`, 일반 silent 실패 `TOKEN_UNAVAILABLE`로 처리한다. 기존 동의·재로그인 분류를 보존한다. 로그는 허용된 오류 식별자와 AADSTS 번호로 제한하며 JWT·코드·secret·원본 예외 메시지를 노출하지 않는다.

## Entra 및 인프라 계약

같은 테넌트의 **Gateway 전용** UAMI인지 먼저 확인한다. 다른 워크로드와 공유되거나 확인할 수 없으면 신뢰 등록을 중단한다. `gateway-identity.bicep`의 `gatewayIdentityId`는 ACA 연결, `gatewayIdentityClientId`는 SDK 선택, `gatewayPrincipalId`는 FIC subject다. 앱 등록의 Application ID와도 구분한다.

| 기존 Web 앱 등록에 추가하는 속성 | 공용 Azure 값 |
| --- | --- |
| issuer | `https://login.microsoftonline.com/{tenantId}/v2.0` |
| subject | `gatewayPrincipalId` (UAMI Object ID) |
| audiences | `["api://AzureADTokenExchange"]` |

앱 등록 관리 권한을 가진 운영자가 실행한다. 이름과 신뢰 속성을 대소문자까지 대조하여 일치하면 변경하지 않는다. 이름 충돌, 동일 issuer·subject의 다른 등록, 권한 부족은 중단한다. FIC는 API 권한을 부여하지 않는다. `github-oidc.bicep`의 UAMI 하위 FIC와 방향이 다르다.

`gateway.bicep`은 `entraClientAuthMode`(기본 `fic`)를 명시적으로 주입한다. `clientSecretUri`는 기본 빈 문자열이다. **앱 공통 Secret 정의와 리비전별 환경변수를 독립적으로 제어**한다.

| 설치 상태 | 모드 | `clientSecretUri` | ACA `entra-client-secret` 정의 | 새 리비전 `secretRef` |
| --- | --- | --- | --- | --- |
| 신규 또는 정리 완료 | `fic` | 없음 | 없음 | 없음 |
| 기존 환경 전환 중 | `fic` | 기존 URI | 유지 | 없음 |
| 호환 배포 | `secret` | 필수 | 유지 | 사용 |

기존 리비전이 참조하는 동안 빈 URI로 재배포하지 않는다. `gateway-identity.bicep`은 `vaultName`이 있을 때만 기존 Vault와 Secrets User 역할을 구성한다. ACR pull, Table, 배포 플랫폼 권한은 유지한다. 증분 배포에서 역할 선언 생략은 기존 권한 회수를 의미하지 않는다. Vault 템플릿은 호환용으로 남긴다.

## 전환과 인수 기준

- **기존 환경:** 이미지 전용 CD를 일시 중지한다. 기존 이미지에 `secret` 모드를 먼저 명시하거나 새 이미지와 모드를 한 번의 Bicep 배포로 적용한다. 기존 설정과 고정 트래픽을 보존하고 `what-if`로 차이를 확인한다. 이미지 업데이트만으로 인증 모드를 전환하지 않는다.
- **비운영 검증:** 단일 replica, 동일 origin에서 로그인부터 callback까지 같은 리비전으로 보낸다. 0% 후보의 `/healthz`와 로그인 302만으로 합격시키지 않는다. 별도 비운영 Gateway 또는 승인된 100% 전환으로 실제 로그인, 동일 사용자·위임 scope, 캐시 적중 및 실제 refresh token 교환을 구분해 확인한다. 검증 전용 `forceRefresh: true`는 공개 엔드포인트나 상시 동작으로 남기지 않는다.
- **회귀:** Table, 관리 ID API, 활성화된 Graph·배포·관리 API, 로컬 페어링과 위임 API를 확인한다. 리비전 교체 후 재로그인·재페어링이 필요할 수 있다.
- **운영:** 별도 승인 후 기존 리비전 100% 고정 상태에서 후보를 준비한다. 트래픽 분할 없이 100% 전환 후 실제 인증을 재확인한다. 실패하면 이전 리비전으로 100% 복귀하고 로그인·위임 호출을 다시 확인한다. 다음 CD 전에 최신 템플릿의 인증 설정까지 복구 여부를 확인한다.
- **정리:** 롤백 기간 종료와 별도 승인 후에만 참조 리비전을 정리하고 ACA Secret, 해당 Entra secret, Vault secret 및 불필요한 역할을 순차적으로 회수한다. 로컬·타 서비스 의존성을 확인하며 공유 Vault 자체는 삭제하지 않는다.

환경 선택과 이력 기록은 [환경 규칙](../../../infra/environments/README.md)을 따른다. 저장소 구현 완료와 환경별 검증 완료를 구분한다.
