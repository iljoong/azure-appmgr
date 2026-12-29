# 개발 앱 배포 작업자

ACA event-driven Job의 실행 한 건은 Storage Queue에서 ID 하나를 받아 처리한다. `job.mjs`는 지정한 사용자 할당 관리 ID만 사용한다. Azure CLI, 자식 프로세스, 업로드된 배포 템플릿은 사용하지 않는다. 로컬 검증: 이 폴더에서 `npm ci`, `npm test` (Azure 연결 불필요). 이 폴더를 Docker build context로 사용한다.

| 환경 변수 | 계약 |
|---|---|
| `AZURE_CLIENT_ID` | 작업자 관리 ID의 client ID |
| `REGISTRY_TABLE_ENDPOINT` | `apps`, `deployments` 테이블이 있는 공용 Azure Storage 계정의 HTTPS Table endpoint |
| `DEPLOYMENT_QUEUE_URL` | Queue의 HTTPS URL. SAS를 넣지 않는다. 작업자는 Blob 컨테이너 URL을 사용하지 않는다. |
| `DEPLOYMENT_TABLE_NAME` | 기본값은 `deployments`. 시험 큐 `relay-<12자리 소문자 hex>`는 같은 접미사의 `relay<hex>` 테이블과만 사용할 수 있다. 완료 처리와 잠금 해제도 이 테이블을 사용한다. **`apps`는 격리되지 않는다.** 운영 앱 연결을 변경하지 않는 시험은 별도 Table 계정에 `apps` 행을 복제한 뒤 실행한다. |
| `DEPLOYMENT_ACR_TASK_ID`, `DEPLOYMENT_ACR_LOGIN_SERVER` | 서버 관리 빌드 Task 전체 ARM ID 및 ACR 로그인 호스트 |
| `DEPLOYMENT_POLICY_SOURCE` | 기본 `registry`. 앱별 `deploymentPolicy`를 사용한다. 기존 릴리스는 [정책 이관](../manual/gateway-worker-guide.md#관리-앱-정책-이관과-원복)이 필요하다. |
| `DEPLOYMENT_MANAGED_APPS` | `env` 전용. Gateway와 동일한 쉼표 구분 수동 준비 앱 ID 목록. 수동 모드에서 빈 값은 전부 차단한다. |
| `DEPLOYMENT_AUTO_PREPARE` | 기본 `true`. 전용 앱 그룹·검증 결과·고정 Task와 초기 이미지가 필요하다. Bicep이 플랫폼과 비관리 저장소 이름을 Job 시작 인수로 전달하고 Gateway에도 같은 목록을 출력한다. |
| `DEPLOYMENT_AUTO_DELETE` | 기본 `false`. `DEPLOYMENT_AUTO_PREPARE=true`와 전용 앱 그룹·태그·단일 작성자 검증을 전제로 Gateway와 Worker 양쪽에서 `true`로 설정해야 자동 준비 앱의 Web 관리자 삭제를 허용한다. 명시 목록 앱은 기존 정책을 유지한다. |
| `DEPLOYMENT_BOOTSTRAP_IMAGE` | 자동 모드 Worker 전용 필수 값. `<Task ACR>.azurecr.io/bootstrap@sha256:<소문자 hex 64자리>` |
| `DEPLOYMENT_MANUAL_DEACTIVATE` | 자동 준비와 두 검증을 켠 전용 그룹에서 생략 시 `true`, 그 외 `false`. 명시·자동 관리 앱의 관리자 `deactivate`를 허용한다. 그룹 범위 `Microsoft.App/containerApps/revisions/deactivate/action` 역할이 필요하다. 시스템 `cleanup`에는 적용하지 않는다. |
| `DEPLOYMENT_CLEANUP_APPS` | `env` 전용. Gateway와 동일한 명시 관리 앱 부분집합. 기본은 빈 목록이다. 지정한 앱은 수동 작업과 자동 정리를 모두 허용한다. 기존 앱별 비활성화 역할을 유지한다. |
| `DEPLOYMENT_ACA_TAGS_VERIFIED` | 내부 레이블 접근과 태그 왕복을 검증한 뒤 Gateway와 Worker 모두 `true` 필수. 기본 `false`. |
| `DEPLOYMENT_SINGLE_WRITER_VERIFIED` | 기본 `false`. 설치 시 그룹·역할 검사와 [단일 작성자 운영 규칙](../manual/gateway-worker-guide.md#단일-작성자-운영-규칙) 확인 후 Gateway와 Worker 모두 `true` 필수. 상속 권한을 회수하지 않는다. |
| `DEPLOYMENT_APPS_RESOURCE_GROUP_ID` | 같은 구독의 `APPS_RESOURCE_GROUP`(비어 있으면 `RESOURCE_GROUP`) 전체 ARM ID. 그룹 이름만 넣지 않는다. |
| `DEPLOYMENT_ACA_ENVIRONMENT_ID`, `DEPLOYMENT_ACA_LOCATION`, `DEPLOYMENT_ACA_DOMAIN` | 고정 ACA가 속한 환경 전체 ARM ID, 지역 및 `defaultDomain`. |
| `DEPLOYMENT_PULL_IDENTITY_ID` | 정적 ACA의 이미지 pull 전용 ID 전체 ARM ID |

작업자는 Table에 빌드 요청만 남긴다. **Gateway만** 현재 앱·요청자 OID 멤버십·활성 잠금을 확인해 동일한 고정 Task에 제출한다. Gateway의 `DEPLOYMENT_ACR_LOCATION`은 ACR 리전이다. 작업자가 직접 제출하는 대체 경로는 없다.

`TaskRunRequest`는 배포 UUID로 만든 `taskRuns/d<uuid-without-hyphens>` 리소스에 **한 번만** 제출한다. 복구 시 요청 인수·Task ID를 대조하고 runId를 재사용한다. `blob_name`, `source_etag`(따옴표 제외), `image_name`만 Task에 전달한다. 신뢰된 Task만 고정 Blob을 **If-Match로 다운로드**하며, 해당 응답의 크기와 아카이브를 검증한 다음 격리된 빌드를 실행한다. 작업자는 Blob 속성 조회나 다운로드를 하지 않으며 Blob RBAC가 필요 없다. 성공한 실행의 `${app}:${runId}` 출력과 별도 데이터 평면 manifest digest를 대조한다.

작업자는 Queue 메시지 처리, `deployments` 수정·`apps` 조건부 수정, TaskRun·Run·결과 manifest 조회, 고정 ACA 리비전 조회와 앱 갱신 권한을 사용한다. TaskRun 생성 및 Task 쓰기 권한은 주지 않는다. 허용 목록은 앱별 Azure RBAC 격리가 아니므로 신뢰 수준이 다른 팀의 환경은 분리한다.

**실환경 제한:** 이름 있는 TaskRun의 `TaskRunRequest`를 PUT할 때 `registries/taskRuns/write`가 있어도 연결된 Task에 `registries/tasks/write`가 없으면 ARM이 `403 LinkedAuthorizationFailed`를 반환한다. 후자는 Task 정의를 바꿀 수 있는 권한이므로 제출자인 Gateway에 지정 Task 범위로만 허용한다. Task의 Blob 읽기 역할은 작업자의 역할과 별개다. 실패한 배포의 TaskRun을 다시 PUT하거나 실행 ID 불일치 검사를 우회하지 않는다.

## 리비전과 복구

온라인 비활성화는 운영자 `retain`과 별개다. Gateway가 관리자 `deactivate` 또는 전환 후·일일 `cleanup`을 별도 작업으로 발행한다. Worker는 PROD·STAGE·직전 PROD·최신 리비전·트래픽(0% 포함)·레이블·첫 승인 전 Bootstrap을 보호한다. 등록이나 목록이 불확실하면 쓰지 않는다. 같은 앱 세대의 완전한 목록에 최초 비보호 시각을 기록하며 다시 보호되면 초기화한다. 자동 작업은 이 시각에서 24시간이 지난 뒤 실행할 수 있다. 첫 승인 후 보호가 풀린 Bootstrap과 관리자가 확인한 이름은 대기하지 않는다.

PROD·STAGE가 `Provisioned/Activating`인 경우 다른 리비전의 정리는 허용한다. 정리 대상 자체가 기동 중이거나 상태가 불명확하면 쓰기를 중단한다. 비활성 리비전의 영구 정리는 ACA 보존 정책에 맡기며 ACR 이미지는 삭제하지 않는다.

목록 조회가 일시적으로 실패해 `stale`이 되더라도 동일 세대·등록 ETag·변경 태그·보호 대상·ACA 스냅샷을 확인한 경우에는 복구 시 같은 이름·생성 시각·이미지 digest의 비보호 시각을 유지한다. 보호 이력을 확인할 수 없으면 시각을 초기화한다. 수동 요청에는 `ready` 목록이 필요하며 자동 정리도 최신 ARM 상태를 재검증한다.

작업 행의 `requesterOid`(`system`은 자동 실행), `targetsJson`(수동) 또는 `workerStateJson.targets`(자동), `workerStateJson.results`에서 대상별 결과와 시각을 확인한다. 각 요청 전 의도를 저장하고 재전달 시 진행 중인 요청은 반복하지 않는다. 실제 비활성이 확인되지 않으면 `DEACTIVATION_PENDING`으로 `needsOperator`에 보류하고 `active` 잠금을 유지한다. 운영자가 `workerStateJson.pending` 대상과 ARM 상태를 확인해 잠금을 해소하기 전에는 다음 자동 정리를 포함한 앱 작업을 재접수하지 않는다. 앞서 완료한 항목이나 배포는 되돌리지 않는다.

배포·승인·롤백·삭제는 읽기 전용 갱신만 대체한다. Gateway가 `active`와 갱신 작업의 ETag를 한 트랜잭션에서 확인해 잠금을 넘기고 갱신을 `expired`로 종료한다. 선점된 Worker는 목록을 게시하지 않고 자체 임시 행만 정리한다. 삭제는 의도를 먼저 저장하고 DELETE를 한 번만 전송한다. 3초 간격으로 최대 31회 부재를 확인하며 `DELETE_PENDING`이면 자동 재발행 없이 등록과 잠금을 보존한다.

`node preflight.mjs <id>`는 폐기용 내부 ACA의 실제 레이블과 기본 경로를 ETag 없이 확인한다. 다른 작성자를 차단하고 `--apply-disposable <id>`에 같은 ARM ID를 다시 지정해야만 태그 PATCH·재조회·복원·재확인을 수행한다. 다른 변경이나 불명확한 결과가 있으면 자동 복원·재시도 없이 중단한다. `operator.mjs`는 별도 관리 ID의 이관·보존 도구다. 일반 Worker Job에서는 두 도구를 호출하지 않는다. [실행 조건 및 복구 절차](../manual/gateway-worker-guide.md#비운영-선행-검증과-초기-이미지)를 참고한다.

수동 최초 준비와 유지보수는 Worker까지 중지하고 단일 작성자로 수행한다. 수동 신규는 `prepare-managed-app.ps1`의 `-Apply -SingleWriterVerified`로 준비한다. `appmgr-managed=true`, `appmgr-app=<app>`, `appmgr-generation=<app>.<UUID>`와 함께 신규는 `appmgr-change=<generation>/bootstrap`, 기존 이관은 `appmgr-change=<generation>/switch`를 사용한다. 태그는 잠금이 아니다. Worker는 쓰기 직전 Table과 실제 태그·ingress를 대조하고 결과를 재조회한다.

[자동 준비](../manual/gateway-worker-guide.md#자동-준비-전환과-중단)는 명시 목록 밖의 신규 배포에만 적용한다. `queued`에서 앱별 `bootstrap` 의도를 먼저 저장하고 부재와 권한을 재확인한 뒤 한 번만 생성한다. 재전달은 조회만 하고 불명확하면 `needsOperator`로 보류한다. Worker가 앱 생성 시 역할을 할당하지 않는다. 자동 준비 환경에서는 Bicep이 기본적으로 전용 그룹에 수동 비활성화 역할을 할당한다. 삭제·재활성화는 별도 권한이 필요하다.

자동 준비 모드의 관리자 삭제에는 정상 `release`가 필요하다. 기존 이관 앱에는 `bootstrap` 행이 없을 수 있다. 행이 있다면 `ready` 상태와 세대·대상 ID 일치를 요구한다. 요청 배출 후 등록 ETag, ACA 태그와 트래픽을 대조한다. ACA 부재 확인과 등록 삭제를 마친 뒤 작업 성공 기록·잠금 해제와 같은 트랜잭션에서 해당 `bootstrap`만 ETag 조건으로 삭제하므로 동명 앱을 새 세대로 준비할 수 있다. 실패·불확실 시 이전 의도를 지우지 않는다. 이 설정은 리비전 활성화·정리 권한을 바꾸지 않는다.

`appmgr-change`는 마지막 라우팅 변경 ID다. 리비전 생성 시 유지하고 전환 시 `<deploymentId>/switch`로 갱신하며 복원 시 이전 값으로 되돌린다. `appmgr-operation`은 별도로 각 PATCH를 `<deploymentId>/revision`, `<deploymentId>/switch`, `<deploymentId>/restore`로 추적한다.

자동 준비 후 최초 배포에서 리비전 검사가 실패하거나 경로 검사 실패 후 트래픽 복원이 확인되면 새 배포는 PUT 없이 재시도할 수 있다. 이전 실패 기록과 작업 태그, 등록 ETag, 세대, 스냅샷, 리비전 이미지와 고정된 bootstrap 트래픽이 일치하지 않으면 `needsOperator`로 보류한다.

대상은 앱 ID와 이름이 같은 **기존 내부 ACA 하나**다. `Multiple`과 특정 리비전 100% 고정이 필요하다. 미존재·`latestRevision` 자동 전환·리소스 ID 불일치는 자동 생성이나 인수로 해결하지 않는다. 전환 전에 [기존 작업 배출과 앱별 이관](../manual/gateway-worker-guide.md#기존-설치-이관)을 완료한다.

STAGE 배포는 현재 앱 멤버인 `requesterOid`만 가능하며 관리자도 예외가 아니다. 검증한 리비전을 `/app/{app}-stage/`에서 확인한다. 배포만으로 PROD 트래픽을 바꾸지 않는다. `/app/{app}/` 게시 승인과 직전 운영본 롤백은 관리자만 요청한다. 첫 승인 전 운영 경로는 열지 않는다.

작업자 임대와 큐 가시성은 120초이고 25초마다 갱신한다. 단계별 CAS 체크포인트와 원격 변경 표식으로 재개하되, 결과를 확정할 수 없거나 복구가 충돌하면 `needsOperator`와 활성 잠금을 남긴다. 운영자는 작업 행, TaskRun/Run, revision digest·트래픽, 레지스트리 ETag, 매핑·태그를 대조해야 한다. `succeeded`/`failed` 기록 및 잠금 삭제는 같은 파티션에서 두 행의 ETag를 조건으로 원자 처리한다. 이 패키지의 테스트는 실제 Azure 네트워크·RBAC·ACR 격리·인증 브라우저 경로를 입증하지 않는다.
