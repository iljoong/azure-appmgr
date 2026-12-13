#!/usr/bin/env bash

# Git Bash must pass Azure resource IDs unchanged to native az and jq.
export MSYS2_ARG_CONV_EXCL='*'

log() { printf '[%s] [%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "${0##*/}" "$*" >&2; }

fail() { log "오류: $*"; exit 1; }

require_commands() {
  local command
  for command in "$@"; do
    command -v "$command" >/dev/null || fail "필수 명령을 찾을 수 없습니다: $command"
  done
}

valid_app() {
  [[ $1 =~ ^[a-z][a-z0-9-]{0,28}[a-z0-9]$ && $1 != *--* ]] || return 1
  case "$1" in auth|dev|gw|api|app|healthz) return 1 ;; esac
}

valid_guid() { [[ $1 =~ ^[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}$ ]]; }
valid_digest() { [[ $1 =~ ^sha256:[a-f0-9]{64}$ ]]; }
valid_group() { [[ $1 =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.\(\)-]*$ ]]; }
valid_host() { [[ $1 =~ ^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)+$ ]]; }

poll_settings() {
  verify_timeout=${VERIFY_TIMEOUT_SECONDS:-$1}
  poll_interval=${VERIFY_POLL_INTERVAL_SECONDS:-10}
  [[ $verify_timeout =~ ^[1-9][0-9]{0,4}$ && $poll_interval =~ ^[1-9][0-9]{0,2}$ ]] ||
    fail '폴링 시간 제한과 간격은 양의 정수(초)여야 합니다.'
}

log_poll() {
  local started=$1
  shift
  log "$* ($(( SECONDS - started ))/${verify_timeout}초)"
}

wait_for_poll() {
  local remaining=$(( $1 - SECONDS ))
  (( remaining > 0 )) || return 1
  sleep "$(( remaining < poll_interval ? remaining : poll_interval ))"
}

azure() { az "$@" --only-show-errors; }

assert_aca_app() {
  jq -e --arg id "$1" --arg revision "$2" --arg image "$3" --arg app "$4" '
    .properties.template.containers as $containers |
    .properties.configuration.ingress as $ingress |
    (.id | ascii_downcase) == ($id | ascii_downcase) and
    .properties.latestRevisionName == $revision and
    .properties.latestReadyRevisionName == $revision and
    $ingress.external == false and
    ($ingress.traffic | map(select(.weight > 0)) |
      length == 1 and .[0].weight == 100 and (.[0].latestRevision == true or .[0].revisionName == $revision)) and
    ($containers | length) == 1 and $containers[0].name == $app and $containers[0].image == $image
  ' >/dev/null
}
