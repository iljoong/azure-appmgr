# gwctl Gateway 업로드 중계 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 개발 PC가 Blob에 연결할 수 없어도 `gwctl apps deploy test-starter --upload-mode gateway`로 커밋 소스를 제출한다.

**Architecture:** Gateway는 업로드 티켓에 선택한 모드를 기록한다. 중계 모드에서는 SAS를 발급하지 않고 인증된 PUT 본문을 서버가 정한 Blob으로 스트리밍한다. 업로드와 배포 완료는 별개이며, 기존 `complete`가 Blob 크기와 ETag를 확인한 뒤에만 작업을 큐에 넣는다.

**Tech Stack:** Node.js streams, Azure Storage Blob SDK, Azure Table, `node:test`. 새 의존성 없음.

**Spec:** [개발 앱 클라우드 배포 명세](../specs/2026-12-13-gwctl-cloud-app-deployment-design.md). 이 계획은 기존 명세에서 별도 설계로 남긴 인증 업로드 중계에만 적용한다.

## Global Constraints

- 기본은 `sas`. macOS에서 사용자가 확인한 직접 업로드와 기존 CLI의 요청·응답은 그대로 유지한다. 자동 재시도나 모드 전환은 하지 않는다.
- 사용자 확인에 따라 Gateway에서 Blob에 접근할 수 있음을 전제로 한다. 개발 PC의 직접 SAS 업로드 재시험, 방화벽·권한 변경, 운영 API 활성화는 범위 밖이다.
- 기존 `test-starter` 파일럿 제한, 10분 티켓, 압축 크기 1바이트~32 MiB, 배포당 새 Blob, 현재 권한 확인, 커밋 소스만 전송하는 정책을 유지한다.

## Review Focus

| 조건 | 보장할 결과 |
|---|---|
| SAS 티켓 또는 만료 티켓을 중계 PUT에 사용 | Blob 쓰기 전에 거부 |
| 다른 요청자 또는 앱 권한 회수 | 본문을 소비하기 전에 거부 |
| 빈 본문, 과대 본문, 전송 중 연결 종료 | 완성 Blob을 게시하지 않고 큐에 넣지 않음 |
| 같은 티켓으로 동시에 두 번 PUT | 먼저 확정된 Blob을 덮어쓰지 않음 |
| 응답에 다른 호스트 URL이 있거나 서버가 리디렉션 | CLI 토큰·소스를 다른 출처로 전송하지 않음 |

### 1. Gateway: 중계 티켓 및 인증된 바이너리 PUT

**파일:** `gateway/src/{deployment-api,deployments,deployment-azure,management-policy}.mjs`, `gateway/src/{deployments,management-api}.test.mjs`.

- [ ] 먼저 `uploadMode: 'gateway'`로 접수하면 SAS 발급 호출이 0이고 `{deploymentId,expiresAt,uploadMode:'gateway'}`가 반환되는 테스트를 작성한다. 모드 생략 시 기존 응답을 검증한다.
- [ ] `PUT /gw/api/dev/apps/{app}/deployments/{deploymentId}/source`를 등록한다. 기존 쓰기 정책과 현재 앱 접근 권한, 요청자 OID, `awaitingUpload`, 만료, 중계 모드를 확인한다. Blob 이름·컨테이너·목적지 URL을 요청에서 받지 않는다.
- [ ] `application/gzip`만 받는다. 전체 본문을 메모리나 디스크에 모으지 않고 실제 바이트 수를 세어 제한한다. 명시된 길이가 상한을 넘으면 먼저 413을 반환한다. 중단·초과 시 SDK 전송을 취소하고, 완성 Blob은 `If-None-Match: *` 조건으로만 게시한다. 성공은 201, 중복은 409로 반환한다. PUT 자체에서는 `complete`를 호출하지 않는다.
- [ ] 위 표의 서버 측 조건을 가짜 저장소와 HTTP 요청으로 재현한다. 구현 전 해당 테스트의 실패를 확인하고, 구현 후 `npm --prefix gateway test`를 실행한다. 기존 JSON API 크기 제한은 올리지 않는다.

### 2. CLI: 명시적 모드 선택과 동일 출처 업로드

**파일:** `gateway-cli/{deployment,client,help,deployment.test}.mjs`, `gateway/README.md`, `manual/app-deployment-guide.md`.

- [ ] `--upload-mode sas|gateway` 파싱 및 잘못된 값 거부, 중계 경로의 PUT 실패 시 완료 요청 0회, 성공 시 완료 요청 1회를 검증하는 테스트를 먼저 실행한다.
- [ ] 기본 SAS 접수 요청은 변경하지 않는다. 중계일 때만 접수 JSON에 `uploadMode:'gateway'`를 넣는다. 응답 모드·배포 ID·만료를 확인하고 로그인된 Gateway origin과 검증된 식별자로 PUT 경로를 구성한다. 서버 제공 URL에 Bearer를 보내지 않으며 리디렉션을 따르지 않는다.
- [ ] `--dry-run`에 선택 모드를 표시하되 전송하지 않는다. 도움말·매뉴얼에 직접 업로드와 중계 사용 예시 및 네트워크 전제 차이를 기록한다.
- [ ] `npm --prefix gateway-cli test`와 Gateway 테스트를 통과시킨다. 운영 배포와 분리된 인수에서는 개발 PC에서 중계 명령을 실행해 PUT 201, 완료 202, 확정된 Blob ETag를 확인한다. 이 결과만으로 ACR·ACA 전체 배포 성공을 판정하지 않는다.
