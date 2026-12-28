#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/verify-common.sh"

usage='사용법: bash infra/scripts/verify-gateway-link.sh --profile <profile> [--apply] <aca.json>
환경 변수: GATEWAY_ORIGIN(https://호스트).
기본 동작은 변경 미리 보기입니다. --apply는 gwctl의 대화형 승인 후 빈 staticUpstream만 연결합니다.'
if [[ ${1:-} == --help || ${1:-} == -h ]]; then printf '%s\n' "$usage"; exit 0; fi
[[ ${1:-} == --profile && ${2:-} =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ]] || fail "$usage"
profile=$2
shift 2
apply=false
if [[ ${1:-} == --apply ]]; then apply=true; shift; fi
[[ $# == 1 ]] || fail "$usage"
require_commands az jq gwctl

origin=${GATEWAY_ORIGIN:-}
origin=${origin%/}
[[ $origin == https://* ]] && valid_host "${origin#https://}" || fail 'GATEWAY_ORIGIN에 Gateway의 HTTPS origin을 지정하세요.'
log "ACA 배포 결과 읽기: $1"
deploy=$(<"$1")
app=$(jq -er '.app' <<< "$deploy")
subscription=$(jq -er '.subscriptionId' <<< "$deploy")
group=$(jq -er '.resourceGroup' <<< "$deploy")
app_id=$(jq -er '.appResourceId' <<< "$deploy")
revision=$(jq -er '.revision' <<< "$deploy")
fqdn=$(jq -er '.fqdn' <<< "$deploy")
image=$(jq -er '.image' <<< "$deploy")
digest=$(jq -er '.digest' <<< "$deploy")
login_server=$(jq -er '.loginServer' <<< "$deploy")
expected_id="/subscriptions/$subscription/resourceGroups/$group/providers/Microsoft.App/containerApps/$app"
valid_app "$app" && valid_guid "$subscription" && valid_group "$group" && valid_host "$fqdn" &&
  valid_host "$login_server" && valid_digest "$digest" &&
  [[ $app_id == "$expected_id" && $revision == "$app"--verify-* && $image == "$login_server/$app@$digest" ]] ||
  fail 'ACA 검증 결과의 앱, 리비전, 이미지 또는 FQDN이 유효하지 않습니다.'

log "현재 ACA 내부 앱과 검증 결과 비교: $group/$app ($revision)"
observed=$(azure containerapp show --subscription "$subscription" --resource-group "$group" --name "$app" -o json)
assert_aca_app "$app_id" "$revision" "$image" "$app" <<< "$observed" &&
  jq -e --arg fqdn "$fqdn" '.properties.configuration.ingress.fqdn == $fqdn' <<< "$observed" >/dev/null ||
  fail '현재 ACA 앱이 검증한 내부 리비전, 트래픽, 이미지 또는 FQDN과 일치하지 않습니다.'

log "gwctl 프로필과 Gateway 주소 확인: $origin"
config=$(gwctl apps config "$app" --profile "$profile")
jq -e --arg origin "$origin" --arg app "$app" '.app == $app and (.gatewayUrl | rtrimstr("/")) == $origin' \
  <<< "$config" >/dev/null || fail 'gwctl 프로필의 Gateway 주소 또는 앱 ID가 예상과 다릅니다.'

log "Gateway 개발 앱과 staticUpstream 조회: $app"
record=$(gwctl apps show "$app" --profile "$profile")
jq -e --arg app "$app" '.app == $app and .stage == "dev"' <<< "$record" >/dev/null ||
  fail '등록된 개발 앱만 검증 대상으로 사용할 수 있습니다.'
upstream="https://$fqdn"
current=$(jq -r '.staticUpstream // "" | rtrimstr("/")' <<< "$record")
[[ -z $current || $current == "$upstream" ]] || fail '기존 staticUpstream을 덮어쓰지 않습니다.'
if [[ -z $current ]]; then
  log "staticUpstream 변경 미리 보기: $upstream"
  preview=$(gwctl apps set "$app" --static-upstream "$upstream" --dry-run --profile "$profile")
  jq -e --arg app "$app" --arg origin "$origin" --arg upstream "$upstream" '
    .app == $app and .gatewayOrigin == $origin and .method == "PATCH" and
    (.before | has("staticUpstream") and .staticUpstream == null) and
    (.body.staticUpstream | rtrimstr("/")) == $upstream
  ' <<< "$preview" >/dev/null || fail 'gwctl 미리 보기에서 비어 있지 않은 주소 또는 예상과 다른 변경을 확인했습니다.'
  if ! $apply; then
    printf '%s\n' "$preview"
    exit 0
  fi
  etag=$(jq -er '.etag | strings | select(length > 0 and . != "*")' <<< "$preview") ||
    fail 'gwctl 미리 보기의 ETag를 확인할 수 없습니다.'
  log '승인 화면에서 Gateway와 before.staticUpstream이 null인지 다시 확인하세요.'
  gwctl apps set "$app" --static-upstream "$upstream" --if-match "$etag" --profile "$profile" >&2
  log "Gateway 변경 결과 재조회: $app"
  record=$(gwctl apps show "$app" --profile "$profile")
else
  log '같은 staticUpstream이 이미 설정되어 있어 변경하지 않습니다.'
fi
jq -e --arg app "$app" --arg upstream "$upstream" '
  .app == $app and .stage == "dev" and (.staticUpstream // "" | rtrimstr("/")) == $upstream
' <<< "$record" >/dev/null || fail 'Gateway에 연결된 주소를 확인하지 못했습니다.'

log "staticUpstream 확인: $upstream"
log '브라우저에서 검증 계정으로 로그인한 뒤 화면 및 JS·CSS를 확인하세요.'
printf '%s/app/%s/\n' "$origin" "$app"
