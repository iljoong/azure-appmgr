# gwctl STAGE/PROD 리비전 교환 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `gwctl apps deploy`로 STAGE만 갱신하고 관리자 승인·복구 후에도 개발 앱과 ACA 전체 리비전 목록을 유지한다.

**Architecture:** Gateway는 개발·운영 투영과 접근 정책을 분리하고 작업 의도를 저장한다. Worker만 고정 ACA의 리비전·레이블·트래픽을 변경한다. 운영 전환 이력과 ACA 관측 목록을 분리한다.

**Tech Stack:** Node.js ESM, `node:test`, Azure Table/Queue, ACR Task, ACA Multiple, Bicep, 기존 Gateway HTML/JS.

**Spec:** [승인된 설계 명세](../specs/2026-12-19-gwctl-aca-revisions-design.md) · 2026-12-19 · 미구현

## Global Constraints

- 앱별 명시적 전환만 허용한다. 기본은 기존 후보 방식이며 미전환 앱의 승인·삭제 의미를 바꾸지 않는다.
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

### 1. 비운영 검증과 중단 기준

**대상:** [선행 연구](../../research/aca-fixed-app-name-revision-rollout.md), `gateway-worker/azure.mjs`, `infra/deployment-platform.bicep`, `infra/trusted-app-group.bicep`.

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

### 3. 호스트별 요청 격리

**파일:** `gateway/src/{server,auth,sessions,config,proxy}.mjs`, `infra/gateway.bicep`, `gateway/src/server.test.mjs`.

- [ ] 동일 `/app/orders/`에 대해 `assert.equal(prodBeforeApproval.status, 404)`, `assert.equal(stageForProdOnly.status, 403)`, `assert.equal(duringSwitch.status, 503)`을 추가한다. 위조 Host, 교차 쿠키·Origin, API 허용 목록 차이, 두 인스턴스의 캐시와 장기 요청을 포함한다.
- [ ] `node --test gateway/src/server.test.mjs`로 현재 단일 호스트 처리의 실패를 확인한다.
- [ ] `resolveSlot(host, config): 'prod'|'stage'|null`을 구현한다. `STAGE_PUBLIC_ORIGIN`에 별도 DNS·TLS·로그인 리디렉션을 등록하고 호스트 전용 쿠키와 캐시를 구분한다. 미리보기 호스트는 로그인과 앱 정적·API 경로만 허용한다.
- [ ] 관리형 요청마다 권위 행에서 역할·상태·접근을 검사한다. 요청 시작부터 응답 종료까지 강제 제한을 두고 Worker와 동일한 상한을 사용한다. 차단 확인 후 상한을 기다리기 전에는 ingress를 변경하지 않는다.
- [ ] `node --test gateway/src/{server,auth,sessions,proxy}.test.mjs` 통과 후 커밋한다.

### 4. STAGE 전용 배포와 CLI 결과

**파일:** `gateway/src/{deployments,deployment-api,deployment-azure}.mjs`, `gateway-worker/{job,worker,azure}.mjs`, 신규 `gateway-worker/release.mjs`, `gateway-cli/deployment.mjs`, `infra/{deployment,deployment-platform}.bicep`.

- [ ] `gateway-worker/test/{job,worker,azure}.test.mjs`에서 A→B 미게시 배포의 `assert.equal(defaultRevision, 'A')`, `assert.equal(stageRevision, 'B')`를 검사한다. 동명 충돌·구세대·검사 실패·큐 재전달 시 운영 쓰기 0건을 확인한다. `gateway-cli/deployment.test.mjs`에는 승인 후 재배포와 미리보기 URL 표시 사례를 넣는다.
- [ ] `node --test gateway-worker/test/*.test.mjs gateway-cli/deployment.test.mjs gateway/src/deployments.test.mjs`에서 새 계약 실패를 확인한다.
- [ ] 기존 빌드·접수·잠금은 유지하고 `runRelease(job, store, cloud): Promise<void>`로 관리형 작업만 분기한다. `job`은 저장된 ID·종류·세대·행위자·기대 버전으로 재구성한다. 대상 그룹과 승인된 전체 ARM ID를 대조하고 앱명 규칙·환경·소유·관리 ID·FQDN을 검사한다.
- [ ] `deploy`는 배포 ID에서 안정적인 리비전 접미사를 만들고 digest와 설정 버전을 저장한다. 이전 가중치를 고정해 후보를 검사한 뒤 `stage`만 갱신한다. 첫 생성은 초기본을 고정한다. 원격 쓰기 전 의도를 저장하고 재개 시 이름·digest·실제 상태가 모두 맞아야 성공 처리한다.
- [ ] 관리형 성공 결과에 `previewUrl`을 추가하고 CLI가 STAGE 링크를 명시하도록 한다. 기존 `appPath`는 운영 경로이며 미게시 앱에는 생략한다. 기존 후보 응답은 그대로 둔다.
- [ ] 같은 명령 통과 및 기존 `pilot` 회귀 없음 확인 후 커밋한다.

### 5. 관리자 승인·롤백

**파일:** `gateway/src/{admin,admin-page,deployments}.mjs`, `gateway/public/admin.js`, `gateway-worker/{release,azure,job}.mjs`, `gateway/src/admin.test.mjs`, 신규 `gateway-worker/test/release.test.mjs`.

- [ ] 첫 승인 A, 승인 B, 배포 C, 롤백 순서로 `assert.deepEqual([prod, stage], ['A', 'C'])`를 검증한다. C가 없을 때는 `['A', 'B']`다. 오래된 승인, 권한 회수, 응답 유실, 설정 충돌, 검사 실패와 복원 중 외부 변경을 추가한다.
- [ ] `node --test gateway/src/admin.test.mjs gateway-worker/test/release.test.mjs`로 기존 `ALREADY_LIVE` 및 전환 부재를 확인한다.
- [ ] 관리형 `POST /gw/api/apps/{app}/promote`와 `/rollback`에서 `If-Match`, `revision`, `digest`, `configVersion`을 대조한다. 최초 공개 정책은 명시 입력한다. 관리자 화면에 전후 대상과 접근 범위를 표시하고 202 작업 ID로 `GET /gw/api/apps/{app}/operations/{id}`를 조회한다.
- [ ] `runRelease`의 `promote`/`rollback`은 세대 잠금 아래 최신 권한과 대상을 재검사한다. 승인 시 이전 PROD와 교환하고 최초만 STAGE가 PROD를 참조한다. 복구는 직전 성공 전환에서 이전 설정과 대상을 읽어 재활성화·검사한다. 별도 STAGE는 보존한다.
- [ ] 차단·배출 → ingress 교환 → 재조회·검사 → ETag로 게시 스냅샷과 전환 ID 확정 순으로 진행한다. 전환 ID가 가리키는 불변 기록만 복구 근거로 쓴다. 결과 불명은 `needsOperator`, 안전한 실패만 조건부 복원한다.
- [ ] 같은 테스트에서 실패 후 재개해도 전환 이력이 한 번만 확정되는지 확인하고 커밋한다.

### 6. 개발 중인 앱의 전체 리비전 목록

**파일:** `gateway-worker/{azure,release,job}.mjs`, `gateway/src/{deployment-api,deployments,management-policy,developer-page}.mjs`, `gateway/public/{admin.js,gateway.css}`, `gateway-worker/test/azure.test.mjs`, `gateway/src/{deployments,developer}.test.mjs`.

- [ ] 두 페이지에 활성·비활성·실패·레이블 없음·0 replica를 분산한다. `assert.equal(snapshot.items.length, 5)`, `assert.deepEqual(afterPageError.items, snapshot.items)`와 비멤버 404, 최초 빈 상태, 승인 후 목록 유지 및 새로고침을 검증한다.
- [ ] `node --test gateway-worker/test/azure.test.mjs gateway/src/{deployments,developer}.test.mjs`로 조회 부재를 확인한다.
- [ ] `readRevisionSnapshot(resourceId, generation): Promise<{observedAt, items}>`은 비활성 포함 전체 페이지를 순회한다. 전후 ingress와 세대가 일치해야 새 스냅샷을 공개한다. Table 행 한도를 피하도록 항목별 저장 후 완성본 포인터만 교체한다.
- [ ] 작업 종료 및 `POST /gw/api/dev/apps/{app}/revisions/refresh`(202, 중복 병합)에서 수집한다. `GET /gw/api/dev/apps/{app}/revisions`는 권한 확인 후 `observedAt`, `status`, `items`만 반환한다. 실패하면 이전본을 `stale`, 이전본도 없으면 `error`로 구분한다.
- [ ] 앱별 펼치기·새로고침과 제한된 상태 조회를 추가한다. 명세의 모든 열을 생성 역순·이름순으로 표시하고 실제 역할 불일치와 마지막 관측 시각을 알린다. 접으면 조회를 중단한다. 개발자 화면에 변경 버튼을 추가하지 않는다.
- [ ] 같은 테스트 및 브라우저에서 승인 직후와 새 배포 후 역할·가중치·행 수를 ACA 원본과 대조한 뒤 커밋한다.

### 7. 삭제·이관·단계적 인수

**파일:** `gateway/src/{admin,developer,dev-sessions}.mjs`, `gateway-worker/{release,job,azure}.mjs`, `gateway/public/admin.js`, `gateway/src/admin.test.mjs`, `gateway-worker/test/release.test.mjs`, `manual/{gateway-management-cli,app-deployment-guide,registry-app-api-registration-guide}.md`, `gateway/README.md`, `docs/README.md`.

- [ ] `assert.equal(oldGenerationWrites, 0)`과 삭제 재시도, 개발자 삭제 거부, 역할·직전본 보호, 기존 live/dev 이관 실패 시 이전 주소 유지 사례를 추가한다.
- [ ] `node --test gateway/src/admin.test.mjs gateway-worker/test/release.test.mjs`로 기존 삭제·이관 동작과의 차이를 확인한다.
- [ ] `delete`는 관리자 확인 후 양쪽 차단·세션 폐기·작업 배출·소유 확인·ACA 삭제 확인·관련 저장 행 정리 순으로 재개 가능하게 만든다. 감사 기록과 폐기 세대를 보존한다. 정리 작업은 초기 고정본·두 역할·직전본·진행 대상과 관련 이미지를 제외한다.
- [ ] `migrate`는 접수를 중지하고 기존 digest·설정·멤버를 검증한다. 개발 멤버 미정이면 중단한다. 새 ACA를 검증한 후 한 번만 조건부 연결한다. 전환 전 행과 `gwc-…`를 보존하고 실패 시 이전 행 복원과 신규 리비전 롤백을 별도로 연습한다.
- [ ] `npm --prefix gateway test && npm --prefix gateway run lint && npm --prefix gateway-worker test && npm --prefix gateway-cli test`와 `node --test infra/tests/*.test.mjs`가 모두 통과해야 한다.
- [ ] 비운영 한 앱에서 명세 전이표·다중 Gateway 차단·전체 목록·삭제 후 동명 재생성을 검증한다. 운영 확대는 별도 승인으로 남긴다. 매뉴얼·인덱스와 환경별 이력을 실제 결과에 맞춰 갱신하고 커밋한다.
