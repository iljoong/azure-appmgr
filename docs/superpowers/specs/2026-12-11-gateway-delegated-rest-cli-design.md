# Gateway 사용자 위임 REST CLI 설계 명세

**범위:** [1단계 계획](../plans/2026-12-11-gateway-delegated-rest-cli.md)의 로컬 PC용 개발 앱 관리와 후속 변경을 반영한 현행 구현 계약이다. [리서치](../../research/gateway-management-automation-mcp.md)의 MCP·무인 운영·FIC 전환은 포함하지 않는다. 실제 Azure 배포 여부는 이 문서의 구현 상태와 구분한다.

## 사용 흐름과 신뢰 경계

도구 이름은 `gwctl`, 독립 Node 패키지 위치는 저장소 루트의 `gateway-cli/`다. 설치·설정 절차는 [운영 매뉴얼](../../../manual/gateway-management-cli.md)에 있다.

개발자는 `gwctl apps list|show|config`로 현황을 읽고 `create/set --dry-run`으로 변경을 준비한다. 입력은 `--app-id`, 개별 플래그 또는 `--json <JSON|@파일>`이며 등록 요청서를 만들지 않는다. 쓰기는 개발자가 자신이 제어하는 터미널에서 `--dry-run` 없이 실행해 **해당 계정·앱·버전·변경**을 확인할 때만 수행한다. 로컬 설정의 `allowApply: true`와 앱 ID 입력이 필요하며 무인 승인 옵션은 없다. TTY는 사람의 신원을 증명하지 않는다. 에이전트와 사람이 같은 OS 계정을 사용하는 환경에서 독립 승인이 필요하면 관리 역할의 인증 캐시를 공유하지 않고 브라우저 관리 화면을 사용한다.

CLI는 OS 사용자 홈의 전용 설정 파일에서 HTTPS origin, tenant ID, 기존 Web 앱의 API client ID와 공개 CLI client ID를 읽는다. 프로젝트의 `.env`나 서버 응답의 URL을 인증 대상으로 사용하지 않는다. `apps list`는 인자 없이, `show`와 `config`는 앱 ID를 받는다. 조회·설정 결과는 stdout JSON으로, 로그인 안내·승인은 stderr/터미널로 보낸다. 실패는 0이 아닌 종료 코드이며 토큰이나 콜백을 출력하지 않는다.

## 인증과 인가

- `MANAGEMENT_API_ENABLED`는 **경로가 아니라 Bearer 인증만** 켠다. 기본값 `false`에서도 쿠키 UI는 동작하고 Bearer 요청은 401로 거부한다. 활성화에는 단일 테넌트 GUID `ENTRA_TENANT_ID`, 기존 Web 앱의 `ENTRA_CLIENT_ID`, `MANAGEMENT_CLI_CLIENT_ID`가 필요하다. CLI는 BFF의 secret이나 브라우저 세션을 사용하지 않는다.
- Entra 등록은 기존 Web 앱과 네이티브 공개 클라이언트를 분리한다. 위임 scope는 **기존 Web 앱**에 노출하고 기존 앱 역할과 사용자·그룹 할당을 재사용한다. CLI는 시스템 브라우저, MSAL Node, Authorization Code + PKCE S256, loopback callback을 사용한다. `auth login` 이후 프로필별 OS 보호 캐시를 사용하고 쓰기 시 읽기 때와 동일한 계정·테넌트인지 재확인한다. 추가 인증이 필요하면 명령을 중단하고 다시 로그인을 안내한다.
- 서버는 고정 테넌트의 OIDC/JWKS로 RS256 서명, issuer, v2 `ver`, `tid`, API GUID `aud`, `exp`/`nbf`, 공개 CLI `azp`, 사용자 `oid`, 위임 `scp`를 검증한다. 조회와 변경 모두 `Gateway.Management.ReadWrite`와 `Gateway.Developer` 또는 `Gateway.Admin` 역할이 필요하다. 앱 전용·ID·다른 리소스 토큰은 거부한다. 인증 실패는 401 Bearer challenge, 유효한 위임 인증의 scope/역할 부족은 403이다.
- `/gw/*`에서 `X-Gateway-Dev-Session`은 기존처럼 거부한다. `Authorization`과 세션 쿠키가 함께 오면 거부한다. `Authorization`이 있으면 쿠키로 폴백하지 않는다. 단일 Bearer만 지원하고 잘못된 형식·만료 토큰에는 로그인 리디렉션 대신 401을 반환한다. `Authorization`이 없으면 기존 세션·미인증 응답·쓰기의 동일 출처 검사를 그대로 적용한다. 이 구분은 앱 프록시의 인증 처리를 바꾸지 않는다.
- Bearer는 아래 작업만 허용한다(기본 거부). 유효한 위임 토큰도 그 밖의 관리 작업에는 403이다. 운영 앱은 목록에서 제외하고 단건은 404다. 개발자는 OID로 멤버십을 확인한 개발 앱만 관리하며 다른 사람의 앱은 404다. `Gateway.Admin`은 비멤버 개발 앱도 관리한다. UPN으로만 등록된 멤버는 운영자가 실제 소유자를 확인해 OID를 반영한 뒤 CLI로 접근한다. **쿠키 사용자**의 기존 UPN 멤버 접근은 이관 전까지 유지한다. Bearer 인가는 캐시의 이전 권한으로 폴백하지 않고 저장소에서 현재 멤버·단계를 조회한다.

## REST 계약

앱 멤버의 저장 형식은 `{oid, upn}`이며 `upn`은 표시용이다. 앱 응답의 `members`는 UPN 문자열만 반환하고, 쓰기 본문의 UPN은 서버가 확인한 신원에서만 해석한다. 대응하는 UPN이 없는 OID는 편집 화면에 노출하지 않고 다른 필드 갱신 시 보존한다. 기존 문자열은 점진적으로 이관하며, 기존 UPN과 현재 사용자 이름이 같다는 이유로 OID 권한을 자동 부여하지 않는다. [운영자 이관 절차](../../../manual/registry-member-migration.md)

기본 경로는 기존 **`/gw/api/dev`**다. 같은 메서드·경로에는 하나의 작업 ID와 핸들러를 둔다. 인증 수단에 따른 접근 가능 범위와 입력 정책만 나누고 레지스트리 처리·응답 직렬화·설정 다운로드는 공유한다. CLI 전용 URL이나 별칭은 만들지 않는다.

| 메서드·경로 | 동작 |
|---|---|
| `GET /apps` | 개발자는 내 OID가 멤버인 `dev` 앱, 관리자는 모든 `dev` 앱 배열을 반환한다. |
| `GET /apps/{app}` | 앱 레코드와 ETag를 반환한다. |
| `GET /apps/{app}/app.config.json` | 기존 개발자 설정 다운로드와 같은 JSON을 반환한다. |
| `POST /apps` | 원자적 생성(201 + ETag), 중복은 409. `dev`, `enabled: true`, `access: members`를 강제하고 호출자 OID 멤버를 서버가 추가한다. 추가 멤버는 서버가 확인할 수 있는 UPN만 받는다. |
| `PATCH /apps/{app}` (신규, 쿠키·Bearer 공통) | `application/json`의 허용 필드만 수정(200 + 새 ETag). `If-Match` 누락·와일드카드는 428, 오래된 버전은 412. 쿠키 요청에는 동일 출처 검사가 필요하다. |

`PATCH`는 `displayName`, `description`, `icon`, `iconColor`, `members`, `apis`, `staticUpstream` 중 하나 이상을 받는다. 미지정 필드는 보존하며 빈 본문 객체·다른 필드(`app`, `stage`, `access`, `enabled` 포함)는 400이다. 명시적 해제는 `staticUpstream: null`, `description: ""`, `apis: []`이며 아이콘은 `auto`로 초기화한다. `members`는 표시되는 UPN 목록을 교체하고 숨겨진 OID 멤버는 보존한다. 개발자는 자신을 제거할 수 없으며 관리자는 예외다. Bearer `POST`는 같은 필드에 필수 `app`만 추가한다. 입력 키를 검증한 다음 현재 레코드에 병합하고, 멤버십을 판정한 **그 버전**에 조건부 쓰기한다. 멤버 제거 시 해당 개발 세션을 취소한다.

기존 이름·내부 upstream 규칙을 적용하고 미등록 API 신규 연결을 금지한다. Web과 CLI 모두 관리 ID API의 신규 연결은 관리자 또는 카탈로그에서 `allowDevAttach: true`로 허용한 개발자만 할 수 있다. 개발 앱 연결 허용은 관리자가 `operations`를 명시한 관리 ID API에만 켤 수 있다. 그 외 신규 연결은 403 `API_REQUIRES_ADMIN`이며 기존 연결 유지·제거는 가능하다. 앱 ETag는 별도 카탈로그 레코드를 잠그지 않으며 `--dry-run`은 서버의 쓰기 검증을 수행하지 않는다.

쿠키 UI의 기존 `PUT`, `DELETE`, 세션 취소는 변경하지 않는다. Bearer 허용 목록에는 이 작업들 및 `/gw/api/apis`, 승격 등 관리자 경로가 없다. 새 UI 기능이나 새 응답 필드는 Bearer 쓰기 권한을 자동 확장하지 않는다.

## 변경 비교와 운영

`create/set`은 허용 필드만 받고 `--dry-run`으로 미리 볼 수 있다. `create`는 앱 ID만 있어도 되며 기존 앱이 있으면 409다. `set`은 지정한 필드만 변경하고 없는 앱을 생성하지 않는다. 실제 적용은 앞선 미리 보기를 신뢰하지 않고 다시 읽은 ETag와 전송할 본문을 묶어 변경 전후를 보여준다. 변경 없음·승인 취소·비대화형 입력은 쓰지 않는다. 승인 후 409/412면 종료하고 다시 비교·승인해야 한다. 다른 origin이나 리디렉션에 토큰을 보내지 않는다.

읽기와 쓰기는 같은 계정·테넌트의 단일 scope를 사용한다. 재인증 필요·계정 변경은 쓰기 없이 종료한다. 공개 클라이언트의 `azp`는 등록 식별자이지 신뢰된 실행 파일이나 사람의 승인을 증명하지 않는다. CLI의 승인 UX는 서버 인가를 대신하지 않는다. 감사 기록에는 작업·앱·결과와 검증된 호출자·클라이언트 식별자만 남기며 원문 토큰·요청 본문은 남기지 않는다.

**합격 기준:** 두 사용자로 정상 조회·승인 쓰기·설정 다운로드, 비멤버/UPN만 있는 멤버/권한 없는 토큰 거부, 혼합 인증 거부, 동시 수정 보존을 확인한다. 같은 URL에서 플래그를 켜고 끄며 기존 쿠키 관리 화면·동일 출처 검사·Vite 페어링이 유지되는지 확인한다. 모의 테스트와 실제 개발 ACA 검증을 구분하며 Azure 설정·배포는 별도 승인 후 수행한다.
