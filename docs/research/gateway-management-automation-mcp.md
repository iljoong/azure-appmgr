# 로컬 AI 에이전트의 Gateway 관리: REST CLI, stdio MCP, 원격 MCP

**결론: 사용자 위임 REST CLI부터 시작한다.** 사용자가 자신의 개발 앱을 조회하고, 변경 내용을 확인해 반영하고, 설정을 내려받는 흐름에는 공개 MCP 서버가 필요 없다. 도구를 자동으로 발견·호출해야 할 때만 같은 클라이언트를 로컬 stdio MCP로 감싼다. 로컬 설치 없이 여러 호스트에서 접속해야 한다는 요구가 생기면 원격 Streamable HTTP MCP를 검토한다.

**상태(2026-12-11): 부분 구현.** 1단계 REST CLI는 구현됐으며 현재 계약은 [설계 명세](../superpowers/specs/2026-12-11-gateway-delegated-rest-cli-design.md)와 [gwctl 매뉴얼](../../manual/gateway-management-cli.md)을 따른다. 기존 Web 앱·역할과 단일 `Gateway.Management.ReadWrite`, OS 보호 캐시, `create/set --dry-run`을 사용한다. 아래 본문은 조사 당시 제안으로 보존하며 별도 관리 API 등록, 분리 scope, 메모리 전용 캐시와 등록 요청서는 현행 절차가 아니다. stdio·원격 MCP는 미구현·실환경 미검증이다. 구현 상태는 [문서 인덱스](../README.md)를 참고한다.

## 조사 당시 출발점

- [클라이언트 앱 개발 가이드의 앱 등록](../../manual/client-app-development-guide.md): `node scripts/register-app.mjs --member '<UPN>'`은 **로컬 요청서 생성**이다. 관리자가 `/gw/admin`에서 반영하거나, 개발자가 `/gw/dev`에서 직접 개발 앱을 등록한다. 스크립트 실행은 Gateway 원격 등록이 아니다.
- [Gateway 진입점](../../gateway/src/server.mjs#L54-L63)과 [관리 요청 처리](../../gateway/src/server.mjs#L168-L175)는 브라우저 세션 쿠키와 쓰기 시 동일 출처 확인을 전제로 하며 개발 페어링 헤더로 관리 권한을 얻을 수 없다. **쿠키 추출, CSRF 검사 우회, 레지스트리 직접 쓰기**는 자동화 경로가 아니다.
- [개발자 처리](../../gateway/src/developer.mjs#L35-L115)는 개발 앱 생성·멤버·단계(`stage`)·관리 ID 사용 API 제한과 설정 다운로드를, [관리자 처리](../../gateway/src/admin.mjs#L36-L108)는 승격·삭제 등과 ETag를 다룬다. 새 인증 입구는 이 권한 판정을 재사용해야 하며, 브라우저 경로의 검사를 완화하지 않는다.

## 세 경로의 차이

| 제안 순서 | 사용자 대신 누가 로그인하고 호출하는가 | 추가되는 신뢰 경계와 선택 기준 |
| --- | --- | --- |
| 1. REST CLI | 로컬 공개 클라이언트가 시스템 브라우저에서 사용자를 로그인시킨 뒤 Gateway **관리 API용** access token으로 HTTPS 호출 | Gateway에 명시적인 Bearer 전용 입구가 필요하다. 요청서·diff·결과를 구조화하면 셸에서 쓰는 에이전트도 이용 가능하다. 인증과 권한부터 독립적으로 검증하기 좋다. |
| 2. 로컬 stdio MCP | AI 호스트가 로컬 자식 프로세스를 띄우고, 이 프로세스가 CLI와 같은 인증 라이브러리·API를 사용한다 | 호스트↔도구는 로컬 표준 입출력이고, 도구↔Gateway만 HTTPS Bearer다. HTTP OAuth 발견 절차나 인바운드 서버는 불필요하다. 호스트가 실행할 바이너리·버전·작업 디렉터리를 사용자가 신뢰해야 한다. |
| 3. 원격 Streamable HTTP MCP | 로컬 MCP **클라이언트**가 로그인하고, 원격 MCP **리소스 서버**로 매 요청마다 그 서버 전용 Bearer를 보낸다 | 네트워크에 관리 도구와 OAuth 발견 문서가 노출된다. 대상 호스트가 발견·등록·토큰 취득을 끝까지 지원하고 이를 운영할 필요가 있을 때만 선택한다. |

[MCP 전송 명세](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports)와 [인증 명세](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)는 HTTP 인증과 stdio 실행 환경을 구분한다. stdio에 HTTP OAuth를 얹거나 호스트에 토큰을 반환하지 않는다. 환경 설정에는 승인된 Gateway 주소·테넌트·클라이언트 ID처럼 비밀이 아닌 값만 둔다. 자식 프로세스가 사용자별 캐시를 이용하고, 표준 출력은 MCP 메시지 전용으로 유지한다. 실행 호스트에 임의 셸 권한이 있다면 stdio 자체가 토큰 캐시나 파일 접근을 격리해 주지는 않는다.

## 1단계: 위임 REST API의 인증·권한 계약

1. **등록을 분리한다.** 단일 테넌트 관리 API(리소스 앱)는 v2 access token과 위임 scope를 노출하고, 로컬 CLI(별도 네이티브 공개 클라이언트)에는 필요한 API 권한과 루프백 redirect URI만 등록한다. 공개 클라이언트에는 client secret·인증서를 배포하지 않는다. BFF의 로그인용 앱 자격 증명도 재사용하지 않는다. [Microsoft 인증 코드 흐름](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow), [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252#section-8.5).
2. **사용자가 로그인한다.** MSAL 등 검증된 라이브러리로 시스템 브라우저, Authorization Code + PKCE `S256`, 요청별 `state` 확인을 사용한다. 루프백에만 콜백을 열고 등록한 경로에서 받은 코드를 같은 요청의 verifier로 교환한 뒤 닫는다. 비밀번호·인증 코드를 채팅에 붙여넣지 않는다. CLI가 요청할 scope 예시는 `api://<관리-API-ID>/DevApps.Read`다. `DevApps.Write`는 승인된 쓰기에만 요청한다. [RFC 8252 §§7–8](https://www.rfc-editor.org/rfc/rfc8252#section-7.3), [Microsoft 위임 scope](https://learn.microsoft.com/en-us/entra/identity-platform/scopes-oidc).
3. **토큰은 클라이언트 내부에서만 쓴다.** 기본은 메모리 캐시다. 재실행 간 유지가 필요하면 MSAL의 OS 사용자별 보호 저장소를 사용한다. 보호 저장소가 없으면 평문 캐시 대신 재로그인한다. 계정·테넌트·리소스를 구분하고 로그아웃 시 해당 캐시를 지운다. refresh token 처리는 MSAL에 맡긴다. access/refresh token, 쿠키, verifier는 인자·URL·환경 파일·Git·로그·도구 결과·모델 문맥에 남기지 않는다. [MSAL Node 토큰 캐시](https://learn.microsoft.com/en-us/entra/msal/javascript/node/caching).
4. **API가 매 요청을 검증한다.** 클라이언트는 access token을 불투명한 값으로 취급한다. 서버는 신뢰한 단일 테넌트의 OIDC 메타데이터와 서명 키(JWKS, 키 교체 지원), 허용 알고리즘으로 JWT 서명을 검증한다. `iss`, `tid`, `aud`(이 API의 v2 앱 ID **GUID**), `exp`·`nbf`를 확인하고 허용된 클라이언트(`azp`) 및 작업별 `scp`를 검사한다. 잘못된 대상(Graph·ARM 등), ID token은 인증 수단이 아니다. `roles`만 있는 app-only token으로 위임 작업을 허용하지 않는다. 사용자 식별자는 `tid`+`oid`를 사용하고, 기존 멤버 기록과 안전하게 연결하지 못하면 거부한다. UPN·이메일은 표시·사용자 확인용이지 소유권 증명이 아니다. [Microsoft access token](https://learn.microsoft.com/en-us/entra/identity-platform/access-tokens), [클레임 검증](https://learn.microsoft.com/en-us/entra/identity-platform/claims-validation).

**Bearer 도입 전 이관 조건(당시 제안):** 조사 당시 레지스트리는 멤버를 `oid` 또는 `username`으로 비교하고, 현재는 제거된 요청서 생성기는 UPN을 멤버 식별값으로 받았다. 레거시 UPN을 문자열로 새 토큰의 이름에 맞추지 않는다. 관리자가 대상 테넌트의 계정과 기존 소유 관계를 검증한 뒤 멤버 권한 키를 `(tid, oid)`로 이관하고 UPN·표시명은 별도 필드로 둔다. 현행 절차는 [기존 멤버 이관](../../manual/registry-member-migration.md)을 따른다. 삭제·재사용·중복 등으로 매핑을 확정할 수 없는 레코드는 사용자 이름으로 대체하지 않고 접근을 거부한다. **별도 리소스 앱에는 기존 BFF 앱 역할 할당이 자동 승계되지 않는다.** 현행 구현은 별도 리소스 앱 대신 기존 Web 앱과 역할을 재사용한다. [Microsoft 클레임 검증](https://learn.microsoft.com/en-us/entra/identity-platform/claims-validation), [앱 역할과 할당](https://learn.microsoft.com/en-us/entra/identity-platform/howto-add-app-roles-in-apps).

### 처음 제공할 작업과 사용자 승인

| 작업 | 제안하는 서버 정책 |
| --- | --- |
| 내 개발 앱 목록 → 앱 설정 다운로드 | 읽기 scope **및** 서버가 확인한 역할·멤버 범위. 기본 도구는 읽기 전용. 설정은 대상 앱에 허용된 `app.config.json`만 반환한다. |
| 로컬 요청서와 현재 앱 비교 → 생성·수정 | diff는 쓰지 않는다. 실행 전에 신뢰할 수 있는 CLI/호스트 UI에 테넌트·앱 ID·단계·필드 변경·ETag를 표시하고 사람이 해당 변경만 승인한다. 모델이 작성한 ‘승인됨’ 문자열은 승인이 아니다. 서버는 쓰기 scope **및** 개발자 정책·멤버·`dev` 단계·허용 API를 다시 검사한다. |
| 승격·카탈로그 변경·삭제 | 첫 버전의 도구·위임 scope에서 제외한다. 기존 관리자 화면을 유지한다. 나중에 열더라도 별도 관리자 권한·명시적 승인·감사가 필요하다. |

기존 앱 수정 시에는 읽은 **그 버전의 ETag**를 조건으로 원자적으로 반영한다. 제안 REST 계약은 `If-Match: <ETag>`이며, 불일치(`412 Precondition Failed`)면 덮어쓰거나 자동 재시도하지 않고 다시 조회→diff→승인한다. 생성은 이미 있는 ID를 덮어쓰지 않는다. 사용자 동의는 클라이언트의 scope 승인이지 개별 쓰기 승인도, 다른 사람 앱의 권한도 아니다. 감사 기록에는 사용자·클라이언트 ID, 대상, 작업, 결과와 상관 ID만 필요한 만큼 남긴다. [RFC 9110 §13.1.1](https://www.rfc-editor.org/rfc/rfc9110#section-13.1.1).

## 2단계: stdio 도구는 CLI의 얇은 어댑터

첫 수직 흐름은 **목록 → 개발 앱 요청서 diff → 승인 후 생성·수정 → 설정 다운로드**로 고정한다. CLI와 같은 스키마 검증·토큰 취득·승인·경합 처리를 호출하고, 호스트에는 정형화된 결과만 반환한다. 임의 URL 호출, 일반 셸, 레지스트리 CRUD 도구는 제공하지 않는다. 승인 UI가 없는 호스트는 조회와 diff만 제공한다. 이 단계가 끝나도 원격 MCP OAuth 호환성을 증명한 것은 아니다.

## 3단계: 원격 MCP에서 추가로 검증할 것

아래는 MCP **2026-07-28** 기준 제안이다. `https://gateway.example/mcp`는 예시이며, 운영 주소가 아니다. [Microsoft의 Entra MCP 서버 지침](https://learn.microsoft.com/en-us/entra/agent-id/secure-mcp-server-with-entra-id)은 리소스 URI·scope·토큰의 audience가 어떤 값이어야 하는지를 구분한다.

| 단계 | 제안 계약과 호환성 확인점 |
| --- | --- |
| 발견 | 보호된 `/mcp`에 토큰이 없거나 유효하지 않으면 로그인 HTML/302 대신 **401**. `WWW-Authenticate: Bearer resource_metadata="https://gateway.example/.well-known/oauth-protected-resource/mcp", scope="https://gateway.example/mcp/DevApps.Read"`를 보낸다. 해당 공개 PRM(Protected Resource Metadata)은 `resource`, 하나 이상의 `authorization_servers`, 최소 `scopes_supported`를 제공한다. 클라이언트는 헤더 우선, 없으면 경로별·루트 well-known 순으로 발견하며 PRM 대상과 인가 서버 메타데이터 issuer를 확인한다. [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728), [MCP 발견 규칙](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery). |
| 등록 | 조직 내 첫 클라이언트는 **사전 등록**한다. 테넌트, client ID, 정확한 redirect URI, 위임 권한·동의 정책, 호스트의 client ID 설정 가능 여부를 맞춘다. 공개 클라이언트에 secret은 없다. 사전 등록은 사용자 동의나 도구 실행 승인을 대신하지 않는다. CIMD(Client ID Metadata Document)와 동적 등록(DCR)은 사전 등록과 별개다. 일반 `/v2.0` 발견이 CIMD를 켜는 것은 아니며, Microsoft는 CIMD용 버전 지정 인가 서버 식별자를 별도로 안내한다. 클라이언트와 서버가 지원을 광고하는지 확인하기 전 자동 등록을 전제하지 않는다. [MCP 등록 방식](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration), [Microsoft 지침](https://learn.microsoft.com/en-us/entra/agent-id/secure-mcp-server-with-entra-id). |
| 토큰 취득 | 클라이언트는 PKCE를 사용하고 **인가 요청과 토큰 요청 모두**에 `resource=https://gateway.example/mcp`를 보낸다. 이는 ‘어디에’ 쓸지이며 PRM의 `resource` 및 Entra API의 Application ID URI와 일치시킨다. ‘무엇을’ 할지는 완전한 scope `https://gateway.example/mcp/DevApps.Read`로 요청한다. Entra v2 JWT의 `aud`는 이 URL이 아니라 리소스 앱 **GUID**, `scp`에는 대소문자를 구분하는 짧은 값 `DevApps.Read`가 온다. 일반 REST의 `api://…` scope만 전달하거나 `resource`를 생략한 성공은 원격 MCP 검증이 아니다. [RFC 8707 §2](https://www.rfc-editor.org/rfc/rfc8707#section-2), [MCP 인증 명세](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization), [Microsoft 지침](https://learn.microsoft.com/en-us/entra/agent-id/secure-mcp-server-with-entra-id). |
| 도구 호출 | 클라이언트는 매 HTTP 요청에 `Authorization: Bearer …`를 붙인다. 유효하나 scope가 부족하면 **403**과 `insufficient_scope` 및 필요한 scope로 단계적 동의를 안내한다. 역할·멤버십 거부는 scope 재요청으로 해결되지 않는다. 서버는 매 호출마다 업무 권한을 검사한다. 가능하면 Gateway 안에서 같은 권한 판정 함수를 호출하고, 별도 audience의 하위 API가 필요하면 그 API용 [Entra OBO 토큰](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-on-behalf-of-flow)을 별도로 얻는다. 수신한 Bearer를 하위 API에 그대로 중계하지 않는다. [MCP 토큰 처리](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization#token-handling). |

**원격 도입 판단 기준:** 테스트 테넌트와 실제 대상 호스트가 준비된 후, 사전 등록된 공개 클라이언트로 401→PRM→테넌트 발견→PKCE 왕복→목록 조회까지 확인한다. 이어 scope 증분 동의·거부, 다른 audience/테넌트·만료 토큰 거부, 비멤버 쓰기 거부, ETag 충돌·승인 취소 시 무변경을 확인한다. 인가 서버의 PKCE 메타데이터, redirect URI, `resource`와 완전한 scope의 조합이 대상 SDK/호스트에서 맞지 않으면 그 조합은 **미지원으로 남기고 CLI/stdio를 유지**한다. 검증기에 예외를 추가하지 않는다.

## FIC는 다른 문제를 푼다

Federated Identity Credential(FIC)은 신뢰한 워크로드의 assertion으로 **클라이언트 자신**을 인증해 장기 secret을 없애는 수단이다. CI 배포의 워크로드 권한이나 [Gateway 로그인 secret 대체 연구](gateway-managed-identity-federation.md)의 기밀 클라이언트 인증과, 로컬 개발자 개인의 **위임 권한**을 구분한다. FIC가 사용자 로그인·동의·멤버 검사를 대신하거나 로컬 공개 클라이언트에 관리 ID를 부여하지 않는다. 이 제안은 무인 관리자나 배포 자동화를 만들지 않는다. [Microsoft 워크로드 ID 페더레이션](https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation).
