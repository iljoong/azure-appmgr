#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/verify-common.sh"

usage='사용법: bash infra/scripts/verify-acr-blob-build.sh --apply <앱 ID> <Blob 파일명.tar.gz>
환경 변수: AZURE_SUBSCRIPTION_ID, ACR_NAME, STORAGE_ACCOUNT, ACR_TASK_NAME(기본: build-private-blob).
upload 컨테이너의 새 앱 소스를 사전 등록한 Task로 빌드하고 결과를 JSON으로 출력합니다.'
if [[ ${1:-} == --help || ${1:-} == -h ]]; then printf '%s\n' "$usage"; exit 0; fi
[[ $# == 3 && $1 == --apply ]] || fail "$usage"

app=$2
blob=$3
subscription=${AZURE_SUBSCRIPTION_ID:-}
registry=${ACR_NAME:-}
storage=${STORAGE_ACCOUNT:-}
task=${ACR_TASK_NAME:-build-private-blob}
valid_app "$app" || fail 'Container App에 사용할 수 있는 테스트 앱 ID를 지정하세요.'
[[ $blob =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*\.tar\.gz$ ]] ||
  fail 'SAS URL이나 경로가 아닌 upload 컨테이너의 Blob 파일명만 지정하세요.'
valid_guid "$subscription" || fail 'AZURE_SUBSCRIPTION_ID에 구독 GUID를 지정하세요.'
[[ $registry =~ ^[a-zA-Z0-9]{5,50}$ && $storage =~ ^[a-z0-9]{3,24}$ && $task =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ]] ||
  fail 'ACR_NAME, STORAGE_ACCOUNT, ACR_TASK_NAME을 확인하세요.'
require_commands az jq
poll_settings 1800

source_url="https://${storage}.blob.core.windows.net/upload/${blob}"
registry_info=$(azure acr show --name "$registry" --subscription "$subscription" -o json)
registry_group=$(jq -er '.resourceGroup' <<< "$registry_info")
login_server=$(jq -er '.loginServer' <<< "$registry_info")
valid_group "$registry_group" && valid_host "$login_server" || fail 'ACR 리소스 그룹이나 로그인 서버를 확인할 수 없습니다.'

acr_target=(--registry "$registry" --resource-group "$registry_group" --subscription "$subscription")
task_info=$(azure acr task show "${acr_target[@]}" --name "$task" -o json)
jq -e '.status == "Enabled" and (.identity.type // "" | test("SystemAssigned|UserAssigned"))' \
  <<< "$task_info" >/dev/null || fail '활성 상태이며 관리 ID가 연결된 전용 ACR Task가 필요합니다.'

repos=$(azure acr repository list --name "$registry" --subscription "$subscription" -o json)
jq -e --arg app "$app" 'type == "array" and index($app) == null' <<< "$repos" >/dev/null ||
  fail '기존 ACR 이미지 저장소를 덮어쓰지 않습니다. 새 검증 앱 ID를 사용하세요.'

printf 'ACR Task %s/%s 실행: %s → %s\n' "$registry" "$task" "$source_url" "$app" >&2
run_id=$(azure acr task run "${acr_target[@]}" --name "$task" \
  --set "blob_url=$source_url" --set "image_name=$app" --no-wait --query runId -o tsv)
run_id=${run_id%$'\r'}
[[ $run_id =~ ^[a-zA-Z0-9][a-zA-Z0-9-]*$ ]] || fail 'ACR 실행 ID를 확인할 수 없습니다. 중복 실행 전에 ACR 기록을 확인하세요.'
printf 'ACR runId: %s\n' "$run_id" >&2

deadline=$((SECONDS + verify_timeout))
while :; do
  result=$(azure acr task show-run "${acr_target[@]}" --run-id "$run_id" -o json)
  status=$(jq -er --arg run "$run_id" 'select(.runId == $run) | .status' <<< "$result") ||
    fail "ACR run $run_id 상태를 확인할 수 없습니다."
  case "$status" in
    Succeeded) break ;;
    Failed|Canceled|Cancelled|Error|Timeout|TimedOut) fail "ACR run $run_id 실패($status). az acr task logs로 확인하세요." ;;
  esac
  wait_for_poll "$deadline" || fail "ACR run $run_id 확인 시간 초과. 실행은 취소되지 않았습니다."
done

digest=$(jq -er --arg registry "$login_server" --arg app "$app" --arg run "$run_id" '
  [.outputImages[]? | select(.registry == $registry and .repository == $app and .tag == $run) | .digest]
  | select(length == 1) | .[0]
' <<< "$result") || fail "ACR run $run_id 의 실행별 이미지 출력을 확인할 수 없습니다."
valid_digest "$digest" || fail "ACR run $run_id 에 유효한 이미지 digest가 없습니다."
published=$(azure acr repository show --name "$registry" --subscription "$subscription" \
  --image "$app:$run_id" --query digest -o tsv)
[[ ${published%$'\r'} == "$digest" ]] || fail "ACR run $run_id 결과와 게시된 이미지 digest가 일치하지 않습니다."

jq -n --arg app "$app" --arg runId "$run_id" --arg sourceUrl "$source_url" \
  --arg subscriptionId "$subscription" --arg registryName "$registry" --arg registryResourceGroup "$registry_group" \
  --arg loginServer "$login_server" --arg digest "$digest" \
  '{app: $app, runId: $runId, sourceUrl: $sourceUrl, subscriptionId: $subscriptionId,
    registryName: $registryName, registryResourceGroup: $registryResourceGroup, loginServer: $loginServer, digest: $digest}'
