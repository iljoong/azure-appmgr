# 멤버 디렉터리와 앱 멤버 선택 UX

상태: 구현됨. 설계·최종 코드 리뷰 반영 완료. 대상은 Gateway 관리자·개발자 Web이며 기존 위임 CLI 계약은 유지한다. Azure 배포와 실제 Graph 역할 부여는 수행하지 않았다.

## 목표

- 관리자 페이지의 `API 카탈로그` 바로 다음에 `멤버 디렉터리` 탭을 둔다.
- 관리자는 UPN·OID 쌍을 등록·조회·수정·삭제한다. 저장은 재시작 후에도 유지되고 앱 멤버 등록에 즉시 반영된다.
- 관리자·개발자 앱 편집의 멤버 텍스트 입력을 없앤다. `+` 버튼으로 디렉터리 사용자를 선택하고 각 UPN 라인의 `x` 버튼으로 제거한다.
- UPN으로 OID를 계산하지 않는다. Graph 조회를 선택적으로 제공하고, 권한이 없는 환경에서는 운영자가 확인한 OID를 직접 입력한다.

## 신뢰 경계와 비목표

디렉터리는 신원 매핑이며 앱 접근 권한을 부여하지 않는다. 디렉터리 삭제·UPN 변경은 이미 저장된 앱 멤버십을 자동 변경하거나 해제하지 않는다. 기존 UPN 문자열을 현재 계정 OID로 자동 이관하지 않는다. Entra 사용자 생성·초대, 전 테넌트 동기화, Graph 권한 자동 부여와 Azure 배포는 범위 밖이다.

관리 변경은 `Gateway.Admin` 쿠키만 허용하며 기존 동일 출처 검사와 감사 로그를 적용한다. 개발자는 선택용 UPN 목록만 읽는다. 일반 사용자·개발 세션·Bearer CLI에 디렉터리 API를 열지 않는다. OID 직접 입력은 운영자가 동일 테넌트에서 확인한 신원에 대한 명시적 승인이다.

## 저장과 동시성

`{ members: [{oid, upn}], etag }` 전체 디렉터리를 하나의 레코드로 저장한다. OID·UPN은 대소문자를 무시해 각각 유일해야 한다. OID는 GUID이며 UPN은 기존 검증 규칙을 사용한다. 편집 시 OID는 변경 불가하다.

- 파일 저장소: 기존 JSON에 `memberDirectory: {members}`를 추가하고 같은 쓰기 큐·원자적 rename·ETag를 사용한다. 앱/API 갱신 때 이 필드를 보존한다.
- Table 저장소: 기존 `apps` 테이블에 별도 partition `member-directory-v1`, row `directory`로 저장한다. 앱 목록에서 이 partition을 제외한다. 별도 Table 설치는 필요 없다. 이전 Gateway의 레지스트리는 비앱 레코드를 검증 후 제외하지만 이전 Table 도구가 원시 목록을 처리할 수 있으므로 롤백 시 디렉터리 partition을 별도로 백업·검토한다.
- 영속 레코드가 없을 때만 `REGISTRY_MEMBER_DIRECTORY`를 초기값으로 읽는다. 최초 생성은 `"empty"` ETag로 조건부 create하며 경쟁 create도 412로 처리한다. 빈 디렉터리를 저장하면 환경변수 초기값이 다시 나타나지 않는다.
- 모든 디렉터리 읽기는 저장소에서 직접 한다. 실패하면 503이며 과거 매핑으로 새 권한을 추가하지 않는다. 기존 앱 읽기·권한 검사에는 영향을 주지 않는다.
- Table 문자열 속성 제한에 맞게 저장 JSON의 UTF-16 크기를 60,000 bytes 이하로 제한하며 초과는 `413 MEMBER_DIRECTORY_TOO_LARGE`로 거부한다.

## HTTP 계약

| 요청 | 권한·입력 | 결과 |
| --- | --- | --- |
| `GET /gw/api/member-directory` | 관리자 | `{members, etag, graphEnabled}`와 `ETag` |
| `GET /gw/api/member-directory/options` | 관리자·개발자 쿠키 | `{members: [{upn}]}`. OID 제외 |
| `POST /gw/api/member-directory` | 관리자, `If-Match`, `{upn, oid?}` | 등록된 전체 디렉터리, 201 |
| `PUT /gw/api/member-directory/{oid}` | 관리자, `If-Match`, `{upn}` | 해당 OID의 UPN만 변경, 200 |
| `DELETE /gw/api/member-directory/{oid}` | 관리자, `If-Match` | 삭제된 전체 디렉터리, 200 |

미확인 OID는 404, 잘못된 입력은 `400 INVALID_MEMBER_DIRECTORY`, 중복은 `409 MEMBER_DIRECTORY_CONFLICT`, ETag 누락·와일드카드는 428, 오래된 ETag는 412이다. OID 없이 POST하면 서버에서 Graph를 조회한다. Graph 비활성 시 `400 MEMBER_OID_REQUIRED`, 사용자가 없으면 `404 MEMBER_NOT_FOUND`, 조회 권한 없으면 `403 MEMBER_LOOKUP_FORBIDDEN`, 인증·네트워크·응답 오류는 `502 MEMBER_LOOKUP_UNAVAILABLE`이다. Graph 원문·토큰·입력 UPN은 로그에 남기지 않는다. 감사 로그는 actor·action·대상 OID만 기록한다.

앱 생성·PUT·PATCH·승격에서 새 UPN 해석은 영속 디렉터리를 참조한다. 기존 멤버만 유지하거나 표시 정보만 변경하면 디렉터리 장애가 작업을 막지 않도록 새로 해석할 UPN이 있을 때만 읽는다. 본인 신원은 인증 세션의 OID를 사용하며 개발자는 자신을 제거할 수 없다.

기존 순수 `registry/members.mjs`의 `reconcileMembers(input,existing,known)`는 동기 함수로 유지한다. 레지스트리의 별도 async wrapper가 디렉터리와 본인 정보를 공급하며 관리자·개발자 모든 호출처는 이를 `await`한다. 새 UPN이 기존 객체 멤버와 같은 OID로 해석되면 중복 권한 대신 새 라벨 하나만 남긴다. 다른 OID로 재사용된 UPN은 기존 객체를 교체하지 않는다.

서버는 쿠키 인증·Origin 검사 뒤 `/gw/api/member-directory` 경로를 관리자/개발자 핸들러보다 먼저 분기한다. `/options`는 모든 등록 UPN을 개발자에게 노출하는 의도된 협업 기능이며 OID는 제외하고 `Cache-Control: no-store`를 적용한다. 환경변수 초기값은 기존처럼 시작 시 검증하여 오설정을 즉시 알리며 영속 데이터와 함께 병합하지 않는다.

## Graph 조회

`REGISTRY_MEMBER_GRAPH_ENABLED=true`일 때만 활성화하며 기본은 false이다. 활성화에는 GUID `ENTRA_TENANT_ID`가 필요하다. 기존 Gateway `DefaultAzureCredential` 관리 ID를 재사용하고 Graph 토큰의 `tid`가 설정 테넌트와 같아야 한다.

고정된 `https://graph.microsoft.com/v1.0`의 사용자 단건 API에 UPN을 안전하게 인코딩하고 `$select=id,userPrincipalName`만 요청한다. 요청은 5초에 종료하고 리디렉션을 따르지 않는다. 응답 OID가 GUID이고 UPN이 입력과 대소문자 무시 일치할 때만 저장한다. `$`로 시작하는 UPN, `#EXT#` 게스트 UPN, 작은따옴표를 포함한 UPN도 안전하게 처리한다. 게스트는 리소스 테넌트의 UPN을 입력한다.

관리 ID에는 Microsoft Graph `User.Read.All` 애플리케이션 역할을 운영자가 별도로 부여해야 한다. Gateway의 `Gateway.Admin` 역할과 Azure Storage RBAC는 Graph 권한을 대신하지 않는다. 권한 설정은 매뉴얼로 안내하며 자동 적용하지 않는다.

토큰은 신뢰한 credential에서 직접 받은 JWT의 payload를 디코딩하여 `tid`만 비교한다. 임의 클라이언트 토큰을 받지 않는다. 응답 UPN 불일치도 `MEMBER_LOOKUP_UNAVAILABLE`이며 별칭을 임의 수락하지 않는다.

근거: [Get user](https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0), [관리 ID의 앱 역할 할당](https://learn.microsoft.com/en-us/entra/identity/managed-identities-azure-resources/assign-app-role-managed-identity-powershell).

## UI

디렉터리 탭에는 UPN·OID·편집 표와 `멤버 추가` 버튼을 제공한다. 폼은 UPN과 선택적 OID 입력을 포함하고 OID를 비우면 Graph 조회가 필요하다고 명시한다. 편집 시 OID는 읽기 전용이다. 삭제 전에 기존 앱 권한이 취소되지 않는다는 확인을 표시한다. 충돌은 최신 디렉터리를 다시 로드하고 재검토를 요청한다. 다른 탭과 격리된 폼으로 기존 앱/API 편집을 보존한다.

앱 멤버는 UPN 라인 목록과 `+` 아이콘을 표시한다. 추가 선택 영역은 디렉터리의 미선택 사용자를 검색·선택한다. 임의 문자열은 제출하지 않는다. `x`는 해당 라인만 제거하고 실제 저장 때 반영된다. 버튼에 한국어 `aria-label`·title을 제공하고 키보드와 포커스 복귀를 지원한다. 개발자의 본인 라인은 `본인` 표시 및 삭제 비활성 상태이다.

디렉터리에서 삭제된 기존 UPN은 계속 표시·유지·제거할 수 있다. UPN 없는 레거시 멤버는 기존 서버 보존 규칙을 유지하며 안내를 표시한다. 선택용 디렉터리 로드 실패는 기존 멤버를 비우지 않으며 추가만 비활성화하고 재시도를 제공한다. 저장 중 선택·삭제를 막는다.

## 검증

저장소 재시작·앱/API 필드 보존·조건부 경쟁 갱신, 관리자/개발자/일반 사용자/CSRF/Bearer 경계, Graph 성공·없음·권한·테넌트·형식·타임아웃, 앱의 즉시 새 멤버 등록·기존 OID 유지·숨겨진 멤버 보존·본인 제거 금지를 테스트한다. 브라우저 수준에서 탭·검색·중복 선택 방지·라인 삭제·실제 요청 본문과 저장 후 복원을 확인한다. 기존 Gateway 테스트와 ESLint를 모두 통과해야 한다.
