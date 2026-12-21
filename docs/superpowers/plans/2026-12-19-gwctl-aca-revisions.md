# gwctl STAGE/PROD 리비전 교환 Implementation Plan

> 후속 작업: [최초 ACA 자동 준비와 웹 우선 동기화](2026-12-21-gwctl-auto-prepare-sync.md). 이 문서의 기존 수동 준비 절차는 자동 모드를 끈 환경에 유지한다.

### 2026-12-20 · [관리 리비전 비활성화](../specs/2026-12-19-gwctl-aca-revisions-design.md#관리-리비전-비활성화)

**연동 계약:** `DEPLOYMENT_CLEANUP_APPS`는 관리 허용 목록의 부분집합이며 기본은 빈 목록이다. `gateway/src/admin.mjs`의 Web 관리자 `POST /gw/api/apps/{app}/deactivate`는 `If-Match`, `{ revisions: string[] }`를 받고 `gateway/src/deployments.mjs`의 `transition`으로 202 작업을 발행한다. `operation=deactivate`, `generation`, `appEtag`, `targetsJson`(확인한 이름 배열), `requesterOid`, `requesterAdmin=true`를 저장한다. 자동 요청은 `operation=cleanup`으로 구분하고 사용자 지정 대상은 받지 않는다.

**검증 경계:** `gateway-worker/job.mjs`의 목록 행에 `protectedReason`, `eligibleAt`(UTC), `canDeactivate`를 제공한다. `gateway/public/admin.js`는 최신 정상 목록에서만 확인한 대상을 보낸다. `gateway/index.mjs`의 기존 주기와 `reconcile`에서 앱별 중복을 막고 접수한다. `infra/apps-group.bicep`의 기존 권한을 일괄 확대하지 않는다. 각 단계는 아래 실패 사례를 먼저 해당 패키지 테스트에 추가한 뒤 구현하고 `npm --prefix gateway test`, `npm --prefix gateway-worker test`, `npm --prefix gateway run lint`, `node --test infra/tests/deployment-infra.test.mjs`로 검증한다.

- [x] 첫 배포 중 삭제 및 설정 저장과 삭제 접수 경합을 보완했다.
- [x] Worker의 보호 판정과 세대별 시각 기록을 구현했다. 24시간 경계, 역할 복귀, 최초 관측, Bootstrap, 최신·직전·0% 지정 대상을 검증했다.
- [x] 관리자 개별·일괄 요청과 Worker를 연결했다. 권한·잠금·재전달·부분 성공·대상 교체·비활성 확인·감사 이력을 대역으로 검증했다.
- [x] 성공한 전환 후 재평가와 일일 정리를 별도 작업으로 연결하고 중복 실행과 작업 충돌을 검증했다.
- [x] 관리자·개발자 목록에 보호 사유와 정리 가능 시각, 비활성 접기를 표시했다. 로컬 Playwright와 모의 API로 확인했다.
- [x] 앱별 권한과 기본 차단 설정, 운영 매뉴얼·변경 목록을 갱신하고 Gateway·Worker 테스트, 린트와 인프라 검사를 실행했다.
- [x] 격리 Azure의 두 앱 중 한 앱에만 비활성화 권한을 부여했다. 로컬 Gateway 배포 서비스와 실제 Table·Queue·수동 실행 Worker Job에서 개별 1개, 일괄 2개, 자동 2개(최초 비보호 관측을 25시간 전으로 조정한 대상과 Bootstrap)의 비활성을 확인했다. 최근 대상·PROD·STAGE·직전 PROD와 미선택 앱은 유지됐다. Web 로그인, 이벤트 트리거와 실제 24시간 경과는 이 시험의 범위가 아니다.
- [x] 별도 승인한 앱에 한해 운영 적용했다. 실제 이벤트 기반 Worker의 초기 리비전 자동 비활성화와 관리자 Web 개별 비활성화, PROD·STAGE 보존을 확인했다.
- [x] 보호된 PROD·STAGE 기동 중 다른 대상의 정리가 차단되는 문제를 로컬에서 재현·수정했다. 운영 일괄 재시도에서 대상 1개 비활성화와 두 역할 유지를 확인했다. 기동과의 동시 발생은 로컬에서만 검증했다.
- [x] [배포 절차](../../../manual/app-deployment-guide.md)에 기존 삭제·재활성화 할당 조회를 추가했다. 앱 그룹 구독 범위 what-if에서 기존 역할 정의·할당이 모두 NoChange였다. 실제 재배포는 하지 않았다.

### 2026-12-20 최종 리뷰 후속 과제 (운영 검증본에 미반영)

- [ ] **높음 — 설정 저장과 삭제:** `gateway/src/deployments.mjs`에서 설정 쓰기가 5분을 넘어도 삭제가 예약을 인수하지 않도록 한다. 중단된 프로세스의 예약 복구와 느린 쓰기 경합을 두 인스턴스로 검증한다.
- [ ] **높음 — 비활성화 미확정:** `gateway-worker/job.mjs`가 `DEACTIVATION_PENDING`을 실패로 종료하면 다음 자동 작업이 같은 대상을 다시 요청할 수 있다. 운영자 확인 전 재접수를 막고 다음 정리 주기까지 ARM 요청이 한 번인지 검증한다.
- [ ] **중간 — 세션 취소:** `gateway/src/admin.mjs`에서 관리 앱 삭제 접수가 409·412로 거절될 때 개발 세션이 유지되도록 하고, 성공 시에는 접근 차단을 보장한다.
- [ ] **중간 — 정리 시각:** `gateway-worker/job.mjs`에서 `stale` 복구 시 최초 비보호 시각이 초기화되어 정리가 지연된다. 동일 세대·대상과 보호 이력을 신뢰할 수 있는 경우에만 시각을 유지하도록 검토한다.
- [ ] **낮음 — 배포 예시:** `manual/app-deployment-guide.md`의 플랫폼·Gateway 예시에 `deploymentCleanupApps` 전달을 추가한다. 현재는 재배포 시 기존 정리 허용 목록을 양쪽에 명시해야 한다.
- [ ] **낮음 — Bicep 중복:** `infra/gateway.bicep`과 `infra/deployment-platform.bicep`의 정리 허용 목록 부분집합 검증을 공통화할지 검토한다.

### 2026-12-20 · [인수 후 보완](../specs/2026-12-19-gwctl-aca-revisions-design.md#인수-후-보완-변경-작업-우선)

- [x] `gateway/src/deployments.test.mjs`에서 갱신 중 승인과 업로드 완료, 변경 간 409를 재현했다. `deployments.mjs`에서 갱신 취소와 잠금 인계를 한 트랜잭션으로 처리하고 `gateway-worker/job.mjs`에서 선점된 갱신의 결과를 폐기한다.
- [x] `gateway-worker/test/job.test.mjs`에서 지연 삭제·재전달·시간 초과와 동명 대상 교체를 확인했다. `npm --prefix gateway-worker test`로 DELETE 1회와 등록 보존을 검증했다.
- [x] `npm --prefix gateway test`, `npm --prefix gateway run lint`와 로컬 Playwright로 검증했다. 실제 Gateway와 모의 배포 서비스에서 관리자·개발자 목록, 명시적 갱신, 늦은 응답 무시, 갱신 중 롤백 실패 안내와 승인 성공, 삭제 보류·지연 성공을 확인했다.
- [x] 격리 Azure Table에서 갱신 중 승인·롤백 접수와 변경 간 충돌을 확인했다. Playwright와 로컬 Gateway·Worker에서 실제 Table 임시 행 기록 중 삭제를 접수해 이전 목록 보존, 단일 ACA DELETE, 부재 확인 후 등록 정리와 재전달을 검증했다. Web 세션과 큐 전달은 대역이며 승인·롤백의 실제 트래픽 전환은 이번에 반복하지 않았다.

### 2026-12-20 · ACA 조건부 쓰기 대신 단일 작성자와 태그

- [x] `infra/scripts/prepare-managed-app.ps1`과 인프라 테스트에서 동명 보호, 세대 태그 생성, Gateway·Worker 양쪽 기본 차단을 검증한다.
- [x] `gateway-worker/preflight.mjs`에 폐기 전용 앱의 레이블·태그 왕복 검사를 구현하고 대역으로 검증한다. `azure.mjs`는 ETag 없는 정상 응답과 쓰기 직전 상태 변경을 구분한다.
- [x] `worker.mjs`, `job.mjs`, `operator.mjs`에서 세대 교체·트래픽 변경·응답 유실·삭제 재시도를 차단하고 `npm --prefix gateway-worker test`로 확인한다.
- [x] [운영 규칙 기반 단일 작성자](../../adr/0001-managed-aca-single-writer.md)를 선택하고 엄격한 방식으로의 전환 기준을 기록한다.
- [x] 격리 Azure에서 태그 왕복, 실제 배포·승인·교환 롤백·새 STAGE 보존 롤백, 역할 분리, 통합 삭제를 확인했다. 별도 폐기용 ACA의 일반 태그를 변경하고 로컬 Worker가 실제 ARM 상태를 재조회해 오래된 스냅샷의 쓰기를 거부하는지 확인했다. 서버 측 원자적 쓰기 보장을 뜻하지 않는다.
- [x] 시험 운영 정책 합의 후 환경별 담당자와 자동화 제외 근거를 기록하고 별도 승인으로 대상 앱만 활성화했다.
- [x] 시험 운영 첫 STAGE 배포와 승인 후 PROD 전환을 확인했다. 최초 승인 후 두 역할이 같은 리비전을 참조하고 개발 멤버가 유지되며 실제 PROD 트래픽은 100%다.
- [x] 두 번째 승인 후 경로 검증 실패와 자동 복원을 확인했다. 이전 PROD가 STAGE로 이동할 때 첫 HTML 시간 초과에 한해 한 번 재요청하고 신규 관리 리비전의 기본 복제본 범위를 1~2로 변경했다.
- [x] 재승인 성공과 다음 신규 리비전의 1~2 설정을 확인했다. 기존 템플릿이 이미 1~2여서 0~10 변환 자체는 회귀 테스트로 확인했다. 관리자 승인 후 롤백하여 직전 PROD와 신규 STAGE를 복원했다.
- [x] 시험 운영 종료 시 [단일 작성자 정책을 재검토](../../../manual/gateway-worker-guide.md#단일-작성자-운영-규칙)했다. Worker 단독 변경 규칙을 유지하고 직접 쓰기 재발 시 재검토한다.
- [x] 첫 배포 확정 전 관리 앱 삭제가 `release` 부재로 등록만 삭제하지 않도록 차단했다.
- [x] 관리 앱 설정 저장과 삭제 접수를 직렬화하고 잠금 획득 후 등록 ETag를 재확인한다.

### 추가 작업: 운영자 준비 및 접수 진단

- [x] `infra/tests`에서 Azure CLI 대역으로 읽기 전용·동명 보호·환경 불일치·생성 조건·트래픽 검사를 먼저 재현한다. `infra/scripts/prepare-managed-app.ps1`에 `-EnvFile -App -Image`와 명시적 적용 및 생성 조건 확인을 구현하고 `node --test infra/tests/*.test.mjs`로 확인한다.
- [x] `gateway/src/management-api.test.mjs`와 `gateway-cli/deployment.test.mjs`에서 비멤버 404, 개발 멤버 503 `ACA_PRECONDITIONS_UNVERIFIED` 및 409 `APP_NOT_AUTHORIZED`를 구분한다. `config.mjs` → `deployment-azure.mjs` → `deployment-api.mjs`와 CLI `client.mjs`를 연결하고 양쪽 `npm test`로 확인한다.
- [x] 운영자·CLI 매뉴얼과 인덱스를 맞춘다. Azure 실환경 인수와 활성화는 별도 작업이다.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `gwctl apps deploy`로 STAGE만 갱신하고 관리자 승인·복구 후에도 개발 앱과 ACA 전체 리비전 목록을 유지한다.

**Architecture:** Gateway는 개발·운영 투영과 접근 정책을 분리하고 작업 의도를 저장한다. Worker만 고정 ACA의 리비전·레이블·트래픽을 변경한다. 운영 전환 이력과 ACA 관측 목록을 분리한다.

**Tech Stack:** Node.js ESM, `node:test`, Azure Table/Queue, ACR Task, ACA Multiple, Bicep, 기존 Gateway HTML/JS.

**Spec:** [설계 명세](../specs/2026-12-19-gwctl-aca-revisions-design.md) · 2026-12-19 · 로컬 구현, Azure 인수 전

**전환 상태:** Worker는 사전 준비된 ACA만 사용한다. `infra/bootstrap`, `preflight.mjs`, `operator.mjs`의 이관·정리, 요청 임대 배출, 전환 이력 기반 복구·조건부 재활성화를 로컬 구현했다. 아래 체크리스트는 실제 인수 완료 기준이다. 운영 전 [기존 설치 이관](../../../manual/gateway-worker-guide.md#기존-설치-이관)과 1b 검증이 필요하다.

## Global Constraints

- Gateway와 Worker 양쪽의 `DEPLOYMENT_MANAGED_APPS`에 명시한 앱만 활성화한다. 빈 목록 또는 `DEPLOYMENT_ACA_TAGS_VERIFIED`·`DEPLOYMENT_SINGLE_WRITER_VERIFIED` 중 하나라도 미검증 시 자동 배포를 차단한다. 기존 서비스와 직접 등록 앱은 유지하지만 이전 후보 생성 경로로 복귀하지 않는다.
- 내부 ingress, `prod`/`stage`, 명시적 리비전명, 운영 100%. `latestRevision`이나 외부 공개로 우회하지 않는다.
- 관리형 앱의 개발·운영 권한은 독립적이다. CLI에 관리자 권한이나 ARM 자격 증명을 추가하지 않는다.
- 명령은 저장소 루트 기준이다. 각 단계에서 지정한 테스트를 먼저 추가하고 같은 명령으로 실패 원인과 구현 후 통과를 확인한 뒤 해당 파일만 커밋한다.

## Review Focus

1. 동명 앱 재생성 후 이전 큐 메시지는 새 ACA를 건드리지 않는다(2, 7).
2. 최초 승인 전 두 번 배포해도 운영 경로가 열리지 않는다(3, 4).
3. 이전 탭에서 누른 승인은 새 STAGE를 게시하지 않는다(5).
4. 새 후보가 있어도 롤백은 직전 운영본을 사용한다(5).
5. 두 번째 페이지 실패는 정상 빈 목록이나 부분 성공으로 보이지 않는다(6).

---

### 1a. 모든 신규 앱의 리소스 그룹 선택

**파일:** `infra/.env.example`, `infra/{deployment,deployment-platform,apps-group,gateway,app}.bicep`, `gateway/src/{config,developer}.mjs`, `gateway-worker/azure.mjs`, `infra/{README,SETUP-GUIDE}.md`, `gateway-worker/test/azure.test.mjs`, `gateway/src/developer.test.mjs`.

- [ ] `node --test gateway-worker/test/azure.test.mjs gateway/src/developer.test.mjs`에 전용 그룹 지정, 누락·빈 값·공백의 공통 그룹 대체, 잘못된 이름·타 구독·기존 매핑 불일치 거부 사례를 추가하고 현재 `test-app-rg` 고정 조건의 실패를 확인한다.
- [ ] 환경별 `.env`의 `APPS_RESOURCE_GROUP?.trim() || RESOURCE_GROUP?.trim()`을 배포 입력 `appsResourceGroupName`으로 전달한다. 이름만 허용한다. 공통 그룹이 선택되면 기존 그룹을 재사용하고 별도 그룹은 없을 때만 준비한다. 환경 식별용 `RESOURCE_GROUP`은 변경하지 않는다.
- [x] `apps-group.bicep`에서 선택한 그룹의 전체 ARM ID를 `DEPLOYMENT_APPS_RESOURCE_GROUP_ID`와 고정 ACA 대상 및 RBAC에 일관되게 적용한다. 요청 본문에서 대상을 받지 않는다.
- [ ] 직접 배포 `app.config.json`과 배포 명령도 앱 대상 그룹을 사용하되 ACA 환경·ACR·pull ID의 원본 그룹은 보존한다. 두 설정의 Bicep `what-if`에서 앱·역할 대상과 플랫폼 불변을 확인한다. 위 테스트 통과 후 커밋한다.

### 1b. 비운영 검증과 중단 기준

**대상:** [선행 연구](../../research/aca-fixed-app-name-revision-rollout.md), `gateway-worker/azure.mjs`, `infra/deployment-platform.bicep`, `infra/apps-group.bicep`.

- [ ] [환경 선택 규칙](../../../infra/environments/README.md)에 따라 테넌트·구독·그룹을 대조한다. 운영과 분리된 폐기 가능 앱, 실제 Worker ID와 사용할 ARM API 버전을 기록한다.
- [ ] REV-01~03의 생성 충돌·오래된 쓰기·외부 작성자 시험을 템플릿, ingress, 활성화, 삭제에 적용한다. 조건부 변경이 보장되지 않는 작업은 검증된 단독 작성자 및 긴급 인계 절차 없이는 불허한다.
- [ ] 동일 ACA에 서로 다른 본문 A/B를 배포한다. Gateway 네트워크에서 앱·리비전·레이블 주소의 TLS와 응답을 검사한다. `A:100/prod, B:0/stage`에서 역전·복귀하고 두 주소와 ARM 상태가 일치하는지 확인한다. 첫 승인 시 단일 레이블과 실패·비활성 포함 목록 조회도 시험한다.
- [ ] 하나라도 실패하면 **여기서 중단**한다. 결과·복구는 환경별 `deployments.md`에, 공통 조건과 Update ID만 `infra/CHANGELOG.md`에 기록한다. 검증되지 않은 기능 플래그로 대체하지 않는다.

### 2. 앱 행과 두 투영

**파일:** `gateway/src/registry/{validate,registry,file-store,table-store}.mjs`, 신규 `gateway/src/registry/release.mjs`, `gateway/src/{developer,management-policy,dev-sessions}.mjs`.

- [ ] `gateway/src/registry/registry.test.mjs`, `gateway/src/developer.test.mjs`에 `assert.equal(projectApp(published, 'stage').stage, 'dev')`, `assert.equal(projectApp(unpublished, 'prod'), null)`과 개발 멤버 변경 후 운영 데이터 불변, 임의 `release` 입력 거부, 기존 행 왕복을 추가한다.
- [ ] `node --test gateway/src/registry/*.test.mjs gateway/src/developer.test.mjs`에서 투영 부재를 확인한다.
- [ ] `projectApp(row, slot: 'stage'|'prod'): App|null`을 구현한다. `release` v1에 `generation`, `resourceId`, `state`, `stageRevision`, `prodRevision`, `lastTransitionId`, `development`를 보존한다. 최초 미배포 대상은 null이다. 개발 설정 버전과 행 ETag를 구분하며 내부 필드는 응답에서 제외한다.
- [ ] 개발 목록·설정·멤버·페어링·위임 정책이 개발 투영을 사용하도록 한다. 관리형 주소와 소유 필드 수정은 차단한다. 두 저장소의 조건부 쓰기 후에도 세대가 유지되어야 한다.
- [ ] 같은 테스트와 `node --test gateway/src/{management-api,dev-sessions}.test.mjs` 통과 후 커밋한다.

### 3. 같은 호스트의 `-stage` 별칭과 미리보기

**파일:** `gateway/src/{server,proxy,developer,registry/validate,registry/registry}.mjs`, `gateway/public/admin.js`, `gateway/src/{server,proxy,developer}.test.mjs`, `apps/{starter-template,starter-openai}/vite.config.ts` 및 각 `src/gateway/client.ts`.

- [ ] `/app/orders/` 첫 승인 전 404, `/app/orders-stage/` 개발 멤버 200·운영 전용 사용자 403, 전환 중 503을 검증한다. 기존 동명 앱 충돌, 최대 길이 ID, 중복 접미사, 로그인 복귀, API 허용 목록 차이, 두 인스턴스 캐시와 장기 요청을 포함한다.
- [ ] `node --test gateway/src/{server,proxy,developer}.test.mjs`로 현재 별칭 미지원과 미리보기 링크 불일치를 확인한다.
- [ ] `parseAppPath`에서 공개 경로를 보존하고 `resolveSlot(publicName, registry): Promise<{app, slot, prefix}|null>`로 등록된 별칭만 원래 앱과 연결한다. 등록·이관 시 별칭을 예약한다. 인증·앱 조회는 원래 ID와 역할로, 로그인 복귀·forwarded prefix·API rewrite·캐시는 공개 경로로 처리한다.
- [ ] `gateway/public/admin.js`의 기존 개발 앱 Preview 링크를 관리형 앱에 한해 `/app/${encodeURIComponent(key)}-stage/`로 지정한다. 미배포 시 비활성화하고 운영 홈·미전환 앱 링크는 유지한다.
- [ ] 두 스타터의 지침을 읽고 Vite 자산·동적 import·클라이언트 라우터·API base가 현재 요청의 `/app/{공개 이름}/`를 사용하도록 한다. 동일 digest로 두 경로의 깊은 링크를 새로고침해 자산 및 API 요청이 상대 역할로 넘어가지 않는지 확인한다. 기존 고정 경로 빌드는 이관을 차단한다.
- [ ] 관리형 요청마다 권위 행에서 역할·상태·접근을 검사한다. 요청 시작부터 응답 종료까지 강제 제한을 두고 Worker와 동일한 상한을 사용한다. 차단 확인 후 상한을 기다리기 전에는 ingress를 변경하지 않는다.
- [ ] `node --test gateway/src/{server,developer,proxy}.test.mjs` 및 두 스타터의 경로 계약 테스트 통과 후 커밋한다.

### 4. STAGE 전용 배포와 CLI 결과

**파일:** `gateway/src/{deployments,deployment-api,deployment-azure}.mjs`, `gateway-worker/{job,worker,azure}.mjs`, `gateway-cli/deployment.mjs`, `infra/{deployment,deployment-platform}.bicep`.

- [ ] `gateway-worker/test/{job,worker,azure}.test.mjs`에서 A→B 미게시 배포의 `assert.equal(defaultRevision, 'A')`, `assert.equal(stageRevision, 'B')`를 검사한다. 동명 충돌·구세대·검사 실패·큐 재전달 시 운영 쓰기 0건을 확인한다. `gateway-cli/deployment.test.mjs`에는 승인 후 재배포와 미리보기 URL 표시 사례를 넣는다.
- [ ] `node --test gateway-worker/test/*.test.mjs gateway-cli/deployment.test.mjs gateway/src/deployments.test.mjs`에서 새 계약 실패를 확인한다.
- [x] `runDeployment`는 저장된 작업 종류·행위자·앱 ETag·대상 ARM ID를 확인한다. 알 수 없는 작업은 거부하고 Gateway만 고정 Task에 빌드를 제출한다.
- [ ] `deploy`는 배포 ID에서 안정적인 리비전 접미사를 만들고 digest와 설정 버전을 저장한다. 이전 가중치를 고정해 후보를 검사한 뒤 `stage`만 갱신한다. 첫 생성은 초기본을 고정한다. 원격 쓰기 전 의도를 저장하고 재개 시 이름·digest·실제 상태가 모두 맞아야 성공 처리한다.
- [x] 관리형 성공 결과에 `previewUrl: '/app/orders-stage/'` 형식의 경로를 추가한다. `appPath`는 게시된 앱의 운영 경로다.
- [x] 허용 목록 밖의 앱과 폐기된 작업이 자동으로 배포되지 않음을 확인한다.

### 5. 관리자 승인·롤백

**파일:** `gateway/src/{admin,admin-page,deployments}.mjs`, `gateway/public/admin.js`, `gateway-worker/{release,azure,job}.mjs`, `gateway/src/admin.test.mjs`, 신규 `gateway-worker/test/release.test.mjs`.

- [ ] 첫 승인 A, 승인 B, 배포 C, 롤백 순서로 `assert.deepEqual([prod, stage], ['A', 'C'])`를 검증한다. C가 없을 때는 `['A', 'B']`다. 오래된 승인, 권한 회수, 응답 유실, 설정 충돌, 검사 실패와 복원 중 외부 변경을 추가한다.
- [ ] `node --test gateway/src/admin.test.mjs gateway-worker/test/release.test.mjs`로 기존 `ALREADY_LIVE` 및 전환 부재를 확인한다.
- [ ] 관리자 앱 행에 **[승인] [롤백]** 버튼을 나란히 렌더링한다. 최초 승인 후에도 유지하고 유효한 변경 후보 또는 직전 운영본 부재 시 해당 버튼만 비활성화한다. 진행 중·상태 불일치 시 둘 다 잠근다. 확인창에 현재/대상 리비전과 STAGE 영향을 표시한다. DOM 테스트로 취소 시 요청 0건, 확인 시 해당 작업 1건, 완료 후 목록 갱신과 개발자 화면 버튼 부재를 검증한다.
- [ ] 관리형 `POST /gw/api/apps/{app}/promote`와 `/rollback`에서 `If-Match`, `revision`, `digest`, `configVersion`을 대조한다. 최초 공개 정책은 명시 입력한다. 관리자 화면에 전후 대상과 접근 범위를 표시하고 202 작업 ID로 `GET /gw/api/apps/{app}/operations/{id}`를 조회한다.
- [ ] `runDeployment`의 `promote`/`rollback`은 앱 잠금 아래 대상과 ETag를 재검사한다. 승인 시 이전 PROD와 교환하고 최초만 STAGE가 PROD를 참조한다. 복구는 직전 성공 전환에서 이전 설정과 대상을 읽어 재활성화·검사한다. 별도 STAGE는 보존한다.
- [ ] 차단·배출 → ingress 교환 → 재조회·검사 → ETag로 게시 스냅샷과 전환 ID 확정 순으로 진행한다. 전환 ID가 가리키는 불변 기록만 복구 근거로 쓴다. 결과 불명은 `needsOperator`, 안전한 실패만 조건부 복원한다.
- [ ] 같은 테스트에서 실패 후 재개해도 전환 이력이 한 번만 확정되는지 확인하고 커밋한다.

### 6. 개발 중인 앱의 전체 리비전 목록

**파일:** `gateway-worker/{azure,release,job}.mjs`, `gateway/src/{deployment-api,deployments,management-policy,developer-page}.mjs`, `gateway/public/{admin.js,gateway.css}`, `gateway-worker/test/azure.test.mjs`, `gateway/src/{deployments,developer}.test.mjs`.

- [ ] 두 페이지에 활성·비활성·실패·레이블 없음·0 replica를 분산한다. `assert.equal(snapshot.items.length, 5)`, `assert.deepEqual(afterPageError.items, snapshot.items)`와 비멤버 404, 최초 빈 상태, 승인 후 목록 유지 및 새로고침을 검증한다.
- [ ] `node --test gateway-worker/test/azure.test.mjs gateway/src/{deployments,developer}.test.mjs`로 조회 부재를 확인한다.
- [ ] `readRevisionSnapshot(resourceId, generation): Promise<{observedAt, items}>`은 비활성 포함 전체 페이지를 순회한다. 전후 ingress와 세대가 일치해야 새 스냅샷을 공개한다. Table 행 한도를 피하도록 항목별 저장 후 완성본 포인터만 교체한다.
- [x] 작업 종료 및 `POST /gw/api/dev/apps/{app}/revisions/refresh`(202, 중복 병합)에서 수집한다. `GET /gw/api/dev/apps/{app}/revisions`는 권한 확인 후 `observedAt`, `status`, `items`만 반환한다. 실패하면 이전본을 `stale`, 이전본도 없으면 `error`로 구분한다.
- [x] 앱별 펼치기·새로고침과 제한된 상태 조회를 추가한다. 명세의 모든 열을 생성 역순·이름순으로 표시하고 실제 역할 불일치와 마지막 관측 시각을 알린다. 접으면 조회를 중단한다. 개발자 화면에 변경 버튼을 추가하지 않는다.
- [ ] 같은 테스트 및 브라우저에서 승인 직후와 새 배포 후 역할·가중치·행 수를 ACA 원본과 대조한 뒤 커밋한다.

### 7. 삭제·이관·단계적 인수

**파일:** `gateway/src/{admin,developer,dev-sessions}.mjs`, `gateway-worker/{release,job,azure}.mjs`, `gateway/public/admin.js`, `gateway/src/admin.test.mjs`, `gateway-worker/test/release.test.mjs`, `manual/{gateway-management-cli,app-deployment-guide,registry-app-api-registration-guide}.md`, `gateway/README.md`, `docs/README.md`.

- [ ] `assert.equal(oldGenerationWrites, 0)`과 삭제 재시도, 개발자 삭제 거부, 역할·직전본 보호, 기존 live/dev 이관 실패 시 이전 주소 유지 사례를 추가한다.
- [ ] `node --test gateway/src/admin.test.mjs gateway-worker/test/release.test.mjs`로 기존 삭제·이관 동작과의 차이를 확인한다.
- [ ] `delete`는 관리자 확인 후 양쪽 차단·세션 폐기·작업 배출·소유 확인·ACA 삭제 확인·관련 저장 행 정리 순으로 재개 가능하게 만든다. 감사 기록과 폐기 세대를 보존한다. 정리 작업은 초기 고정본·두 역할·직전본·진행 대상과 관련 이미지를 제외한다.
- [ ] `migrate`는 접수를 중지하고 기존 digest·설정·멤버를 검증한다. 개발 멤버 미정이면 중단한다. 새 ACA를 검증한 후 한 번만 조건부 연결한다. 전환 전 행과 `gwc-…`를 보존하고 실패 시 이전 행 복원과 신규 리비전 롤백을 별도로 연습한다.
- [ ] `npm --prefix gateway test && npm --prefix gateway run lint && npm --prefix gateway-worker test && npm --prefix gateway-cli test`와 `node --test infra/tests/*.test.mjs`가 모두 통과해야 한다.
- [ ] 비운영 한 앱에서 명세 전이표·다중 Gateway 차단·전체 목록·삭제 후 동명 재생성을 검증한다. 운영 확대는 별도 승인으로 남긴다. 매뉴얼·인덱스와 환경별 이력을 실제 결과에 맞춰 갱신하고 커밋한다.
