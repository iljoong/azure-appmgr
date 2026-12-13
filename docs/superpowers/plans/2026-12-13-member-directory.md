# 멤버 디렉터리와 앱 멤버 UX Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 관리자 디렉터리 탭과 선택형 앱 멤버 UX를 제공하고 선택적인 Graph UPN 조회를 연결한다.

**Architecture:** 파일/Table 저장소에 단일 조건부 디렉터리 레코드를 두며 기존 레지스트리의 새 멤버 해석에 연결한다. 관리자 전용 HTTP 핸들러와 Graph 조회 모듈을 분리하고 기존 공유 앱 편집 JS에 멤버 선택을 추가한다.

**Tech Stack:** Node.js >=22.18.0, 기존 Azure Identity/Data Tables, 순수 브라우저 JavaScript·CSS. 런타임 의존성 추가 없음.

**Spec:** `docs/superpowers/specs/2026-12-13-member-directory-design.md`

**상태:** 구현됨. 설계 리뷰·최종 코드 리뷰를 완료했고, 재조회 실패 시 오래된 선택 목록 재노출과 삭제 후 포커스 복귀를 회귀 테스트로 수정했다. 실제 Graph 역할 부여·Azure 배포는 별도 운영 작업이다.

## Global Constraints

- 관리자 변경은 `Gateway.Admin` 쿠키만 허용하며 기존 동일 출처 검사와 감사 로그를 적용한다.
- OID·UPN은 대소문자를 무시해 각각 유일해야 한다. 편집 시 OID는 변경 불가하다.
- 모든 디렉터리 읽기는 저장소에서 직접 한다. 실패하면 503이며 과거 매핑으로 새 권한을 추가하지 않는다.
- `REGISTRY_MEMBER_GRAPH_ENABLED=true`일 때만 활성화하며 기본은 false이다.
- 요청은 5초에 종료하고 리디렉션을 따르지 않는다.
- Azure 배포·권한 부여와 기존 멤버 자동 이관은 수행하지 않는다.

## Review Focus

- 빈 디렉터리 저장 뒤 환경변수 초기값이 재시작 시 부활하지 않는다: Task 1.
- 두 관리자가 서로 다른 UPN에 같은 OID를 등록하는 경쟁은 하나만 성공한다: Task 2.
- 디렉터리에서 UPN이 재사용되어도 기존 앱 OID는 교체되지 않는다: Task 2.
- Graph의 다른 테넌트 토큰·다른 UPN 응답과 특수문자 경로를 거부/안전 인코딩한다: Task 3.
- 디렉터리 조회 실패·앱 전환·저장 중에도 기존 멤버 목록을 잃거나 이전 앱의 선택이 섞이지 않는다: Task 4.

## 파일 구성

저장 어댑터는 `gateway/src/registry/file-store.mjs`, `table-store.mjs`, 테스트 저장소 `gateway/src/test-store.mjs`를 확장한다. `gateway/src/member-directory.mjs`는 HTTP 계약을, `graph-members.mjs`는 외부 조회를 소유한다. `gateway/src/registry/registry.mjs`는 디렉터리 읽기·갱신과 필요한 경우의 UPN 해석을 제공한다.

`gateway/src/ui.mjs`, `admin-page.mjs`, `developer-page.mjs`, `gateway/public/admin.js`, `gateway/public/gateway.css`가 UI를 소유한다. 독립 UI 함수가 필요하면 `gateway/public/member-picker.js`로 분리하고 `gateway/src/server.mjs`에서 자산을 제공한다. 기존 `admin.js`가 개발자 페이지에도 공유되므로 관리자 전용 요소는 반드시 존재 검사한다.

### Task 1: 영속 디렉터리 저장

**Files:** Modify `gateway/src/registry/file-store.mjs`, `table-store.mjs`, `registry.mjs`, `gateway/src/test-store.mjs`; Test 기존 저장소 테스트.

**Interfaces:** 저장소 `getMemberDirectory() -> Promise<{members,etag}|undefined>`, `saveMemberDirectory({members}, etag) -> Promise<string>`; 레지스트리 `getMemberDirectory() -> Promise<{members,etag}>`, `saveMemberDirectory(members,etag) -> Promise<{members,etag}>`. 미존재 ETag는 `"empty"`.

- [x] 앱/API 변경 후 디렉터리 보존, 새 어댑터 재생성 후 복원, 빈 저장 후 seed 미복원, Table 별도 partition 제외 및 첫 생성 경쟁 테스트 작성.
- [x] `node --test src/registry/file-store.test.mjs src/registry/table-store.test.mjs`로 새 테스트 실패 확인.
- [x] 기존 파일 쓰기 큐와 Table 조건부 create/update를 사용해 인터페이스 구현. 크기 제한과 디렉터리 검증 적용.
- [x] 동일 명령 및 registry 테스트로 통과 확인.

### Task 2: 관리자 API와 앱 멤버 해석

**Files:** Create `gateway/src/member-directory.mjs`, `member-directory.test.mjs`; Modify `server.mjs`, `registry/registry.mjs`, `registry/members.mjs`, `admin.mjs`, `developer.mjs`.

**Interfaces:** `handleMemberDirectory(req,res,pathname,{caller,registry,config,lookupMember,log})`; `registry.reconcileMembers(input,existing,user) -> Promise<Member[]>`. Graph 함수는 Task 3의 조회 계약을 주입한다.

- [x] 관리자 CRUD, 개발자 UPN-only options, 일반 사용자·CSRF·개발 세션·Bearer 거부, ETag 428/412, 중복 409, 입력 400, 불변 OID 테스트 작성.
- [x] `node --test src/member-directory.test.mjs src/admin.test.mjs src/developer.test.mjs src/management-api.test.mjs`로 실패 확인.
- [x] 인증/Origin 확인 뒤 디렉터리 핸들러 라우팅. 영속 디렉터리의 신규 매핑만 앱 등록에 사용. 기존 멤버/본인은 저장소 조회 없이 유지.
- [x] 저장 직후 앱 추가 성공, 동일 OID의 UPN 변경 선택 시 중복 제거, UPN 재사용 시 기존 OID 유지, 장애 시 신규 추가 실패·기존 앱 편집 성공 및 숨겨진 멤버 보존 테스트 포함해 통과 확인. 기존 순수 함수는 유지하며 새 async wrapper를 관리자 `membersFor`·승격·PUT과 개발자 POST·PUT·PATCH에서 모두 await한다.

### Task 3: 선택적 Graph UPN 조회

**Files:** Create `gateway/src/graph-members.mjs`, `graph-members.test.mjs`; Modify `gateway/index.mjs`, `src/config.mjs`, `src/config.test.mjs`, `infra/gateway.bicep`, `gateway/.env.example`.

**Interfaces:** `createGraphMemberLookup({credential,tenantId,fetchImpl=fetch,timeoutMs=5000}) -> async (upn) => {oid,upn}`. `config.memberGraphEnabled` boolean.

- [x] UPN 조회·OID 응답, 404·401/403·응답 이상·테넌트 불일치·특수 UPN 인코딩·timeout·redirect:error 테스트 작성.
- [x] `node --test src/graph-members.test.mjs src/config.test.mjs src/member-directory.test.mjs`로 실패 확인.
- [x] 고정 Graph origin, select 제한, 토큰 tid 검사 구현. opt-in 설정과 기존 credential 연결. Bicep bool 기본 false 추가하되 실제 권한을 변경하지 않음.
- [x] 수동 OID는 Graph 없이 성공하고 OID 없는 요청은 비활성/권한 실패를 구별하는 테스트 통과 확인.

### Task 4: 관리자 탭과 앱 멤버 선택 UX

**Files:** Modify `gateway/src/admin-page.mjs`, `developer-page.mjs`, `ui.mjs`, `gateway/public/admin.js`, `gateway.css`; 필요 시 Create `gateway/public/member-picker.js`; Test 페이지 테스트와 `gateway/src/member-picker.test.mjs`.

**Interfaces:** 공유 멤버 필드 HTML과 picker `setMembers(upns)`, `getMembers() -> string[]`, 선택용 디렉터리 loader. 관리자 폼은 별도 DOM을 사용하며 기존 앱/API editor와 충돌하지 않는다.

- [x] API 카탈로그 옆 탭, 멤버 텍스트 입력 없음, `+`와 각 UPN `x` 접근성, 본인 삭제 비활성, 선택 중복 제거 및 저장 payload 테스트 작성.
- [x] 페이지/선택기 테스트 실행해 실패 확인.
- [x] 탭·수동/Graph 안내 폼·편집/삭제/412 재로드와 검색 선택 UX 구현. 디렉터리 실패는 기존 멤버를 보존하고 재시도 제공. dirty/busy/포커스 처리 통합.
- [x] 관리자·개발자 실제 DOM에서 탭 전환, 디렉터리 등록, 앱 선택·삭제·저장·재열기, 기존 UPN과 본인 보존을 검증.

### Task 5: 운영 문서와 최종 검증

**Files:** Modify `gateway/README.md`, `manual/registry-member-migration.md`, `manual/registry-app-api-registration-guide.md`, `docs/README.md`, 위 스펙·계획.

- [x] 수동 OID 확인, Graph 관리 ID `User.Read.All` 역할 설정, 새 탭, 환경변수 seed, 디렉터리 삭제와 앱 권한 차이를 문서화.
- [x] `npm test`와 `npm run lint` 실행, 필요한 실제 DOM 검증 완료.
- [x] 스펙·계획 상태와 인덱스를 구현됨으로 갱신하고 요구사항을 최종 확인. 원래 워크트리 변경을 건드리지 않음.

## 리뷰·실행

사용자의 “스펙·계획 작성, 리뷰 후 구현” 요청에 따라 독립 리뷰 후 지적을 반영하고 이 세션에서 직접 구현한다. 자동 커밋·Azure 배포는 하지 않는다.

독립 설계 리뷰 완료: 동기 순수 함수 유지·async 호출처, 파일 필드 보존, Table partition 격리와 롤백 주의, 개발자 options 선행 라우팅, 동일 OID의 UPN 변경 중복 문제를 반영했다. 저장소·API·앱 해석 테스트는 각각 분리 실행하여 실패 원인을 구분한다.
