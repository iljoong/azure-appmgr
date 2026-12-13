#!/usr/bin/env bash
set -euo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$script_dir/verify-common.sh"

usage='레거시 what-if 전용: bash infra/scripts/verify-aca-deploy.sh <build.json>
환경 변수: ACA_RESOURCE_GROUP, ACA_ENVIRONMENT, APP_PULL_IDENTITY_ID(전체 리소스 ID), ACA_WORKLOAD_PROFILE(선택).
--apply는 차단되었습니다. 현행 운영 절차는 infra/scripts/verify-aca-deploy.ps1을 사용하세요.'
if [[ ${1:-} == --help || ${1:-} == -h ]]; then printf '%s\n' "$usage"; exit 0; fi
if [[ ${1:-} == --apply ]]; then fail "$usage"; fi
[[ $# == 1 ]] || fail "$usage"
require_commands az jq

log "ACR 빌드 결과 읽기: $1"
build=$(<"$1")
app=$(jq -er '.app' <<< "$build")
subscription=$(jq -er '.subscriptionId' <<< "$build")
registry=$(jq -er '.registryName' <<< "$build")
registry_group=$(jq -er '.registryResourceGroup' <<< "$build")
login_server=$(jq -er '.loginServer' <<< "$build")
run_id=$(jq -er '.runId' <<< "$build")
digest=$(jq -er '.digest' <<< "$build")
valid_app "$app" && valid_guid "$subscription" && valid_group "$registry_group" &&
  valid_host "$login_server" && valid_digest "$digest" &&
  [[ $registry =~ ^[a-zA-Z0-9]{5,50}$ && $run_id =~ ^[a-zA-Z0-9][a-zA-Z0-9-]*$ ]] ||
  fail 'ACR 검증 결과의 앱, 구독, ACR, run ID 또는 digest가 유효하지 않습니다.'

group=${ACA_RESOURCE_GROUP:-}
environment=${ACA_ENVIRONMENT:-}
pull_id=${APP_PULL_IDENTITY_ID:-}
valid_group "$group" && [[ $environment =~ ^[a-zA-Z0-9][a-zA-Z0-9-]*$ &&
  $pull_id =~ ^/subscriptions/[[:xdigit:]-]+/resourceGroups/[^/]+/providers/Microsoft.ManagedIdentity/userAssignedIdentities/[^/]+$ ]] ||
  fail 'ACA_RESOURCE_GROUP, ACA_ENVIRONMENT, APP_PULL_IDENTITY_ID(전체 리소스 ID)를 지정하세요.'

target=(--subscription "$subscription" --resource-group "$group")
log "Container App 중복 확인: $group/$app"
apps=$(azure containerapp list "${target[@]}" -o json)
jq -e --arg app "$app" 'type == "array" and all(.[]; (.name | ascii_downcase) != $app)' <<< "$apps" >/dev/null ||
  fail '기존 Container App을 덮어쓰지 않습니다. 새 검증 앱 ID를 사용하세요.'
log "ACA 환경 조회: $group/$environment"
environment_info=$(azure containerapp env show "${target[@]}" --name "$environment" -o json)
location=$(jq -er '.location | strings | select(length > 0)' <<< "$environment_info")

run_suffix=${run_id//-/}
suffix=$(jq -nr --arg suffix "verify-${run_suffix:0:16}" '$suffix | ascii_downcase')
revision="${app}--${suffix}"
app_id="/subscriptions/$subscription/resourceGroups/$group/providers/Microsoft.App/containerApps/$app"

cd -- "$script_dir/../.."
deployment=(--name "$app-$suffix" "${target[@]}" --template-file infra/app.bicep --parameters
  "appName=$app" "environmentName=$environment" "location=$location" "registryName=$registry"
  "registryResourceGroup=$registry_group" "pullIdentityId=$pull_id" "imageDigest=$digest"
  "workloadProfileName=${ACA_WORKLOAD_PROFILE:-}" "revisionSuffix=$suffix")
log "ACA what-if 실행: $group/$app ($location, $revision)"
preview=$(azure deployment group what-if "${deployment[@]}" --mode Incremental --no-pretty-print --result-format ResourceIdOnly -o json)
jq '(.changes // .properties.changes) | map(select(.changeType != "Ignore" and .changeType != "NoChange"))' <<< "$preview" >&2
jq -e --arg id "$app_id" '
  .status == "Succeeded" and
  ((.changes // .properties.changes) | map(select(.changeType != "Ignore" and .changeType != "NoChange")) |
    length == 1 and .[0].changeType == "Create" and (.[0].resourceId | ascii_downcase) == ($id | ascii_downcase))
' <<< "$preview" >/dev/null || fail 'what-if에서 지정한 테스트 앱 생성 외의 변경이 감지됐거나 결과를 확인할 수 없습니다.'
log 'ACA what-if 확인 완료: 지정한 테스트 앱 생성 외 변경 없음.'
