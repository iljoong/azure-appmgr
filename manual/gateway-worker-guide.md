# gateway-worker 개발·운영 가이드

[`gateway-worker`](../gateway-worker/README.md)는 기본 개발 앱 배포 인프라에 포함되는 ACA 이벤트 기반 Job입니다. Storage Queue에서 배포 ID 하나를 읽어 빌드 결과를 확인하고, 내부 후보 앱을 검증한 뒤 Gateway 연결을 갱신합니다. Gateway 본체와 별도 이미지로 배포되며 앱 등록·운영 승격은 하지 않습니다. 앱 개발자는 [gwctl 배포 절차](gateway-management-cli.md#선택-기능-클라우드-배포)를 따르세요.

## 개발: 로컬 검증

Node.js 24로 CI와 같은 환경에서 테스트합니다. 저장소 루트에서 다음을 실행하세요.

```powershell
Push-Location .\gateway-worker
npm ci
npm test
Pop-Location
docker build --tag appmgr-deployment-worker:local .\gateway-worker
```

[`job.mjs`](../gateway-worker/job.mjs)는 큐 메시지·임대와 Table 갱신을, [`worker.mjs`](../gateway-worker/worker.mjs)와 [`pilot.mjs`](../gateway-worker/pilot.mjs)는 배포 단계와 연결 전환·복구를 담당합니다. [`azure.mjs`](../gateway-worker/azure.mjs)는 Azure 호출을 구현합니다. 테스트는 가짜 Azure 어댑터를 사용하므로 로그인이나 Azure 리소스가 필요 없습니다. Docker 빌드는 이미지 패키징을 확인하지만 실제 관리 ID, 네트워크, 인증된 브라우저 경로를 확인하지는 않습니다.

## 운영: 기능 활성화와 인수 검증

신규 기본 설치는 [`deployment.bicep`](../infra/deployment.bicep)으로 신뢰 팀 모드를 구성합니다. 기존 비활성 설치는 자동으로 켜지지 않습니다. 최초 검증은 **운영과 분리된 Gateway·Storage·테스트 앱**에서 진행하고, 이미 파일럿 검증을 완료한 환경은 파일럿 재실행 없이 신뢰 팀 구성을 적용할 수 있습니다. 시험 큐와 배포 Table만 바꿔도 Worker가 갱신하는 `apps` Table은 격리되지 않습니다. 저수준 단일 앱 파일럿은 `test-starter`만 처리하며, 다른 등록 개발 앱을 배포하려면 신뢰 팀 모드를 양쪽에 설정해야 합니다.

1. **이미지와 고정 Task를 준비합니다.** `gateway-worker/`와 `infra/build-input/`를 별도 컨텍스트로 빌드·게시하고 digest를 기록합니다. [클라우드 배포 플랫폼 구성](../infra/README.md#개발-앱-클라우드-배포-플랫폼선택)에 따라 제품용 ACR Task와 Job을 구성합니다. 수동 검증용 Task를 제품 Task로 쓰지 않습니다.
2. **권한과 설정을 맞춥니다.** Job의 `workerImage`에는 전체 digest 참조를 넣고, 작업자 관리 ID에는 큐 처리, Table 갱신, ACR 결과 조회·작업자 이미지 pull, 후보 ACA 관리에 필요한 권한만 부여합니다. 신뢰 팀 모드에서는 Gateway가 같은 고정 Task에 빌드를 제출하고, Task의 별도 관리 ID가 Blob을 읽습니다. 후보 앱에는 이미지 pull 전용 ID만 연결합니다. [공용 그룹 설정](../infra/README.md#개발-앱-공용-그룹-전환)의 `test-app-rg`는 앱별 Azure 권한을 격리하지 않습니다.
3. **Job을 준비한 뒤 Gateway 접수를 엽니다.** [`deployment-platform.bicep`](../infra/deployment-platform.bicep)에 `pilotEnabled=true`를 적용합니다. 단일 앱 파일럿에는 `candidateResourceGroupId`를 지정합니다. 출력된 큐·컨테이너 URL을 [`gateway.bicep`](../infra/gateway.bicep)의 `deploymentEndpoints`에 전달하고, CLI 접속용 `managementApiEnabled=true`를 설정합니다. 신뢰 팀 모드는 Job에 `gatewaySubmitsBuild=true`, Gateway에 `gatewayBuild: { taskId, location }`, 양쪽에 `trustedAppBuilds=true`가 필요합니다. 이 모드에서 `candidateResourceGroupId`는 이전 슬롯을 대조할 때만 전달합니다. 같은 큐·Table·Task 설정과 각 서비스의 네트워크 경로를 대조하세요. [환경 변수 계약](../gateway-worker/README.md)을 참고하세요.
4. **첫 배포와 재배포를 확인합니다.** 앱 멤버 계정으로 사용할 업로드 방식을 선택해 `gwctl apps deploy`를 실행합니다. 배포 ID로 상태를 조회하고, `succeeded` 뒤 로그인한 브라우저에서 `/app/<앱 ID>/`의 HTML·정적 자산을 확인합니다. 현재 멤버가 아닌 계정의 배포가 완료되지 않는지, 재배포에서 후보 검증 실패 시 기존 연결이 유지되는지도 시험합니다. 빈 큐에서 Job이 성공해도 실제 앱 배포를 검증한 것은 아닙니다.

## 운영: 상태 확인과 복구

먼저 **같은 Gateway 프로필과 배포 ID**로 `gwctl deployments status <배포 ID>` 및 `gwctl deployments logs <배포 ID>`를 실행합니다. CLI 로그는 상태 이벤트이며 ACA·ACR 원본 로그는 아닙니다. 운영자는 배포 Table 행과 ACA Job 실행 기록을 함께 봅니다.

| 증상 | 확인할 곳과 대응 |
| --- | --- |
| `awaitingUpload` 또는 업로드 실패 | 접수 전 단계입니다. 티켓 만료, 선택한 업로드 방식의 네트워크 경로와 Blob 쓰기 권한을 확인합니다. 자동으로 다른 방식으로 전환되지는 않습니다. |
| `queued`에서 진행되지 않음 | Gateway와 Job이 같은 큐·배포 Table을 보는지, 이벤트 트리거와 Job 이미지 pull이 정상인지, Job 관리 ID의 큐·Table 권한이 맞는지 확인합니다. |
| `building`에서 멈춤 | 해당 배포의 TaskRun·Run을 조회합니다. 신뢰 팀 모드에서는 Gateway 제출 설정과 지정 Task 권한, Task 관리 ID의 Blob 읽기, 빌드 결과를 확인합니다. 같은 작업의 TaskRun을 다시 제출하지 않습니다. |
| `failed`, 기존 연결 유지 | 배포 오류 코드, 현재 `dev` 단계·요청자 OID 멤버십, 후보 그룹·환경·pull ID, 후보 HTTPS 응답을 확인합니다. 일반 관리 권한으로 배포 멤버십 검사를 대신할 수 없습니다. |
| `needsOperator`, 활성 잠금이 남음 | 자동 재접수나 잠금 삭제부터 하지 않습니다. TaskRun·Run의 digest, 후보 ACA 리비전·트래픽, `target`/`target-alt`의 리소스 ID, 앱 행의 `staticUpstream`·`candidateDeploymentId`·ETag를 비교합니다. 경쟁 변경이 없을 때만 [조건부 복구 절차](../infra/README.md#개발-앱-클라우드-배포-플랫폼선택)를 따릅니다. |

임대 유실(`LEASE_LOST`) 자체는 종료 상태가 아닙니다. 큐 가시성과 임대가 만료되면 기존 ID의 체크포인트에서 재개할 수 있으므로 새 배포를 넣거나 임대를 강제로 해제하지 않습니다.

## 운영: Job 업데이트와 이전 후보 정리

[Gateway 배포 워크플로](../.github/workflows/deploy.yml)는 Worker Job 이미지를 업데이트하지 않습니다. Worker 변경 창에는 새 배포 제출을 중단하고, 대기·실행 중인 배포와 미해결 잠금이 없는지 대조합니다. 현재 Job 이름·관리 ID·이미지 digest·큐와 Table 설정을 기록하고, `what-if`를 검토한 뒤 같은 Job의 `workerImage`를 검증한 digest로 교체합니다. 이전 이미지로 돌아갈 때도 기존 상태와 설정이 호환되는지 확인합니다. **Job 이미지 롤백은 이미 연결된 앱 주소를 되돌리지 않습니다.**

Worker는 이전 ACA를 삭제하지 않습니다. 두 슬롯이 모두 남아 있으면 새 빌드 전에 중단하므로, 인증된 Gateway에서 새 연결을 확인하고 캐시 갱신과 이전 요청 종료를 확인한 뒤에만 비활성 후보를 정리합니다. 실제 ACA가 제거된 것을 확인하고 이전 슬롯만 정확한 ETag로 해제하세요. 그룹을 바꿀 때는 [공용 그룹 전환 및 이전 그룹 폐기](../infra/README.md#개발-앱-공용-그룹-전환)를 따릅니다. 검증한 배포·전환·롤백은 Git에 포함하지 않는 로컬 [환경별 `deployments.md`](../infra/environments/README.md)에 기록합니다.
