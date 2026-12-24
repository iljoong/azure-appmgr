# 관리 앱 이관과 장애 복구

일반 배포·승인·롤백은 기존 Gateway와 이벤트 Worker가 처리합니다. **전용 Job이나 새 관리 ID는 만들지 않습니다.** 앱 버전 문제는 관리자 화면에서 롤백합니다. 아래 절차는 기존 앱 이관, 라우팅 자체의 장애 또는 자동 복구가 멈췄을 때만 사용합니다.

## 1. 변경 전 확인

[환경 선택 규칙](../infra/environments/README.md)에 따라 `.env`, 이력, `az account show`의 테넌트·구독과 대상 그룹, 이미지 digest를 대조합니다. 아래 변수는 검증한 환경에서 지정합니다. `$rg`는 Gateway 그룹이고 `$appsRg`는 관리 앱 그룹입니다.

```powershell
az account show --query '[tenantId,id]'
az containerapp job execution list -g $rg -n $worker --query '[].[name,properties.status]'
az containerapp show -g $appsRg -n $app --query 'properties.configuration.ingress.traffic'
az containerapp revision list -g $appsRg -n $app -o table
az storage entity query --account-name $storage --auth-mode login --table-name deployments `
  --filter "PartitionKey eq '$app' and RowKey eq 'active'" --select deploymentId action startedAt
```

변경 접수와 정리를 중지하고 비가시 메시지를 포함한 큐, Worker 실행, ACR 빌드와 진행 중 작업을 대조합니다. 실행 중인 작업이 있으면 기다립니다. 진단 시 기존 잠금은 보존합니다. 운영 기록에는 변경 전후 상태, 실행 ID와 결과를 남기되 인증 정보나 앱 행 전체를 남기지 않습니다.

## 2. 기존 앱 정책 이관 (앱별 한 번)

운영자 PC에서 `az login` 후 `gateway-worker` 디렉터리에서 실행합니다. 대상 ACA 읽기, `apps` 행 읽기·갱신 및 `deployments` 잠금 행 읽기·추가·삭제 권한이 필요합니다. 권한이 부족하면 중단합니다. 아래 예는 자동 준비 앱입니다.

```powershell
$job = az containerapp job show -g $rg -n $worker --only-show-errors | ConvertFrom-Json
if (!$job.id) { throw 'Worker not found' }
$job.properties.template.containers[0].env |
  Where-Object name -Match '^(REGISTRY_TABLE_ENDPOINT|DEPLOYMENT_(APPS_RESOURCE_GROUP_ID|ACA_ENVIRONMENT_ID|ACA_DOMAIN|ACA_TAGS_VERIFIED|SINGLE_WRITER_VERIFIED|ACR_TASK_ID|ACR_LOGIN_SERVER|PULL_IDENTITY_ID|RESERVED_APPS))$' |
  ForEach-Object { Set-Item "env:$($_.name)" $_.value }
node operator.mjs policy-import $app --auth cli --provisioning automatic
# 대상 ARM ID, 세대, change, ETag와 정책을 검토한 뒤 출력된 confirm 사용
node operator.mjs policy-import $app --auth cli --provisioning automatic --apply $confirm
```

`PLAN_CHANGED`면 새 계획부터 검토합니다. `POLICY_EXISTS`면 덮어쓰지 말고 실제 값을 확인합니다. 수동 앱과 모드 전환은 [정책 이관과 원복](gateway-worker-guide.md#관리-앱-정책-이관과-원복)을 따릅니다. 이관은 라우팅을 바꾸지 않습니다.

## 3. 내부 경로 검증과 비상 원복

기존 Worker 이미지로 **한 번의 실행만** 시작합니다. `az containerapp job update`로 명령을 바꾸지 않습니다. 아래 함수는 단일 컨테이너 Job의 현재 설정을 복사하고 실행 명령만 바꿉니다. Job 시작 권한은 관리 ID를 사용할 수 있는 운영자에게만 허용합니다. CLI와 달리 내부 주소를 호출할 수 있습니다.

```powershell
function Start-RouteCheck([string[]]$Options) {
  $job = az containerapp job show -g $rg -n $worker --only-show-errors | ConvertFrom-Json
  $template = $job.properties.template
  if (!$job.id -or $template.containers.Count -ne 1) { throw 'Check Worker' }
  if ($template.volumes -or $template.initContainers) { throw 'Unsupported Worker template' }
  $c = $template.containers[0] | Select-Object name,image,env,resources
  $c | Add-Member command @('node') -Force
  $c | Add-Member args (@('operator.mjs','--auth','worker') + $Options) -Force
  $file = New-TemporaryFile
  try {
    @{ containers = @($c) } | ConvertTo-Json -Depth 40 | Set-Content $file -Encoding utf8NoBOM
    az rest --method post --url "https://management.azure.com$($job.id)/start?api-version=2024-03-01" `
      --body "@$file" --headers Content-Type=application/json --query name -o tsv
  } finally { Remove-Item -LiteralPath $file.FullName }
}
Start-RouteCheck @('route-revision',$app)
az containerapp job logs show -g $rg -n $worker --execution $execution --container worker --tail 80
```

각 실행 이름을 `$execution`에 기록하고 종료 상태와 로그를 확인합니다. 로그가 없으면 환경의 콘솔 로그에서 실행 이름으로 조회합니다. **계획 검토 전 적용 금지.** 대상·세대·역할별 digest·응답이 맞으면 `Start-RouteCheck @('route-revision',$app,'--apply',$confirm)`을 실행합니다. 원복은 두 명령의 `route-revision`을 `route-legacy`로 바꿉니다. 원복하면 승인 중 요청 차단도 재개됩니다.

`awaitingFleetVerification`이면 아직 잠긴 상태입니다. [복제본별 검증과 확정](gateway-worker-guide.md#관리-앱-라우팅-변경과-원복)을 완료한 후에만 `Start-RouteCheck @('route-confirm',$app,'--fleet-verified',$owner)`를 실행합니다. 저장 전 중단은 원래 실행 종료와 앱 행 불변을 확인하고 `route-cancel`에 `--stopped`와 owner를 지정해 계획 검토 후 적용합니다. 저장 후에는 취소하지 말고 검증을 재개합니다.

## 4. 장애별 판단

| 증상 | 확인과 조치 |
| --- | --- |
| Worker 종료·응답 유실 | 실행·임대와 체크포인트를 조회합니다. 재전달이 원래 작업을 복구 중이면 새 작업을 제출하지 않습니다. |
| `needsOperator` 또는 잠금 지속 | [상태 확인과 복구](gateway-worker-guide.md#운영-상태-확인과-복구)에 따라 실제 ACA 태그·세대·리비전·가중치와 Registry `release`, 이력, 작업 ID를 대조합니다. 결과가 불명확하면 변경 중지 상태로 인계합니다. |
| 외부 변경·불일치 | Azure 활동 로그와 마지막 확정값을 대조합니다. 쓰기 주체를 격리하고 [단일 작성자 절차](gateway-worker-guide.md#단일-작성자-운영-규칙)를 따릅니다. |
| 직접 주소 오류·503 지속 | 내부 DNS·TLS, 대상 리비전 상태, Gateway 모드와 권한을 확인합니다. 두 경로의 동등성이 검증될 때만 3절로 원복합니다. 검증 자체가 실패하면 강제 전환하지 않습니다. |
| Gateway 장애 | 직전 **호환** 리비전의 상태와 설정을 확인하고 [배포 가이드](app-deployment-guide.md)에 따라 트래픽을 복원합니다. 직접 모드가 남은 상태에서 미지원 이미지로 복귀하지 않습니다. |

복구 후 PROD·STAGE의 인증된 페이지와 해시 자산, 허용·거부 API, 실제 리비전과 잠금 해제를 확인하고 접수를 재개합니다. 큐 비우기, 일반 작업 잠금 삭제, Registry 백업 덮어쓰기, 무조건적인 ACA 재요청은 금지합니다.
