# gateway-worker 개발·운영 가이드

[`gateway-worker`](../gateway-worker/README.md)는 Storage Queue에서 작업 ID 하나를 읽어 고정 ACA의 리비전을 관리하는 이벤트 기반 Job입니다. Gateway와 별도 이미지로 배포합니다. 앱 개발자는 [gwctl 배포 절차](gateway-management-cli.md#선택-기능-클라우드-배포)를 따르세요.

## 개발: 로컬 검증

Node.js 24로 CI와 같은 환경에서 테스트합니다. 저장소 루트에서 다음을 실행하세요.

```powershell
Push-Location .\gateway-worker
npm ci
npm test
Pop-Location
docker build --tag appmgr-deployment-worker:local .\gateway-worker
```

[`job.mjs`](../gateway-worker/job.mjs)는 큐 메시지·임대와 Table 갱신을, [`worker.mjs`](../gateway-worker/worker.mjs)는 배포 단계를 담당합니다. [`azure.mjs`](../gateway-worker/azure.mjs)는 Azure 호출을 구현합니다. 테스트는 가짜 Azure 어댑터를 사용하므로 로그인이나 Azure 리소스가 필요 없습니다. Docker 빌드는 이미지 패키징을 확인하지만 실제 관리 ID, 네트워크, 인증된 브라우저 경로를 확인하지는 않습니다.

## 기존 설치 이관

단일 앱 파일럿과 공유 후보 방식은 폐기했습니다. 구형 작업을 새 Worker에 넘기거나 플래그만 바꿔 전환하지 않습니다.

1. 기존 버전에서 새 요청을 중단하고 발급한 업로드 티켓·큐(비가시 메시지 포함)·Job·TaskRun을 배출합니다. Table의 진행 중 작업과 `active` 잠금, `needsOperator`를 대조하고 미해결 건이 있으면 중단합니다. 잠금 삭제나 큐 비우기로 대체하지 않습니다.
2. 이전 Job과 조정기가 더 이상 쓰지 않는지 확인합니다. 앱별 기존 주소, 멤버 OID, 설정·ETag, 이미지 digest, 리소스 ID·트래픽, 복귀 절차와 이력을 보존합니다. 이전 Worker에 부여했던 Task 제출 권한도 회수합니다.
3. **앱별로 명시적으로 이관합니다.** 선택한 그룹에 앱 ID와 같은 이름의 내부 ACA를 준비합니다. 기존 실명 `<app>-stage`와 충돌하거나 소유권이 불명확하면 중단합니다. 기존 `live`는 PROD로, `dev`는 STAGE로 이전 digest와 설정을 검증하고 매핑·접근 권한을 대조한 후 ETag 조건으로 연결합니다. 그룹 변경도 같은 절차를 따릅니다. 허용 목록은 이관 도구가 아닙니다.
4. 아래 검증을 통과한 앱만 열고, 이전 주소·리소스는 복귀 검증 후 별도 승인으로 정리합니다. 감사 기록과 직접 배포 앱은 유지합니다. 미이관 앱은 허용 목록에서 제외합니다.

## 비운영 선행 검증과 초기 이미지

신규 설치에서는 [설치 스크립트](app-deployment-guide.md#471-기본-개발-앱-배포-플랫폼)가 아래 절차를 수행합니다. 기존 Gateway나 플랫폼 Job이 있거나 앱 그룹이 비어 있지 않으면 중단합니다. 전용 writer 역할의 작업 범위와 그룹의 직접·상속 역할을 조회하며, 전용 writer가 이미 할당되어 있거나 그룹에 Reader·Monitoring Reader 외 직접 할당이 있으면 중단합니다. 상속된 Owner 등은 제거하지 않으므로 외부 변경 금지는 운영자가 반드시 확인합니다. `TAGS_OK`와 임시 리소스 정리를 확인하지 못하면 배포를 열지 않습니다. 아래 수동 절차는 기존 환경의 별도 검증용입니다.

[환경 선택](../infra/environments/README.md)과 별도 승인 후 격리된 환경에서만 실행합니다. `infra/bootstrap`은 8080에서 대기 화면·JS와 `/__revision`(ACA의 `CONTAINER_APP_REVISION`)만 제공합니다.

```powershell
az acr build --subscription $subscriptionId -r $registry -t "bootstrap:$release" infra/bootstrap
az acr repository show --subscription $subscriptionId -n $registry --image "bootstrap:$release" --query digest -o tsv
```

1. 폐기 가능한 `probe-<소문자 hex 12자리>` ACA를 별도로 준비합니다. `appmgr-disposable=<앱 이름>` 태그를 설정하고 관리 앱으로 등록하지 않습니다. 내부 HTTPS, 포트 8080, Multiple, 위 digest로 고정한 서로 다른 두 리비전과 명시적인 `prod` 100%, `stage` 0%를 지정합니다. 비밀·영구 데이터·사용자가 없어야 합니다.
2. Worker 이미지로 같은 내부망의 일회성 Job을 실행합니다. `AZURE_CLIENT_ID`는 시험 ACA에만 권한이 있는 전용 관리 ID입니다. `<id>`는 `/subscriptions/<구독>/resourceGroups/<그룹>/providers/Microsoft.App/containerApps/probe-<hex>` 전체 경로입니다. `node preflight.mjs <id>`로 ACA ETag 없이 레이블·기본 주소의 HTTPS, 실제 리비전 응답, HTML·JS를 확인합니다. `READ_ONLY_OK`는 쓰기 검증이 아닙니다.
3. **폐기 전용 앱에서만 다른 작성자를 차단하고 원래 태그를 기록합니다.** `node preflight.mjs <id> --apply-disposable <id>`에 같은 ID를 두 번 전달합니다. `appmgr-probe` 표식만 추가·변경하는 태그 PATCH 후 재조회하고, 예상 상태와 일치할 때만 원래 태그로 PATCH해 다시 확인합니다. PUT·DELETE는 하지 않습니다. 다른 변경·응답 유실·미확정 결과가 있으면 자동 복구나 재시도를 하지 않습니다. 남은 표식과 실제 설정을 ARM 및 활동 로그와 대조하세요. `TAGS_OK`도 단일 작성자 보장이나 자동 허용을 뜻하지 않습니다.

## 운영: 최초 고정 ACA 준비

신규 Bootstrap과 Worker가 만드는 관리 앱 리비전의 기본 복제본 수는 최소 1개, 최대 2개입니다. 기존 기본값 0~10(생략 포함)은 다음 배포부터 1~2로 바꾸고, 다른 범위와 스케일 규칙은 유지합니다. 승인·롤백은 기존 리비전의 스케일을 바꾸지 않습니다. 활성 리비전마다 최소 복제본 비용이 발생할 수 있으므로 이전 리비전 보존 정책도 확인하세요.

기존 수동 모드와 명시 목록 대상은 운영자가 앱마다 한 번 준비합니다. [자동 준비](#자동-준비-전환과-중단) 대상에는 이 스크립트를 실행하지 않습니다. [환경 선택 규칙](../infra/environments/README.md)에 따라 경로·테넌트·구독·관리 그룹·Gateway와 배포 이력을 대조하고, 앱 ID와 `-stage` 별칭 소유권을 확인합니다. 배포 플랫폼과 앱 그룹이 먼저 필요합니다. 초기 이미지는 해당 ACR에 별도로 준비한 비민감한 8080 포트용 대기 화면입니다. 최초 승인 전에도 ACA 내부 기본 주소는 이 이미지를 제공합니다.

```powershell
$params = @{
  Profile = 'team-dev' # 등록한 인프라 프로필 이름
  App = 'dev-test'
  Image = '<acr>.azurecr.io/bootstrap@sha256:<64자리 소문자 hex>'
}
./infra/scripts/prepare-managed-app.ps1 @params
```

PowerShell 7과 Azure CLI가 필요합니다. `.env`의 `DEPLOYMENT_WORKER_JOB_NAME`에 실제 Job 이름을 지정하세요. 명령은 Worker의 대상 그룹·환경·ACR을 대조하고 해당 Job의 pull ID를 사용합니다. 기본은 조회 전용입니다.

- `MISSING`: 생성하지 않았습니다. Worker를 포함한 다른 작성자를 모두 중지하고 동명 앱이 없을 때만 `./infra/scripts/prepare-managed-app.ps1 @params -Apply -SingleWriterVerified`를 실행합니다. 스위치는 운영자의 확인이지 잠금이 아닙니다. 신규 ACA에는 `appmgr-managed=true`, `appmgr-app=<app>`, `appmgr-generation=<app>.<UUID>`, `appmgr-change=<generation>/bootstrap`을 부여합니다. `<generation>`은 세대 태그 전체 값입니다. 첫 배포에서 Worker가 이 세대를 인계합니다.
- `CONFIG_OK`: 관리 태그·초기 이미지·내부 ingress·Multiple·ID·준비된 명시적 리비전 100% 등 초기 구성만 일치합니다. 기존 동명 앱은 수정하지 않으며 자동 인수하지 않습니다. 실제 배포 이후의 리비전 상태를 검사하는 명령이 아닙니다.
- `UNSAFE_TARGET` 또는 생성 결과 불명: 재시도·삭제하지 말고 실제 대상과 작업 이력을 확인합니다. 생성 후 실패해도 리소스가 남을 수 있습니다.

결과는 환경별 `deployments.md`에 기록합니다. 명령은 RBAC·허용 목록·검증 플래그를 바꾸지 않습니다. 비운영에서 레이블·태그 왕복과 배포·승인·롤백·[삭제](#관리-앱-삭제와-복구)를 검증한 뒤에만 운영을 활성화합니다.

## 단일 작성자 운영 규칙

[운영 규칙 기반 단일 작성자](../docs/adr/0001-managed-aca-single-writer.md)를 적용합니다. 상속 권한을 유지해도 관리 ACA의 변경은 평상시 Worker만 수행합니다. Portal·CLI의 조회, 로그·메트릭 확인과 별도 플랫폼의 배포는 허용합니다. 관리 앱의 직접 이미지·환경변수·Secret·스케일·태그·리비전·트래픽 변경과 삭제는 금지합니다. Worker가 지원하지 않는 설정은 아래 절차로 인계합니다.

**활성화 전:** 각 허용 앱의 운영 담당자와 변경 경로를 정합니다. 상속 권한이 있는 사용자·그룹·서비스 주체의 담당자와 직접 변경 금지를 합의하고, CI/CD·예약 작업·Bicep/Terraform·정책 보정이 해당 앱을 수정하지 않도록 제외합니다. 활동 로그는 보조 근거이며 기록이 없다고 자동화 부재가 증명되지는 않습니다. 확인하지 못한 앱은 허용 목록에서 뺍니다.

**시험 운영 종료 시 재검토:** 시험 운영 합의는 영구 확정이 아닙니다. 운영 담당자는 직접 변경·자동화 개입, `TARGET_CHANGED`와 운영자 보류의 원인, 긴급 인계 이력, 복구 소요 시간과 감사 요구를 검토합니다. 환경별 이력에 검토일·담당자·근거와 결정(현행 유지, 감시 추가, [엄격한 RBAC로 전환](../docs/adr/0001-managed-aca-single-writer.md#엄격한-방식으로-전환하는-기준과-순서))을 남깁니다. 직접 변경 금지를 보장할 수 없으면 시험 종료를 기다리지 않고 접수를 중단합니다. 정책 변경은 별도 승인과 재검증 후 적용합니다.

**긴급 변경·최초 준비·유지보수 인계**

1. 변경 사유·담당자·대상 ARM ID 및 기존 상태를 기록합니다. 신규 접수를 닫고 기존 큐·활성 잠금·빌드·Worker 실행·ARM 비동기 작업이 끝났는지 확인한 후 Worker 재기동과 외부 자동화를 중지합니다. 플래그 변경만으로 실행 중인 작업이 취소되지 않습니다.
2. 지정한 한 명 또는 한 작업만 변경합니다. 처리 결과가 불명확하면 다음 쓰기를 멈춥니다. 긴급한 경우에도 태그나 Table 행을 임의로 고쳐 일치시키거나 잠금을 강제 삭제하지 않습니다.
3. Table 이력과 ACA 세대·변경 ID·작업 표식, 리비전별 digest, 실제 가중치와 내부 응답을 대조합니다. 불일치하면 접수를 닫은 채 [복구 절차](#운영-상태-확인과-복구)를 따릅니다. 자동 재동기화 기능은 없습니다.
4. 임시 권한을 회수하고 변경 전후 상태와 인계 종료를 기록한 뒤 Worker, Gateway 접수 순으로 재개합니다.

환경별 `deployments.md`에 정책(`operational`), 대상, 확인 일시·담당자, 자동화 제외 근거, 예외와 인계 절차를 남깁니다. `DEPLOYMENT_SINGLE_WRITER_VERIFIED=true`는 이 절차를 확인했다는 선언이지 RBAC 강제나 자동 검사가 아닙니다. 정책 선택만으로 켜지 않습니다. 권한·자동화·허용 대상이 바뀌면 다시 확인합니다.

## 운영: 기능 활성화와 인수 검증

아래는 기존 수동 준비 환경(`deploymentPolicySource=env`, `deploymentAutoPrepare=false`) 기준입니다. 신규 설치는 [최초 플랫폼 구성](app-deployment-guide.md#471-기본-개발-앱-배포-플랫폼)을 따릅니다.

최초 검증은 **운영과 분리된 Gateway·Storage·테스트 앱**에서 진행합니다. 시험 큐와 배포 Table만 바꿔도 `apps` Table은 격리되지 않습니다. 설치만으로 배포를 허용하지 않습니다.

1. **대상을 검증합니다.** 같은 구독의 `APPS_RESOURCE_GROUP`(미지정 시 `RESOURCE_GROUP`)에 고정 ACA가 있어야 합니다. `Multiple`, 명시적 리비전 100% 고정, 내부 HTTPS ingress(대상 포트 8080), 앱과 동명인 단일 컨테이너와 pull 전용 ID를 확인합니다. Gateway와 Worker에서 내부 레이블 DNS·TLS·Host, 가중치 0인 리비전과 정적 자산 접근, 레이블 교환을 검증합니다. [단일 작성자 운영 규칙](#단일-작성자-운영-규칙)을 확인합니다. 태그는 잠금이 아닙니다. Table·Blob ETag와 앱별 잠금은 유지하며 실제 ingress를 PROD·STAGE 기준으로 삼습니다. 검증 실패 시 공개 ingress로 우회하지 말고 접수를 닫습니다.
2. **플랫폼을 준비합니다.** [설치 절차](app-deployment-guide.md#471-기본-개발-앱-배포-플랫폼)에 따라 Worker와 빌드 도우미의 digest를 고정합니다. Gateway만 지정 ACR Task에 제출하고 Task 관리 ID가 Blob을 읽습니다. Worker에는 큐 처리, Table 갱신, ACR 결과 조회·이미지 pull, 고정 ACA 갱신에 필요한 권한만 줍니다. Worker의 `DEPLOYMENT_APPS_RESOURCE_GROUP_ID`와 실제 ARM ID를 대조합니다.
3. **Job 다음 Gateway 순으로 엽니다.** 두 서비스에 `DEPLOYMENT_MANAGED_APPS`(쉼표로 구분한 앱 ID, 기본 빈 값은 모두 차단), `DEPLOYMENT_ACA_TAGS_VERIFIED=true`, `DEPLOYMENT_SINGLE_WRITER_VERIFIED=true`를 동일하게 설정합니다. 두 플래그 모두 기본 `false`이며 하나라도 빠지면 차단합니다. [`deployment.bicep`](../infra/deployment.bicep)과 [`gateway.bicep`](../infra/gateway.bicep)의 입력은 `deploymentManagedApps`, `deploymentAcaTagsVerified`, `deploymentSingleWriterVerified`입니다. 큐·Table·Task가 일치하는지 확인하고 Gateway에 `deploymentEndpoints`, `gatewayBuild: { taskId, location }` 및 CLI용 `managementApiEnabled=true`를 설정합니다.
4. **첫 배포와 재배포를 확인합니다.** 앱 OID 멤버로 `gwctl apps deploy` 후 `/app/<앱 ID>-stage/`의 HTML·자산·API를 확인합니다. 비멤버 관리자도 STAGE를 배포할 수 없어야 합니다. 첫 승인 전 `/app/<앱 ID>/` 차단, 관리자 승인 후 PROD와 개발 목록 유지, 재배포 중 PROD 불변, 관리자 롤백 시 직전 운영본 복원을 대조합니다. 빈 큐의 Job 성공은 인수 검증이 아닙니다.

## 자동 준비 전환과 중단

프록시 요청 임대를 지원하지 않는 구버전 설치는 먼저 [프록시 임대 이관](#관리-앱-삭제와-복구)을 마칩니다. 아래 순서는 이관 후 자동 준비를 활성화할 때 적용합니다.

1. **범위와 비용 승인:** 신규 기본값은 `DEPLOYMENT_AUTO_PREPARE=true`입니다. 명시 목록이 비어 있어도 등록된 개발 앱의 OID 멤버가 빌드와 ACA 비용을 발생시킵니다. 쿼터와 예산, 등록 권한을 확인합니다. 초기·신규 활성 리비전마다 복제본 1~2개로, 빌드 실패 후에도 대기 화면 비용이 남습니다.
2. **격리:** 위 비운영 선행 검증을 마치고 같은 구독에서 플랫폼 환경·pull ID·Task가 있는 그룹과 다른 앱 전용 그룹을 지정합니다. 그룹 전체와 ACR 앱 저장소에 외부 쓰기를 차단합니다. GET과 PUT 사이의 경합은 태그로 막지 못합니다. Worker는 해당 그룹 ACA 읽기·쓰기, 지정 환경 read/join 및 pull 전용 ID에만 Managed Identity Operator가 필요합니다. pull ID의 초기·앱 이미지 읽기를 확인합니다. 그룹 삭제·역할 할당 권한이나 `MAINTENANCE_CLIENT_ID`를 Worker에 추가하지 않습니다.
3. **설정:** 두 검증 결과와 고정 Task·리전을 대조합니다. 신규 설치는 설치 시점 ACR 저장소 전체를 예약합니다. **기존 환경은 관리 앱 저장소까지 예약하지 않도록** 기존 예약 내역과 ACR을 대조해 비관리 저장소만 `reservedRepositories`(소문자 쉼표 목록)로 Worker 배포에 전달합니다. 새 비관리 저장소를 추가할 때도 갱신합니다. Gateway·환경·실제 Job·Worker 이미지 저장소·`bootstrap`·`ikgw-build-input`은 Bicep이 추가합니다. Worker에 `deploymentBootstrapImage`로 위에서 확인한 digest를 주고, Gateway에는 Worker 출력 `gatewayBuild`를 그대로 전달합니다. 두 이미지 모두 새 시작 인수가 필요하므로 구 템플릿 위에 이미지만 올리지 않습니다.
4. **적용:** 자동 준비를 켜면 [수동 비활성화](#온라인-리비전-비활성화)도 기본으로 켜집니다. 그룹 권한을 승인하지 않았다면 두 템플릿에 `deploymentManualDeactivate=false`를 명시합니다. 신규 접수·편집을 닫고 업로드·큐·실행을 배출한 뒤 what-if에서 그룹과 기존 앱별 할당을 대조합니다. **Worker → Gateway 전체 인스턴스 → CLI** 순으로 갱신합니다. 큐·Table·Task와 정책 일치 확인 후 접수를 엽니다. 명시 대상 또는 release가 있는 ACA 유실 시 자동 재생성하지 않습니다. 기존 직접 연결은 이관해야 합니다.
5. **비운영 인수(별도 승인, 아직 미검증):** 빈 명시 목록으로 최초 생성과 재배포 시 동일 세대 유지, 동명·별칭 충돌 차단, 생성 응답 유실 후 중복 PUT 부재를 확인합니다. 웹에서 `todo` 추가 및 해제를 각각 저장·재조회하고 배포 후 개발·STAGE 설정과 승인 전 PROD 불변을 비교합니다. 화면과 저장값을 구분하고 관리자 승인·다음 승인·롤백을 확인합니다. 환경별 `deployments.md`에 결과와 Pending Updates를 기록한 후에만 운영 적용을 검토합니다.

**복구:** `queued` 중 `deployments`의 앱 파티션 `bootstrap` 행(`provisioning` → `ready`)을 확인합니다. 생성 PUT은 한 번뿐이며 응답 유실·재전달은 원래 배포의 조회로만 복구합니다. `needsOperator`이면 잠금과 행을 보존하고 배포 ID·앱 ETag·대상 ID·세대·관리 태그·이미지 digest·리비전·트래픽과 활동 로그를 대조합니다. 준비 완료 후 실패는 동일 ETag·대상·이미지와 실제 상태가 검증될 때만 새 배포에서 재사용합니다. 변경·폐기·동명 재등록 시 행 삭제나 수동 PUT으로 우회하지 않습니다.

**중단:** 접수를 닫고 작업을 배출한 뒤 [관리자 삭제 옵션](#관리-앱-삭제와-복구)을 먼저 해제합니다. 계속 운영할 검증된 ACA만 명시 목록으로 옮깁니다. 앱별 삭제·재활성화 권한 부여를 별도 검토하고 정리는 승인된 명시 부분집합만 유지합니다. 자동 대상은 활성 리비전 롤백만 가능합니다. 자동 준비를 양쪽에서 `false`로 적용하고 권한·라우팅을 확인합니다. 자동 삭제나 트래픽 전환은 없습니다. 잔여 자원 폐기는 소유권 대조와 별도 승인 후 단일 작성자 인계 절차로만 수행합니다.

## 별도 운영자 명령

아래는 기존 별도 ID를 사용하는 고급 유지보수 명령입니다. **정책 이관·라우팅 변경에는 이 구성이 필요 없습니다.** [운영자 CLI와 기존 Worker 일회 실행](gateway-recovery-guide.md)을 사용하세요.

Worker 이미지의 `/worker`에서 실행합니다. 전용 Job에 Worker와 동일한 대상·허용 목록·검증 설정 및 `REGISTRY_TABLE_ENDPOINT`를 지정하고 **별도** `MAINTENANCE_CLIENT_ID`의 관리 ID를 연결합니다. `apps` 읽기(이관 시 쓰기), `deployments` 읽기·쓰기·삭제, 대상 ACA와 리비전 읽기가 필요합니다. 정리 시 해당 ACA에만 `Microsoft.App/containerApps/revisions/deactivate/action`을, 이미지 정리 시 전용 저장소에만 manifest 조회·삭제를 별도 승인합니다. 범위 제한 불가 시 이미지 삭제를 사용하지 않습니다. 일반 Worker에는 이미지 삭제 권한을 부여하지 않습니다.

기본 조회 전용입니다. 출력의 대상·버전·후보를 검토하고 **같은 명령에 `--apply <출력의 confirm>`**을 붙여야 적용됩니다. 변경된 계획은 다시 검토합니다. 작업 동안 해당 앱에 503이 반환될 수 있습니다.

```text
node operator.mjs migrate orders --digest sha256:<원본 digest> --developer <개발자 OID>
node operator.mjs retain orders
node operator.mjs purge-images orders --exclusive-repository <acr>.azurecr.io/orders
node operator.mjs unlock orders --stopped maintenance.<UUID>
```

이관·유지보수 중에는 Worker를 포함한 다른 작성자를 모두 중지합니다. 완료 후 운영자 쓰기 권한을 회수하고 Worker만 다시 엽니다.

- `migrate`: 요청·편집을 중지하고 이전 주소의 digest를 직접 확인합니다. 같은 digest의 `<acr>/<app>@sha256:…`가 배포된 고정 ACA를 먼저 준비합니다. 대상 소유권 확인 후 `appmgr-managed=true`, `appmgr-app=<app>`, `appmgr-generation=<app>.<새 소문자 UUID>`, `appmgr-change=<generation>/switch`를 부여합니다. 신규 준비용 `/bootstrap`이 아닙니다. live는 `prod` 100% 단독, dev는 명시적 대기 리비전 100%와 `stage` 0%입니다. live 개발자는 `--developer` 반복 지정, dev는 생략 시 기존 OID 멤버 유지입니다. 별칭 충돌·이미지·경로·앱 행 ETag를 검사하고 이전 앱 행을 `migration.*`에 보존한 후 연결만 변경합니다. 이전 ACA는 삭제하지 않습니다.
- `retain`: 단독 작성자 확인 후 30일이 지난 활성 리비전 중 PROD·STAGE·직전 PROD·최신·트래픽 지정 대상을 제외하고 비활성화합니다. 보존 한도에 따른 영구 삭제는 ACA 정책입니다. 도중 대상이 바뀌면 중단하고 계획을 다시 검토합니다.
- `purge-images`: **외부 참조와 동시 쓰기가 없는 앱 전용 저장소만** 사용합니다. 30일이 지난 태그 없는 manifest 중 모든 활성·비활성 리비전, 복구 대상, 다중 플랫폼 목록에서 참조하지 않는 digest만 재검사 후 삭제합니다. 불명확한 이미지 참조가 있으면 삭제하지 않습니다. 복원 불가이며 자동 스케줄은 설치하지 않습니다.
- `unlock`: 프로세스 종료 및 원격 변경 결과를 직접 확인한 경우에만 사용합니다. `active` 행의 `deploymentId`가 정확히 일치하고 시작 후 30분이 지난 운영자 잠금만 ETag 조건으로 해제합니다. 일반 배포·삭제 잠금은 해제하지 않습니다.

## 온라인 리비전 비활성화

비활성화는 복제본을 중지하며 ACA나 ACR 이미지를 삭제하지 않습니다. 자동 준비와 태그·단일 작성자 검증을 켠 전용 그룹에서는 `DEPLOYMENT_MANUAL_DEACTIVATE`를 생략해도 **기본 `true`**입니다. 자동 준비가 꺼진 환경은 기존 앱별 정책을 유지합니다. [설정 및 권한](../infra/README.md#리비전-비활성화-선택)을 비운영에서 검증한 뒤 적용하세요.

**앱별 등록이 필요 없다는 의미:** Gateway에 앱과 관리 `release`를 등록하는 절차가 사라지는 것은 아닙니다. 기존에는 운영자가 비활성화할 앱마다 명시 관리 목록과 정리 목록에 이름을 넣고 해당 ACA에 Worker 권한을 부여해야 했습니다. 이제 전용 그룹에 역할을 한 번 부여하면 `gwctl apps deploy`로 새 앱을 배포한 후에도 두 목록을 수정하거나 Gateway와 Worker를 다시 배포할 필요가 없습니다. 관리자는 **리비전 → 새로고침** 후 보호되지 않은 활성 리비전만 선택합니다. 대상이 없거나 목록이 최신 상태가 아니면 버튼이 보이지 않을 수 있습니다.

| 목적 | Gateway와 Worker 공통 설정 | 자동 정리 대상 |
|---|---|---|
| 모든 관리 앱의 관리자 수동 작업만 허용 | 자동 준비 환경에서 수동 옵션 생략 또는 `true`, `DEPLOYMENT_CLEANUP_APPS` 비움 | 없음 |
| 기존 앱별 정책 유지 | 수동 옵션 `false`, 정리 목록 지정 | 목록의 앱만 수동·자동 허용 |
| 전체 수동 작업과 일부 앱 자동 정리 | 수동 옵션 `true`, 정리 목록 지정 | 목록의 앱만 |

전체 수동 옵션은 전용 앱 그룹에서 자동 준비와 두 검증을 켠 경우만 사용합니다. 자동 준비를 끄기 전에 수동 옵션도 철회하세요. 관리자 삭제 옵션만으로는 버튼이 표시되지 않습니다.

1. **리비전 → 새로고침**으로 관측 시각·보호 사유를 확인합니다. PROD·STAGE·직전 PROD·최신·트래픽 또는 레이블 지정·첫 승인 전 초기 리비전은 제외합니다. 비활성 목록은 접혀 있습니다.
2. 관리자는 **비활성화** 또는 **일괄 비활성화**로 확인한 이름만 즉시 처리합니다. 개발자는 조회만 가능합니다. 등록 변경 시 새 목록에서 다시 확인합니다. 작업당 최대 50개이며 처리 후 남은 대상을 다시 확인합니다.
3. 자동 정리 목록의 앱에 한해 Gateway는 시작 시와 5분마다 성공한 전환과 일일 정리 시점을 확인합니다. Worker는 보호가 풀린 것을 처음 관측한 뒤 24시간부터 정리합니다. 다시 보호되면 시간을 초기화합니다. 최초 승인 후 보호가 풀린 Bootstrap은 대기하지 않습니다. 표시 시각은 실행 예약이 아닙니다.
4. `deployments`에서 `deactivate`(관리자) 또는 `cleanup`(자동)의 작업 ID·요청자와 `workerStateJson.results`를 확인합니다. 일반 완료 작업의 보존 기간은 30일입니다. 일부 성공 후 실패할 수 있습니다. `DEACTIVATION_PENDING`이면 Worker가 `needsOperator`로 보류하고 앱 잠금을 유지합니다. 실제 활성 여부와 활동 로그를 대조하고 요청을 반복하거나 잠금을 임의로 삭제하지 마세요.

## 관리 앱 삭제와 복구

관리자와 개발자 화면에서 **리비전**을 펼치면 저장된 목록과 마지막 관측 시각, 역할·가중치가 표시됩니다. 새 관측이 필요할 때만 **새로고침**을 누릅니다. 배포·승인·롤백·삭제는 진행 중인 목록 갱신을 대체하지만 다른 변경이나 운영자 보류는 대체하지 않습니다. `stale`은 이전 완전본, `error`는 완전본 없이 조회 실패, `mismatch`는 실제 트래픽과 등록 상태 불일치입니다. 불일치 시 전환을 중단하고 원인을 확인한 뒤 새로고침합니다.

승인·롤백 시 Worker는 `history.<작업 ID>`에 직전 운영 리비전·digest·게시 설정을 새로 기록합니다. `release.historyId`로 연결된 기록만 복구에 사용합니다. 애플리케이션의 추가 전용 기록이지 Storage 관리자에 대한 WORM 보장은 아닙니다. 이력 없는 구버전은 다음 정상 승인 전까지 롤백을 차단합니다.

[운영 규칙](#단일-작성자-운영-규칙)을 확인한 환경에서만 `deploymentSingleWriterVerified=true`를 설정합니다. 기본은 `false`입니다. 비활성 직전 PROD는 앱별 `activate/action` 권한으로 해당 digest만 재활성화하고 트래픽·건강·응답을 재확인합니다. 대상 누락·검사 실패 시 운영 전환을 중단합니다.

**프록시 임대 이관(임대 미지원 구버전만):** 이관이 끝날 때까지 Gateway와 Worker 모두 `DEPLOYMENT_AUTO_PREPARE=false`를 유지합니다. 모든 Gateway를 먼저 갱신하고 구버전 요청을 배출한 뒤 Worker를 갱신합니다. 자동 준비를 켜려면 이관 완료 후 별도로 [자동 준비 전환 절차](#자동-준비-전환과-중단)를 따릅니다.

관리 앱 프록시는 `request.*` 행을 요청마다 기록하고 약 30초마다 120초 임대를 갱신합니다. 갱신 실패 시 연결을 닫습니다. Worker는 전환·삭제 전에 약 60초간 기다리며 만료된 행만 ETag 조건으로 회수합니다. 긴 스트림이 남으면 `DRAIN_TIMEOUT`입니다. 강제 잠금 삭제 대신 연결 종료·재전달 상태를 확인합니다.

**삭제는 복구할 수 없습니다.** 새 배포와 업로드를 중지하고 진행 요청·작업을 배출한 뒤 Web 관리자(`Gateway.Admin`)가 앱 ID와 PROD·STAGE 전체 삭제를 확인합니다. 202는 접수이지 삭제 완료가 아닙니다. 명시 목록의 앱은 기존 앱별 권한을 사용합니다. 목록에서 제외한 앱의 기존 할당은 별도로 회수합니다.

**자동 준비 앱의 관리자 삭제** (`DEPLOYMENT_AUTO_DELETE`, 기본 `false`): 한 번 설정하면 기존·신규 관리 앱마다 명시 목록에 추가할 필요가 없습니다. 자동 폐기 기능이 아닙니다.

1. 같은 구독의 전용 앱 그룹에 관리 ACA만 있는지 확인합니다. 전체 리소스와 등록 `release`의 ID·세대·변경 태그·트래픽을 대조하고 직접 배포 앱, 플랫폼, 외부 작성자나 불명확한 대상이 있으면 중단합니다. 그룹 역할은 태그로 제한되지 않습니다.
2. 비운영에서 자동 준비와 두 검증 플래그를 켜고 `deploymentAutoDelete=true`로 what-if를 확인합니다. 삭제만 승인한 경우 `deploymentManualDeactivate=false`를 양쪽에 명시합니다. 삭제 역할은 전용 앱 그룹 범위 `Microsoft.App/containerApps/delete` 단일 작업만 포함합니다. 그룹 자체 삭제·리비전 활성화·정리·역할 할당 권한은 포함하지 않습니다.
3. 접수 중단·배출 후 역할과 Worker, Gateway 순서로 적용합니다. 폐기용 앱에서 개발자 거절, 관리자 확인, ACA 부재와 등록 정리, 동명 신규 세대 배포, 다른 앱 보존을 검증한 뒤 운영에 적용합니다. 최초 준비 실패로 `release`가 없는 경우에는 운영자 인계 절차를 사용합니다.
4. 철회 시 Gateway에서 먼저 끄고 진행 중인 삭제와 미확정 작업을 대조한 뒤 Worker에서도 끕니다. 증분 배포는 기존 역할을 지우지 않으므로 Worker ID·앱 그룹 범위·역할 이름(`App Manager auto delete <그룹별 식별자>`)을 확인해 이번 전용 그룹 삭제 역할 할당만 회수합니다. 기존 앱별 할당은 유지합니다.

삭제 중에는 앱 잠금으로 양쪽 접근과 신규 배포를 막습니다. Worker는 삭제 직전 ARM ID·관리 태그·실제 트래픽을 재조회해 Table의 세대·변경 ID와 저장 상태를 대조하고, 삭제 후 ACA 부재를 확인해야 목록과 앱 행을 지웁니다. 응답 유실이나 결과 불명 시 DELETE를 반복하지 않습니다. 실패 시 잠금은 유지됩니다. 권한·대상·저장 행과 작업 체크포인트를 확인하고 임의로 잠금을 지우거나 같은 이름의 앱을 만들지 마세요. 삭제 작업 기록과 ACR 이미지는 남습니다.

삭제 요청 후 Worker는 3초 간격으로 최대 31회 ACA 부재를 확인합니다. `DELETE_PENDING` 또는 `REMOTE_INDETERMINATE`로 운영자 확인이 필요하면 작업 ID로 삭제 의도와 Azure 작업 이력을 대조합니다. 관리자 화면의 상태 조회가 끝나도 서버 작업이 취소되지는 않습니다.

## 관리 앱 정책 이관과 원복

1. 접수를 중지하고 작업과 잠금을 배출합니다. 기존 두 목록과 자동 준비 설정을 보관하고 실제 ACA 소유 태그·세대·앱 행과 대조합니다. 목록에만 있고 대상이 없는 앱은 자동 등록하지 않습니다.
2. [운영자 PC에서](gateway-recovery-guide.md) `node operator.mjs policy-import <app> --auth cli --provisioning automatic`을 실행합니다. 수동 준비 앱은 `manual`을 사용합니다. 기존 앱별 비활성화 역할을 확인한 수동 앱만 `--cleanup-authorized`를 추가하고 기존 정리 대상이면 `--auto-cleanup`도 추가합니다. 이 명령은 Azure 권한을 부여하지 않습니다. Bicep의 앱별 역할 입력은 런타임 목록과 별도로 유지합니다.
3. 계획의 대상·세대·ETag와 정책을 확인하고 같은 명령에 `--apply <confirm>`을 추가합니다. 모든 관리 앱을 재조회한 뒤 Worker → Gateway 순으로 `deploymentPolicySource=registry`(`DEPLOYMENT_POLICY_SOURCE=registry`)를 적용합니다. 두 서비스가 일치할 때만 접수를 재개합니다. 기존 release에 정책이 없으면 배포가 차단됩니다.
4. 원복 시 다시 접수를 중지하고 배출합니다. 전환 후 추가된 앱과 변경된 정리 승인까지 대조하여 양쪽 목록을 복원하고 두 서비스를 `env`로 되돌립니다. 정책 행과 배포 이력은 삭제하지 않습니다. 라우팅 방식의 원복은 별도입니다.

## 관리 앱 라우팅 변경과 원복

[비운영 인수 기준과 원복 판단표](../docs/superpowers/specs/2026-12-24-reversible-revision-routing-design.md#라우팅-방식-원복)를 먼저 확인하세요. Azure 비운영 왕복 시험 전 운영 활성화 금지입니다. 관리자 화면의 **롤백**은 앱 버전만 바꿉니다.

1. 환경을 대조하고 기존 이미지 digest와 트래픽을 보존하세요. 변경 접수와 정리를 중지하고 작업을 배출합니다. 모든 Gateway와 Worker에 호환 이미지를 배포한 뒤 구버전 복제본·실행이 없는지 확인합니다. Gateway의 `GATEWAY_STATIC_UPSTREAM_SUFFIX`와 내부 DNS·TLS 및 리비전 직접 연결을 검증합니다.
2. [기존 Worker 일회 실행](gateway-recovery-guide.md)으로 아래 명령에 `--auth worker`를 추가합니다. 지정한 앱 하나만 대상으로 하며 자동 준비·삭제·정리 작업은 허용하지 않습니다. 영구 명령이나 역할을 변경하지 마세요.
3. `/worker`에서 `node operator.mjs route-revision <app>`으로 계획을 검토하고 같은 명령에 `--apply <confirm>`을 붙입니다. 원복은 `route-legacy`로 동일하게 진행합니다. 도구는 역할별 실제 ACA 트래픽·digest와 두 경로의 HTML·참조 자산 지문을 비교합니다. 동일 빌드의 재배포는 지문만으로 구별되지 않으므로 ACA 리비전 이름과 가중치도 대조합니다.
4. `awaitingFleetVerification`은 완료가 아닙니다. 앱 행이 바뀌었지만 변경 잠금이 남아 있습니다. 각 복제본에서 인증된 페이지·API 요청을 실행해 `routing: <app> <owner> version=… replica=…` 로그, 실제 경로와 권한을 확인합니다. 이전 Worker 실행이 0개이고 트래픽을 받는 모든 복제본이 새 버전을 보고한 경우에만 `node operator.mjs route-confirm <app> --fleet-verified <owner>`로 배출과 재검사를 마치고 잠금을 해제합니다. 이 옵션은 운영자의 확인이며 Azure 복제본 목록을 자동 조회하지 않습니다.
5. 중단 시 `deployments`의 해당 앱 `active` 행에서 `deploymentId`(owner)를 확인하세요. 이미 목표 앱 행이 저장됐으면 4단계를 재개합니다. 저장 **전**에 중단됐고 기존 실행이 종료됐을 때만 `node operator.mjs route-cancel <app> --stopped <owner>`로 검토 후 `--apply <confirm>`을 붙여 취소합니다. 취소 응답이 유실되고 잠금이 남아 있으면 계획부터 다시 조회합니다. 불일치 시 강제 해제하지 마세요. 모든 앱의 원복 확인과 이전 자산 호환 기간 종료 전에는 구버전 이미지를 투입하지 마세요.

## 운영: 상태 확인과 복구

관리자 앱 목록의 **배포 상태**에서 라우팅 방식과 진행 중인 작업을 확인합니다. 목록을 다시 불러오면 30분 이상 지속된 잠금, 운영자 확인 필요, 최근 30분 안에 실패한 작업도 표시됩니다. 진행 중인 작업이 있으면 최근 실패보다 우선합니다. 최근 실패 표시는 이후 성공 여부를 뜻하지 않습니다.

Gateway는 시작 시와 5분마다 `alert: "deployment"` JSON 로그를 남깁니다. `kind: "failed"`는 이전 점검 이후 실패, `kind: "needsOperator"`는 운영자 확인 필요, `longRunning: true`는 30분 이상 잠금입니다. 지속 중인 경보는 반복될 수 있습니다. 자동 잠금 해제나 외부 알림 발송은 하지 않습니다.

**전환 측정:** 로그인한 관리자가 PROD와 STAGE 양쪽을 조회할 수 있는 게시 앱에서 **승인·롤백 중 응답 측정**을 켜고 승인 또는 롤백합니다. 작업 완료까지 탭을 전면에 둡니다. 브라우저가 접수 후 상태 조회 종료까지 두 페이지를 1초 간격으로 GET합니다. 응답 대기 중에는 같은 경로를 중복 호출하지 않습니다. 최초 게시에는 적용하지 않습니다.

역할별 요청 수, 실패율, HTTP 503, 연결 오류, p95(밀리초)를 기록하세요. 5초 제한, 리디렉션, 200 이외 응답 또는 HTML이 아닌 응답은 실패입니다. 503과 연결 오류는 실패의 부분집합입니다. 이 수치는 해당 브라우저의 페이지 표본이며 API·자산·권한 및 리비전 일치 여부는 별도 확인합니다. 측정 결과는 화면에만 표시되고 배포 성공 판정에는 영향을 주지 않습니다.

기본 `legacy`에서는 배포·승인·롤백의 `linking` 중 해당 앱의 PROD·STAGE 웹 및 API 새 요청에 `503 DEPLOYMENT_ACTIVE`를 반환합니다. `revision`에서는 정상 전환 중 같은 세대·버전의 요청을 계속 처리합니다. 삭제나 미확정 전환 등으로 차단이 지속되면 아래 작업 상태와 태그를 대조하세요.

Worker는 PATCH 직전 대상을 재조회하고 결과를 실제 ingress·태그와 대조합니다. 설정이 바뀌었거나 결과를 확정할 수 없으면 덮어쓰지 말고 다음 두 태그를 Table의 세대·변경 ID 및 작업 체크포인트와 비교하세요.

- `appmgr-change`는 마지막 **라우팅 변경** ID입니다. 초기 `<generation>/bootstrap` 또는 이관 `<generation>/switch`에서 시작해 전환 시 `<deploymentId>/switch`로 바뀝니다. 리비전 생성 시에는 유지하고 복원 시에는 전환 전 값으로 되돌립니다.
- `appmgr-operation`은 각 **PATCH**를 구분합니다. `<deploymentId>/revision`, `<deploymentId>/switch`, `<deploymentId>/restore` 중 하나입니다. 복원 후에도 이 표식은 `/restore`로 남으므로 두 태그가 달라도 그 자체로 오류는 아닙니다.

먼저 **같은 Gateway 프로필과 배포 ID**로 `gwctl deployments status <배포 ID>` 및 `gwctl deployments logs <배포 ID>`를 실행합니다. CLI 로그는 상태 이벤트이며 ACA·ACR 원본 로그는 아닙니다. 운영자는 배포 Table 행과 ACA Job 실행 기록을 함께 봅니다.

관리자 승인·롤백은 [관리 API](registry-app-api-registration-guide.md#12-관리-api-참조)의 `GET /gw/api/apps/{app}/operations/{id}`로 확인합니다. `202`는 접수이며 성공을 뜻하지 않습니다.

| 증상 | 확인할 곳과 대응 |
| --- | --- |
| `awaitingUpload` 또는 업로드 실패 | 접수 전 단계입니다. 티켓 만료, 선택한 업로드 방식의 네트워크 경로와 Blob 쓰기 권한을 확인합니다. 자동으로 다른 방식으로 전환되지는 않습니다. |
| `queued`에서 진행되지 않음 | Gateway와 Job이 같은 큐·배포 Table을 보는지, 이벤트 트리거와 Job 이미지 pull이 정상인지, Job 관리 ID의 큐·Table 권한이 맞는지 확인합니다. |
| `building`에서 멈춤 | Gateway의 지정 Task 제출 권한, Task 관리 ID의 Blob 읽기, TaskRun·Run 결과를 확인합니다. 같은 작업의 TaskRun을 다시 제출하지 않습니다. |
| `failed` | 배포 오류 코드, 허용 목록·검증 설정, 요청자 OID 멤버십, 대상 그룹·환경·pull ID, 내부 HTTPS 응답을 확인합니다. |
| `REVISION_PROBE_FAILED` | 트래픽 전환 전 대상 리비전의 HTML·자산 검증에 실패했습니다. 복제본이 0개인 경우 기동 시간을 확인하세요. Worker는 첫 HTML 요청이 15초 후 시간 초과된 경우에만 한 번 더 요청합니다. HTTP 오류나 잘못된 자산은 재시도하지 않습니다. |
| `ROUTE_PROBE_FAILED` | 전환 후 경로 검증 실패입니다. 실제 트래픽과 등록 상태가 복원됐는지 먼저 대조하세요. 두 번째 승인부터 이전 PROD가 STAGE로 이동할 때 복제본이 0개일 수 있습니다. UPD-20261220-04 적용 시 이 STAGE 레이블의 첫 HTML 요청이 15초 후 시간 초과된 경우에만 한 번 더 요청합니다. HTTP 오류나 자산 실패, 반복 시간 초과는 기존 복원 절차를 따릅니다. |
| `needsOperator`, 활성 잠금이 남음 | 자동 재접수나 잠금 삭제부터 하지 않습니다. TaskRun·Run의 digest, 고정 ACA의 리소스 ID·리비전·레이블·트래픽, 앱 행의 `release`·ETag와 작업 체크포인트를 비교합니다. 결과를 확정하기 전까지 후속 변경을 중단합니다. |

임대 유실(`LEASE_LOST`) 자체는 종료 상태가 아닙니다. 큐 가시성과 임대가 만료되면 기존 ID의 체크포인트에서 재개할 수 있으므로 새 배포를 넣거나 임대를 강제로 해제하지 않습니다.

## 운영: Job 업데이트

[Gateway 배포 워크플로](../.github/workflows/deploy.yml)는 Worker Job 이미지를 업데이트하지 않습니다. Worker 변경 창에는 새 배포 제출을 중단하고, 대기·실행 중인 배포와 미해결 잠금이 없는지 대조합니다. 현재 Job 이름·관리 ID·이미지 digest·큐와 Table 설정을 기록하고, `what-if`를 검토한 뒤 같은 Job의 `workerImage`를 검증한 digest로 교체합니다. 이전 이미지로 돌아갈 때도 기존 상태와 설정이 호환되는지 확인합니다. **Job 이미지 롤백은 이미 연결된 앱 주소를 되돌리지 않습니다.**

현재 STAGE·PROD, 직전 운영본과 진행 중인 작업의 리비전·이미지·설정을 보존합니다. 검증한 배포·전환·롤백은 Git에 포함하지 않는 로컬 [환경별 `deployments.md`](../infra/environments/README.md)에 기록합니다.
