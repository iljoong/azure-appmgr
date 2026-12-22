# gwctl 자동 준비와 웹 우선 동기화 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 개발 앱 멤버가 `gwctl apps deploy` 한 번으로 최신 웹 설정을 반영하고 최초 STAGE까지 배포한다.

**Architecture:** Gateway는 기존 앱 버전과 배포 잠금을 유지하고 Worker만 전용 그룹에 ACA를 생성한다. CLI는 HEAD 소스 중 웹 관리 필드만 동기화하고 동일 버전으로 접수를 요청한다.

**Tech Stack:** Node.js ESM, node:test, tar-stream, Azure Table, ARM, Bicep.

## 2026-12-22 후속: 자동 준비 앱의 관리자 삭제

1. Gateway: 명시 앱의 기존 방식과 자동 앱의 선택적 삭제 허용을 구분한다. 관리자 화면과 DELETE 접수에서 같은 기준을 사용하고 확인·권한·버전 거절을 검증한다.
2. Worker: 자동 앱 삭제를 별도 검증하고 부재 확인·재전달·세대별 준비 기록 처리와 동명 재배포를 검증한다. 정리·재활성화는 확대하지 않는다.
3. 인프라: `deploymentAutoDelete=false`를 기본으로 양쪽에 전달한다. 전용 그룹·자동 준비·두 검증 조건을 강제하고 별도 역할 범위와 단일 작업을 컴파일 결과에서 검사한다.
4. [운영 절차](../../../manual/gateway-worker-guide.md#관리-앱-삭제와-복구)에 따라 비운영 폐기용 앱으로 삭제·동명 재배포 및 기존 앱 보존 확인 후 운영에 적용한다. 실제 앱 삭제는 별도 확인한다.

**Spec:** [자동 준비·동기화 명세](../specs/2026-12-21-gwctl-auto-prepare-sync-design.md)

## 2026-12-22 후속: 전체 관리 앱 수동 비활성화

1. Gateway: 관리자 화면·접수·작업 생성의 수동 허용 조건을 일치시키고 자동 스케줄은 기존 정리 목록에 한정한다.
2. Worker: 수동 요청과 시스템 정리를 분리하고 세대·소유권·보호 조건 검증 및 불명확한 결과의 보류를 유지한다.
3. 인프라: `deploymentManualDeactivate` 생략 시 양쪽에서 자동 준비 설정을 따른다. 전용 그룹과 검증 조건을 강제하고 비활성화 단일 작업 역할을 별도로 할당한다.
4. 비운영 인수: 정리 목록이 빈 상태에서 명시·자동 앱 개별/일괄 처리, 보호 대상·개발자 차단과 자동 정리 미발행을 확인한다. [적용과 철회](../../../infra/README.md#리비전-비활성화-선택)는 별도 승인한다.

## Global Constraints

자동 준비·관리자 삭제는 기본 꺼짐. 수동 비활성화는 검증된 자동 준비 환경에서 기본 켜짐. 검증 플래그 2개, OID, 앱 ETag, 단일 작성자, 명시적 PROD 승인 유지. 전용 앱 그룹의 ACA 삭제와 리비전 비활성화는 각각 별도 승인한다. CLI의 Git 자동 커밋과 운영 환경 자동 적용은 제외한다.

## Review Focus

- API 미선택과 응답 누락을 구분한다.
- 자동 변경만 남은 작업 트리로 다시 배포할 수 있다.
- 설정 확인과 업로드 사이의 변경은 배포되지 않는다.
- 생성 응답 유실·재전달 시 PUT을 반복하지 않는다.
- 수동 대상 유실·동명 충돌은 생성 또는 인수하지 않는다.

### Task 1: 설정 버전 계약

**Files:** `gateway/src/developer.mjs`, `gateway/src/deployment-api.mjs`, `gateway/src/management-api.test.mjs`, `gateway-cli/client.mjs`

- [x] 설정 다운로드 ETag와 앱 조회 버전 일치, 수정 후 이전 버전 접수 412·시작 호출 0회, 헤더 없는 기존 요청 유지 테스트를 추가한다.
- [x] `node --test gateway\src\management-api.test.mjs`에서 버전 검사가 실패하는지 확인한다.
- [x] `get-config` 응답에 `existing.etag`를 넣고 `startDeployment(app, commit, uploadMode, etag)`의 `If-Match`를 인증 후 `current.etag`와 비교한다. 기존 `appEtag` 기록을 재사용한다.
- [x] 같은 테스트에서 버전 충돌과 기존 404·409·503·201을 확인한다.

### Task 2: 웹 우선 sync와 배포 패키지

**Files:** `gateway-cli/sync.mjs`(신규), `gateway-cli/cli.mjs`, `gateway-cli/help.mjs`, `gateway-cli/deployment.mjs`, `gateway-cli/source.mjs`, `gateway-cli/deployment.test.mjs`, `gateway-cli/gwctl.test.mjs`

- [x] `node --test gateway-cli\deployment.test.mjs gateway-cli\gwctl.test.mjs`에 `todo` 추가·빈 배열 해제·잘못된 응답·로컬 키 보존·취소·dry-run·파일 경합·구형 서버 테스트를 추가하고 새 동작이 실패함을 확인한다.
- [x] `mergeConfig(local, remote, origin)`으로 앱과 주소를 검증하고 웹 관리 필드만 병합한다. `apps sync`와 deploy에서 미리보기·확인·파일 교체를 공유한다.
- [x] `packageSource(cwd, app, origin, remote)`에서 HEAD와 작업 트리의 비관리 필드를 비교하고 다른 변경은 차단한다. 정규화된 설정 바이트와 크기를 tar에 사용한다. 확인 후 로컬 갱신과 버전 조건부 배포를 연결한다.
- [x] 같은 테스트에서 압축 해제한 설정과 로컬 파일, HEAD 불변, 반복 배포, 다른 수정 차단, 레지스트리 PATCH 부재를 확인한다.

### Task 3: 자동 접수와 관리 범위

**Files:** `gateway/src/config.mjs`, `deployment-api.mjs`, `deployment-azure.mjs`, `deployments.mjs`, `build-requests.mjs`, `registry/registry.mjs`, `server.mjs`, `developer.mjs`, `admin.mjs` (모두 `gateway/src` 기준)

- [x] `gateway/src/{config,management-api,build-requests,deployments,deployment-azure}.test.mjs`에 빈 목록 자동 모드, 비멤버, 예약명, 직접 연결, 별칭 경합, 준비 중 변경 차단과 승인 전 PROD 불변 사례를 추가해 실패를 확인한다.
- [x] `canDeploy(deployments, name)`의 환경별 대상 판정과 실제 등록·멤버 검사를 구분한다. 활성 모드의 명시 목록 밖 신규 앱만 자동 준비 대상으로 기록한다. 업로드부터 빌드까지 재검사하고 빈 목록에서도 빌드 루프를 시작한다.
- [x] 잠금 및 최신 release 기반 조회를 자동 앱에 적용한다. 준비 전 일반 앱을 관리 앱으로 오인하지 않는다. 삭제·정리 권한은 별도로 제한한다.
- [x] `npm --prefix gateway test`에서 수동 및 자동 모드, 개발·STAGE·PROD 설정 분리를 확인한다.

### Task 4: Worker 최초 생성과 복구

**Files:** `gateway-worker/{azure,job,worker}.mjs`, `gateway-worker/test/{azure,job,worker}.test.mjs`

- [x] ARM 응답 모형으로 404→생성→준비 완료, 403/5xx, 기존 수동 대상 유실, 동명 충돌, 생성 결과 유실, 큐 재전달, 실패 후 재배포 테스트를 추가한다. `npm --prefix gateway-worker test`에서 실패를 확인한다.
- [x] `createAzureCloud`에서 전용 그룹·이미지·예약명을 검증한다. `prepare-managed-app.ps1`의 초기 설정과 같은 ARM 본문으로 한 번만 PUT한다. 준비 중 응답과 완료된 대상 검증을 분리한다.
- [x] `job.mjs`에서 앱 파티션의 `bootstrap` 행에 세대·앱 ETag·대상·이미지·배포 ID·상태를 조건부 기록한다. `worker.mjs`에서 `queued` 단계에 잠금·재인가·생성·재조회 후 기존 리비전 흐름에 연결한다. 미확정은 보류하고 검증된 동일 세대만 재사용한다.
- [x] 같은 테스트로 PUT 횟수, 태그·digest·트래픽 불일치 차단, 재배포 무생성, 재등록 인수 금지를 확인한다.

### Task 5: 인프라와 운영 절차

**Files:** `infra/{deployment,deployment-platform,gateway,apps-group}.bicep`, `infra/.env.example`, `infra/tests/deployment-infra.test.mjs`, `infra/CHANGELOG.md`, `manual/{gateway-management-cli,gateway-worker-guide,app-deployment-guide}.md`, `gateway/README.md`, `gateway-worker/README.md`, `docs/README.md`

- [x] `node --test infra\tests\deployment-infra.test.mjs`에 기본 비활성, 전용 그룹 강제, 이미지 필수, 역할 범위 유지 검사를 추가해 실패를 확인한다.
- [x] `deploymentAutoPrepare`와 `deploymentReservedApps`를 Gateway·Worker에, `deploymentBootstrapImage`를 Worker에만 전달한다. pull ID 할당 및 환경 참여 권한을 대조한다. 삭제·정리 역할의 기존 ACA 범위는 유지한다.
- [x] 인프라 테스트와 `npm --prefix gateway-cli test`를 실행한다. 수동 설치 및 자동 모드 전환·중단·비용·복구·업데이트 순서와 적용 조건을 기록한다.
- [ ] 별도 승인 후 비운영 환경에서 최초 배포, 재배포, 웹 API 설정 유지, 승인·롤백을 확인한다. 그 전에는 Azure 검증 완료로 표시하지 않는다.
