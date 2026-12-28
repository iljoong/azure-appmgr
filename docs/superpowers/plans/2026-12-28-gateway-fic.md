# Gateway FIC 전환 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** ACA Gateway에서 로그인용 client secret 없이 사용자 로그인과 위임 토큰 갱신을 지원한다.

**Architecture:** Web 앱 등록이 기존 Gateway 전용 UAMI를 신뢰한다. MSAL의 공통 클라이언트 설정에서 인증 방식만 선택하고, ACA 앱 공통 Secret 보존과 새 리비전 주입을 분리한다.

**Tech Stack:** Node.js ESM, `node:test`, `@azure/msal-node` 7.2.4, `@azure/identity` 4.14.1, Bicep, PowerShell, Azure CLI

**Spec:** [Gateway 로그인: UAMI 기반 FIC 인증 설계](../specs/2026-12-28-gateway-fic-design.md) · [리서치](../../research/gateway-managed-identity-federation.md)

## Global Constraints

- `ENTRA_CLIENT_AUTH_MODE` 미설정은 `fic`, 명시적 `secret`만 호환 모드다. 자동 폴백 금지.
- 기존 패키지, PKCE·세션별 CCA·사용자 권한, Table·앱 전용 API·Worker·GitHub OIDC 경계를 유지한다.
- 코드·assertion·secret 원문을 기록하지 않는다. 저장소 작업 1~4에서는 Azure에 쓰지 않는다.
- 작업 5는 환경별 배포 승인, 작업 6은 별도 정리 승인 후 진행한다. 트래픽 분할 금지, replica 1개.

## Review Focus

1. 기존 secret만 있고 모드가 없는 이미지 업데이트는 의도치 않은 FIC 전환을 일으킬 수 있다(작업 1·4).
2. 배포 기능이 꺼져 있어도 FIC의 UAMI 선택은 필수다(작업 1).
3. assertion 미발급·만료 후 오류를 개발자 자격 증명이나 secret으로 숨기지 않는다(작업 2).
4. FIC 후보에 secret을 주입하지 않아도 이전 리비전은 앱 공통 Secret을 계속 참조한다(작업 3).
5. 리디렉션·캐시 성공과 실제 코드 교환·토큰 갱신을 구분한다(작업 2·5).

---

### 작업 1. 인증 모드와 기존 호출자 정리

**파일:** `gateway/src/config.mjs`, `gateway/.env.example`, `gateway/scripts/{seed-registry,migrate-members}.mjs`, `.github/workflows/ci.yml`, `gateway/smoke.test.mjs`, `gateway/src/{config,auth,admin,developer,member-directory,pairing,server}.test.mjs`

**인터페이스:** `loadConfig(env)` → 기존 공통 필드와 `{ clientAuthMode: 'fic', azureClientId: string }` 또는 `{ clientAuthMode: 'secret', clientSecret: string }`.

- [x] `config.test.mjs`에 아래 기본값·잔존 secret 테스트와 `''`, 공백, `auto`, 잘못된 GUID, secret 모드의 빈 secret 거부 사례를 추가한다.

```js
test('FIC requires an explicit UAMI even without deployments', () => {
  const env = { ...base, ENTRA_CLIENT_AUTH_MODE: undefined }
  assert.throws(() => loadConfig(env), /AZURE_CLIENT_ID/)
  const id = '11111111-1111-4111-8111-111111111111'
  const config = loadConfig({ ...env, AZURE_CLIENT_ID: id })
  assert.equal(config.clientAuthMode, 'fic')
  assert.equal(config.azureClientId, id)
  assert.equal(config.clientSecret, undefined)
})
```

- [x] `node --test gateway\src\config.test.mjs`로 기존 secret 필수 로직이 새 계약을 충족하지 못함을 확인한다.
- [x] `loadConfig`에서 모드별 입력을 검증한다. 기존 배포 기능의 GUID 검사는 유지한다. 기존 secret 기반 fixture·스크립트의 임시 설정·CI smoke·로컬 예제에는 `ENTRA_CLIENT_AUTH_MODE=secret`을 명시한다.
- [x] 설정 테스트와 `npm test --prefix gateway` 통과 후 설정·호출자 변경을 한 커밋으로 묶는다. 작업 2 전에는 배포하지 않는다.

### 작업 2. MSAL assertion 주입과 세션 격리

**파일:** `gateway/index.mjs`, `gateway/src/auth.mjs`, `gateway/src/auth.test.mjs`, `gateway/src/server.test.mjs`

**인터페이스:** 작업 1의 설정을 받는 `createAuth(config, { createClient, cryptoProvider, credential, assertionCredential })`. 새 `assertionCredential.getToken(scope)`는 `Promise<{ token: string } | null>`을 반환하는 테스트 대역으로 교체할 수 있다.

- [x] `auth.test.mjs`의 `setup`에 FIC 설정과 대역을 주입할 수 있게 한다. `FIC uses assertions for login and session clients`에서 로그인 시작·완료 후 다음을 확인한다. 대역은 호출 순서대로 `jwt-1`, `jwt-2`를 반환한다.

```js
assert.notEqual(created[0].client, created[1].client)
for (const [i, { options }] of created.entries()) {
  assert.equal('clientSecret' in options.auth, false)
  assert.equal(await options.auth.clientAssertion(), `jwt-${i + 1}`)
}
assert.deepEqual(scopes, Array(2).fill('api://AzureADTokenExchange/.default'))
```

- [x] `FIC never falls back`에서 `null`, 빈 토큰, SDK 예외를 각각 주입한다. 가짜 code·silent 메서드가 콜백을 실제 호출하게 하고 `LOGIN_FAILED`·`TOKEN_UNAVAILABLE`, 로그 원문 미노출, 앱 전용 credential 호출 0회를 검증한다. 두 세션의 silent 요청은 각자 자신의 account를 사용해야 한다.
- [x] `node --test gateway\src\auth.test.mjs gateway\src\server.test.mjs`에서 콜백 부재로 실패하는지 확인한다.
- [x] `index.mjs`에서 FIC 전용 `ManagedIdentityCredential`을 생성한다. `auth.mjs`의 `clientOptions()`에서 모드별로 자격 증명 하나만 설정하고 FIC 주입 누락은 즉시 거부한다. JWT 문자열은 저장하지 않는다.
- [x] 같은 테스트와 `npm test --prefix gateway`, `npm run lint --prefix gateway` 통과 후 인증 변경을 커밋한다.

### 작업 3. Entra 등록 도구와 ACA 템플릿

**파일:** 신규 `infra/scripts/ensure-gateway-fic.ps1`, `infra/tests/gateway-fic.test.mjs`; 수정 `infra/gateway-identity.bicep`, `infra/gateway.bicep`

**인터페이스:** `ensure-gateway-fic.ps1 -TenantId <GUID> -AppClientId <GUID> -GatewayPrincipalId <GUID> -Name <string> [-Apply]`. 기본은 조회 전용. Bicep 입력은 `entraClientAuthMode`, `clientSecretUri`, `vaultName`이며 계약은 [설계 표](../specs/2026-12-28-gateway-fic-design.md)를 따른다.

- [x] Azure CLI 대역으로 `missing`, `unchanged`, `conflict`, `wrong tenant`, `permission denied`를 검사한다. 누락 상태에서 `-Apply`를 지정한 경우에만 생성 1회, 재실행 시 0회다. `assert.equal(fic.subject, gatewayPrincipalId)`와 `assert.deepEqual(fic.audiences, ['api://AzureADTokenExchange'])`를 확인한다.
- [x] 템플릿 테스트에 신규 FIC, 이전 URI 보존 FIC, secret 모드, URI 없는 secret 모드 거부를 추가한다. FIC 두 경우 모두 `ENTRA_CLIENT_SECRET` 주입이 없어야 한다. Vault가 없을 때 역할을 만들지 않고 ACR pull과 UAMI 출력은 유지한다.
- [x] `node --test infra\tests\gateway-fic.test.mjs`에서 신규 도구·조건 부재로 실패하는지 확인한다.
- [x] 스크립트에서 현재 테넌트와 대상 앱을 대조하고 앱 Object ID로 `az ad app federated-credential`을 조회한다. 설계의 issuer·subject·audiences와 이름을 정확히 비교하고 충돌은 덮어쓰지 않는다. 생성 후 재조회한다.
- [x] `gateway-identity.bicep`의 `vaultName`과 `gateway.bicep`의 `clientSecretUri` 기본값을 `''`로 둔다. `entraClientAuthMode`는 `@allowed(['fic', 'secret'])`, 기본 `fic`로 제한한다. Secret 정의는 URI로, 환경변수는 모드로 제어한다.
- [x] 두 템플릿에 각각 `az bicep build --file <파일> --stdout > $null`을 실행하고 `node --test "infra/tests/*.test.mjs"` 통과 후 커밋한다. 실제 리소스 차이는 작업 5에서 확인한다.

### 작업 4. 배포 전환 방지와 운영 문서

**파일:** `infra/release.mjs`, `infra/tests/release.test.mjs`, `gateway/README.md`, `infra/{.env.example,README.md,SETUP-GUIDE.md,CHANGELOG.md}`, `manual/{app-deployment-guide,gateway-authentication-guide}.md`, `docs/README.md`

**인터페이스:** 기존 `release(...)` 입력·출력은 유지한다. 일반 이미지 CD는 인증 설정을 변경하지 않는다.

- [x] `release.test.mjs`의 ACA 조회 응답에 컨테이너 환경변수를 반영한다. 모드 누락·미지원, `fic`에서 UAMI 누락 또는 secret 주입, `secret`에서 `secretRef` 누락 시 게시·업데이트·트래픽 전환 호출이 모두 0회인지 검증한다. 정상 두 모드에서 기존 롤백 테스트를 유지한다.
- [x] `node --test infra\tests\release.test.mjs`에서 잘못된 설정이 통과하는 실패를 확인한다.
- [x] `release.mjs`에서 게시 전 대상 컨테이너의 명시적 모드와 참조를 검사한다. 실패 시 값은 출력하지 않고 Bicep 이관 절차를 안내한다. 기존 환경은 CD 재개 전에 모드를 명시해야 한다.
- [x] 신규 설치, 기존 환경 전환·복귀, 로컬 `.env`, Entra 권한과 전파 지연, 실제 갱신 검증 절차를 문서화한다. `infra/CHANGELOG.md`에는 환경 식별자 없이 Update ID와 적용 조건을 남기고 인덱스의 계획·설계·리서치 상태를 코드 기준으로 갱신한다.
- [x] release 테스트, 작업 2·3 전체 검사와 `git diff --check` 통과 후 커밋한다. Azure 검증 전에는 운영 완료로 표기하지 않는다.

### 작업 5. 환경별 전환 및 복귀 검증 — 배포 승인 필요

- [ ] [환경 선택 규칙](../../../infra/environments/README.md)에 따라 테넌트·구독·리소스 그룹, Web 앱, UAMI 전용 여부와 세 ID를 대조한다. 불일치 시 중단한다.
- [ ] 비운영부터 CD를 중지하고 기존 digest·설정·고정 리비전·Secret 참조를 기록한다. FIC 조회 후 승인된 등록을 수행하고 전파를 확인한다. `what-if`에서 기존 권한·앱 공통 Secret·고정 트래픽 보존을 확인한다.
- [ ] 단일 replica 후보에 secret 미주입을 확인한다. 동일 origin에서 100% 라우팅으로 새 로그인, 사용자 OID·위임 scope, 캐시 적중, 동일 account의 검증 전용 `forceRefresh: true`로 실제 교환을 확인한다. 토큰 본문 대신 요청 종류와 성공 여부만 기록한다.
- [ ] Table·관리 ID API·활성화된 Graph/배포/관리 API와 로컬 재페어링을 확인한다. 비운영에서 이전 리비전 100% 복귀와 로그인 복구를 검증한다.
- [ ] 운영은 별도 승인 후 동일 절차로 전환한다. 실패 시 즉시 이전 리비전으로 복귀한다. 최신 템플릿과 실제 라우팅이 일치할 때만 CD를 재개한다. 각 배포·전환·복귀 검증 후 로컬 `infra/environments/<tenant-id>/<subscription-id>/<resource-group>/deployments.md`에 누적하고 현재 상태와 Pending Updates를 갱신한다.

### 작업 6. 자격 증명 정리 — 별도 승인 필요

- [ ] 롤백 기간 종료, 모든 참조 리비전 정리, 로컬·타 서비스의 해당 secret 미사용을 확인한다. 하나라도 미확인이라면 보류한다.
- [ ] ACA Secret 정의와 해당 Entra 자격 증명만 제거한다. 전용 Vault secret·역할은 다른 의존성이 없을 때만 명시적으로 회수한다. Vault 자체는 삭제하지 않는다.
- [ ] 새 로그인과 실제 위임 갱신을 재검증하고 환경 이력·현재 상태·Pending Updates를 갱신한다.
