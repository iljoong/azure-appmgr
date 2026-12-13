# 개발 앱 배포 작업자

ACA event-driven Job의 실행 한 건은 Storage Queue에서 ID 하나를 받아 처리한다. `job.mjs`는 지정한 사용자 할당 관리 ID만 사용한다. Azure CLI, 자식 프로세스, 업로드된 배포 템플릿은 사용하지 않는다. 로컬 검증: 이 폴더에서 `npm ci`, `npm test` (Azure 연결 불필요). 이 폴더를 Docker build context로 사용한다.

| 환경 변수 | 계약 |
|---|---|
| `AZURE_CLIENT_ID` | 작업자 관리 ID의 client ID |
| `REGISTRY_TABLE_ENDPOINT` | `apps`, `deployments` 테이블이 있는 공용 Azure Storage 계정의 HTTPS Table endpoint |
| `DEPLOYMENT_QUEUE_URL` | Queue의 HTTPS URL. SAS를 넣지 않는다. 작업자는 Blob 컨테이너 URL을 사용하지 않는다. |
| `DEPLOYMENT_TABLE_NAME` | 기본값은 `deployments`. 시험 큐 `relay-<12자리 소문자 hex>`는 같은 접미사의 `relay<hex>` 테이블과만 사용할 수 있다. 완료 처리와 잠금 해제도 이 테이블을 사용한다. **`apps`는 격리되지 않는다.** 운영 앱 연결을 변경하지 않는 시험은 별도 Table 계정에 `apps` 행을 복제한 뒤 실행한다. |
| `DEPLOYMENT_ACR_TASK_ID`, `DEPLOYMENT_ACR_LOGIN_SERVER` | 서버 관리 빌드 Task 전체 ARM ID 및 ACR 로그인 호스트 |
| `DEPLOYMENT_BUILD_SUBMITTER` | `gateway`이면 작업자는 빌드 요청을 Table에 기록하고 실행 결과를 기다린다. Gateway에는 같은 `DEPLOYMENT_ACR_TASK_ID`와 ACR의 `DEPLOYMENT_ACR_LOCATION`을 설정한다. Gateway가 현재 개발 단계·멤버·활성 잠금을 확인한 뒤 자기 관리 ID로 지정 Task를 한 번만 제출한다. 앱 코드에는 이 ID를 전달하지 않는다. |
| `DEPLOYMENT_ACA_ENVIRONMENT_ID`, `DEPLOYMENT_ACA_LOCATION`, `DEPLOYMENT_ACA_DOMAIN` | 개발 환경 전체 ARM ID, 지역 및 `defaultDomain`. 후보 ACA는 같은 환경을 사용한다. |
| `DEPLOYMENT_PULL_IDENTITY_ID` | 정적 ACA의 이미지 pull 전용 ID 전체 ARM ID |
| `DEPLOYMENT_CANDIDATE_RESOURCE_GROUP_ID`, `DEPLOYMENT_PILOT_ENABLED` | 후보 그룹 ARM ID와 파일럿 실행 스위치(기본 꺼짐). 그룹이 없거나 스위치가 `true`가 아니면 Job은 큐를 읽지 않는다. 단독 작성 권한을 검사하거나 보장하지 않는다. |
| `DEPLOYMENT_PREVIOUS_RESOURCE_GROUP_ID` | 신뢰 팀의 그룹 전환 시 기존 활성 슬롯을 대조할 이전 그룹 ARM ID. 새 ACA는 여기에 만들지 않는다. |

`TaskRunRequest`는 배포 UUID로 만든 `taskRuns/d<uuid-without-hyphens>` 리소스에 **한 번만** 제출한다. 복구 시 요청 인수·Task ID를 대조하고 runId를 재사용한다. `blob_name`, `source_etag`(따옴표 제외), `image_name`만 Task에 전달한다. 신뢰된 Task만 고정 Blob을 **If-Match로 다운로드**하며, 해당 응답의 크기와 아카이브를 검증한 다음 격리된 빌드를 실행한다. 작업자는 Blob 속성 조회나 다운로드를 하지 않으며 Blob RBAC가 필요 없다. 성공한 실행의 `${app}:${runId}` 출력과 별도 데이터 평면 manifest digest를 대조한다.

작업자는 Queue 메시지 처리, `deployments` 수정·`apps` 조건부 수정, TaskRun·Run·결과 manifest 조회, 후보 ACA 읽기·쓰기, 환경 join, 지정 pull ID 할당 권한을 사용한다. 신뢰 팀 모드에서 TaskRun 생성 권한은 **Gateway**에만 필요하다. 작업자가 직접 제출하는 단일 앱 파일럿의 권한을 공유 모드에 그대로 부여하지 않는다.

**실환경 제한:** 이름 있는 TaskRun의 `TaskRunRequest`를 PUT할 때 `registries/taskRuns/write`가 있어도 연결된 Task에 `registries/tasks/write`가 없으면 ARM이 `403 LinkedAuthorizationFailed`를 반환한다. 단일 앱 파일럿에서는 격리 ACR의 지정 Task 리소스 하나에만 후자를 허용해 제출을 확인했다. 이는 **작업자가 그 Task 정의를 바꿀 수 있음을 신뢰하는 예외**이며, 공유 레지스트리 전체에 부여할 권한이 아니다. Task의 Blob 읽기 역할은 작업자의 역할과 별개다. 새 역할 부여 직후에는 Blob 속성 조회가 거부될 수 있다. 실패한 배포의 TaskRun을 다시 PUT하거나 실행 ID 불일치 검사를 우회하지 않는다.

기본 대상은 `test-starter`다. Gateway와 작업자 모두 `DEPLOYMENT_TRUSTED_APPS=true`를 설정하면 Gateway 제출 모드에서 모든 등록 개발 앱이 같은 Task와 `test-app-rg`를 사용한다. `gwc-…` 이름과 내부 주소는 배포마다 달라진다. 그룹은 [플랫폼 배포 시 준비](../infra/README.md#개발-앱-공용-그룹-전환)하고, 작업자에는 그룹 생성 권한을 주지 않는다. 앱 ID로 이미지 저장소와 소스 이름을 구분하지만 Azure 권한으로 앱별 격리를 보장하지 않는다. 신뢰하는 개발팀에서만 사용한다. `ikgw-build-input`은 플랫폼 helper 저장소로 예약한다.

작업자는 현재 개발 단계와 `requesterOid` 멤버십을 다시 확인하므로 **멤버가 아닌 관리자의 작업은 실패**한다. 기존 ACA는 편입하지 않는다. 두 예약 행(`target`, `target-alt`) 중 빈 곳에만 새 후보를 예약한다. 재배포하려면 기존 연결의 배포 표식과 활성 예약이 일치해야 한다. 두 예약이 모두 남으면 추가 빌드 전에 중단한다.

후보별 HTTPS에서 `/app/{app}/` HTML과 동일 출처 자산을 점검하고 앱 행의 ETag로 upstream과 전환 표식을 함께 변경한다. Gateway의 일반 앱 편집은 표식을 지워 자동 재배포·롤백을 차단한다. 전환 후 검사 실패 시 작업자가 받은 ETag와 표식이 모두 일치할 때만 이전 주소를 복원한다. 작업자는 ACA를 삭제하지 않는다. 운영자가 Gateway 캐시와 기존 요청까지 확인하기 전에 이전 ACA나 예약을 제거해서는 안 된다.

작업자 임대와 큐 가시성은 120초이고 25초마다 갱신한다. 단계별 CAS 체크포인트와 원격 변경 표식으로 재개하되, 결과를 확정할 수 없거나 복구가 충돌하면 `needsOperator`와 활성 잠금을 남긴다. 운영자는 작업 행, TaskRun/Run, revision digest·트래픽, 레지스트리 ETag, 매핑·태그를 대조해야 한다. `succeeded`/`failed` 기록 및 잠금 삭제는 같은 파티션에서 두 행의 ETag를 조건으로 원자 처리한다. 이 패키지의 테스트는 실제 Azure 네트워크·RBAC·ACR 격리·인증 브라우저 경로를 입증하지 않는다.
