# Gateway 개발자 페이지·개발 앱 등록 설계

> **보관용 · 2026-12-08 승인 설계.** `dev`/`live`, `/gw/dev`, ETag 및 관리자 승격의 설계 근거다.
> 현재 구현은 개발 세션 조회·취소와 `app.config.json` 다운로드도 제공한다.
> 외부 클라이언트용 Bearer 등록은 이 설계의 범위 밖이며 현재 구현되어 있지 않다.
> 사용 절차는 [레지스트리 안내](../../../manual/registry-app-api-registration-guide.md)와
> [스타터 README](../../../apps/starter-template/README.md)를 참고한다.

## 1. 의도

지금은 `Gateway.Admin`만 앱을 등록합니다. 개발자가 게이트웨이 화면에서 직접 **개발 중인 앱**(개발 앱)을
만들고 로컬 페어링·내부 배포로 개발한 뒤, 관리자가 검토해 **등록**(운영 앱으로 전환)하게 합니다.

## 2. 요구사항

1. `Gateway.Developer` 역할 사용자는 개발자 페이지에 접근한다.
2. 개발자 페이지는 자신이 개발 중인 앱 목록을 표시한다. 관리자 페이지 앱 목록과 같고 API 카탈로그 메뉴는 없다.
3. 관리자 페이지에 "앱(개발)" 탭을 추가한다. 탭은 "편집"과 "등록" 버튼을 제공하고,
   "등록"을 누르면 운영 앱으로 전환되어 모든 사용자 또는 관리자가 지정한 접근 권한으로 접근할 수 있다.
4. 관리자는 모든 개발 앱을, 개발자는 자신의 개발 앱만 본다.
5. 동시에 같은 앱 ID로 생성할 수 없고, 동시에 수정하면 나중 저장이 앞의 변경을 덮어쓰지 않는다(ETag).

## 3. 비목표

- 개발자용 REST API 등록(Bearer 토큰), 외부 클라이언트 지원. 별도 등록 페이지로 제공 예정
- 앱 ID 변경(생성 후 불변)
- 승인 요청·알림 워크플로, 앱 소유권 이전
- 개발자의 API 카탈로그 수정
- 운영 앱을 개발 앱으로 되돌리기(필요하면 삭제 후 재생성)

## 4. 안티 목표 (실패로 간주)

- 개발자가 기존 운영 앱이나 남의 개발 앱을 덮어쓰거나 삭제할 수 있음
- 관리자 PUT이 개발 앱을 의도치 않게 운영 앱으로 바꿈(또는 그 반대)
- 개발 앱이 홈 화면에 노출되거나 `access: all`로 비멤버에게 열림
- 두 요청이 같은 앱 ID를 동시에 만들어 한쪽이 조용히 덮어써짐
- 오래된 화면에서 저장해 다른 사람의 변경을 지움

## 5. 제약

- 기존 레코드(`stage` 없음)는 운영 앱으로 해석한다. 저장소 스키마 마이그레이션 없음.
- 역할은 로그인 시 ID token `roles`에서 읽는다(기존). 역할 변경은 재로그인 후 반영.
- 새 의존성 없음. 모든 `/gw/*`는 기존처럼 쿠키 세션 + 같은 출처 검사.

## 6. 결정 사항

### 6.1 데이터 모델과 접근 규칙

앱 레코드에 `stage: 'dev' | 'live'`(기본 `'live'`)를 추가한다. "개발자 자신의 앱"은
`stage === 'dev'`이고 `members`에 호출자의 oid 또는 UPN이 있는 앱이다(`members` 재사용, 소유자 필드 없음).

| 규칙 | 내용 |
|---|---|
| `isDeveloper(user)` | `Gateway.Developer` 또는 `Gateway.Admin` 역할 |
| `canAccess(app, user)` | `stage: 'dev'`면 `access`와 무관하게 `canDevelop`(멤버·관리자)만 허용 |
| `canManageDevApp(app, user)` | `stage === 'dev'` 그리고 (`isAdmin` 또는 (`isDeveloper` 그리고 `isMember`)) |
| 홈 화면 | `stage: 'live'` 앱만 표시 |
| 페어링 | 기존 `canDevelop` 그대로. 등록 후에도 `members`가 유지되어 페어링 가능 |

### 6.2 사용자 결정

| 항목 | 결정 |
|---|---|
| "자신의 앱" | `members` 재사용. 생성 시 호출자 UPN 자동 추가, 개발자가 수정할 때 자신이 빠지면 400 `MEMBER_REQUIRED` |
| 관리자 권한 | 멤버가 아니어도 모든 개발 앱을 보고 수정·삭제·등록. 개발자 페이지도 접근 가능 |
| 개발자 수정 가능 필드 | `displayName`, `description`, `members`, `apis`, `staticUpstream`. 서버가 `stage: 'dev'`, `enabled: true`, `access: 'members'` 강제 |
| 수용한 위험 | 같은 출처 구조상 관리자가 개발 앱을 열면 그 앱의 스크립트가 관리자 쿠키로 `/gw/api`를 호출할 수 있음. 문서에 경고 |
| 등록 후 | 개발자 페이지에서 사라지고 개발자는 레코드 수정 불가. 로컬 페어링·추가 개발은 계속 가능 |
| 개발 앱 삭제 | 개발자는 자신의 개발 앱 삭제 가능. 개발 세션도 취소 |
| 앱 ID | 생성 후 변경 불가(기존 동작 유지). URL 경로·정적 앱 빌드·페어링 설정에 고정되어 있기 때문 |
| REST 등록 | 범위 밖 |

### 6.3 동시성

- **생성:** 저장소 원자적 생성. Table은 `createEntity`(insert-only), `409` → `APP_EXISTS`/`API_EXISTS`.
  파일 저장소는 기존 쓰기 큐 안에서 존재 확인 후 기록. 여러 replica에서도 한 요청만 성공.
- **수정·삭제·등록:** ETag 낙관적 동시성.
  - 레코드마다 저장소 ETag를 둔다. Table은 엔티티 `etag`, 파일 저장소는 직렬화된 레코드의 SHA-256 앞 16자(`"…"`).
  - 단건 GET은 `ETag` 헤더, 목록·단건 JSON에는 `etag` 필드를 포함한다(저장 데이터에는 넣지 않음).
  - 기존 레코드를 바꾸는 PUT, promote, DELETE는 `If-Match` **필수**. 없으면 428 `PRECONDITION_REQUIRED`,
    불일치면 412 `RECORD_MODIFIED`. 레코드가 없는데 `If-Match`가 있으면 412.
  - 관리자 PUT으로 새 레코드를 만들 때는 `If-Match` 없이 원자적 생성 경로를 탄다.
  - 비교는 저장소가 원자적으로 수행(Table `updateEntity/deleteEntity`의 `etag` 옵션). 캐시는 빠른 실패용.
  - 화면: 412면 "다른 사용자가 먼저 변경했습니다. 최신 내용을 불러왔습니다." 표시 후 해당 레코드를 다시 불러와 폼을 갱신.

### 6.4 HTTP 표면 (모두 쿠키 세션, 상태 변경은 같은 출처만)

| 경로 | 메서드 | 권한 | 동작 |
|---|---|---|---|
| `/gw/dev`, `/gw/dev.js` | GET | `isDeveloper` | 개발자 페이지 |
| `/gw/api/dev/apps` | GET | `isDeveloper` | 관리자: 모든 개발 앱, 개발자: 자신의 개발 앱 |
| `/gw/api/dev/apps` | POST | `isDeveloper` | 개발 앱 생성. 이미 있음(운영·개발) 409 `APP_EXISTS` |
| `/gw/api/dev/apps/{app}` | GET, PUT, DELETE | `canManageDevApp` | 없거나 권한 없음 → 404(존재 여부 숨김). PUT·DELETE `If-Match` 필수 |
| `/gw/api/dev/apis` | GET | `isDeveloper` | 카탈로그 이름 목록 `[{ name }]`만 |
| `/gw/api/apps/{app}/promote` | POST | `isAdmin` | 본문 `{ access, members?, enabled? }`, `If-Match` 필수. 운영이면 409 `ALREADY_LIVE` |
| `/gw/api/apps/{app}`, `/gw/api/apis/{name}` | PUT, DELETE | `isAdmin` | 기존 레코드면 `If-Match` 필수. 앱 PUT은 기존 `stage` 유지(본문 `stage` 무시), 새 앱은 `'live'` |

`/gw/api/dev/*`는 개발자 페이지가 쓰는 내부 API이며, 예정된 별도 등록 페이지도 재사용할 수 있다.

### 6.5 화면

- 상단 바: `isDeveloper`면 "개발자" 링크(`/gw/dev`), `isAdmin`이면 기존 "관리자" 링크.
- 개발자 페이지: 관리자 앱 표와 같은 열, "앱 추가", 행 편집. 탭·API 카탈로그·개발 세션 패널 없음.
  편집 폼에서 `enabled`·`access`는 숨김. API 선택지는 `/gw/api/dev/apis`.
- 관리자 페이지: 탭 `앱` | `앱(개발)` | `API 카탈로그`. `앱`은 `stage: 'live'`만, `앱(개발)`은 `'dev'`만.
  개발 탭 행 버튼 "편집", "등록". "등록"은 대화상자에서 접근 권한(`모든 로그인 사용자`/`지정 멤버만`)을 고른 뒤 promote.

## 7. 테스트

`node --test`(기존). 저장소 동시성은 가짜 Table client(`createEntity` 409, `updateEntity` 412)와 실제 파일 저장소로 검증.
