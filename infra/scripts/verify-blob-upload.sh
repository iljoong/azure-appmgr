#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/verify-common.sh"

usage='사용법: bash infra/scripts/verify-blob-upload.sh --apply <앱 저장소 경로> <앱 ID>
환경 변수: AZURE_SUBSCRIPTION_ID, STORAGE_ACCOUNT.
커밋된 앱 소스를 tar.gz로 묶어 Azure CLI 로그인으로 upload 컨테이너에 올리고 Blob 파일명을 출력합니다.'
if [[ ${1:-} == --help || ${1:-} == -h ]]; then printf '%s\n' "$usage"; exit 0; fi
[[ $# == 3 && $1 == --apply ]] || fail "$usage"

source_dir=$2
app=$3
subscription=${AZURE_SUBSCRIPTION_ID:-}
storage=${STORAGE_ACCOUNT:-}
valid_app "$app" || fail 'Container App에 사용할 수 있는 테스트 앱 ID를 지정하세요.'
valid_guid "$subscription" || fail 'AZURE_SUBSCRIPTION_ID에 구독 GUID를 지정하세요.'
[[ $storage =~ ^[a-z0-9]{3,24}$ ]] || fail 'STORAGE_ACCOUNT에 스토리지 계정 이름을 지정하세요.'
[[ -d $source_dir ]] || fail '앱 저장소 디렉터리를 지정하세요.'
require_commands az git jq tar

repo=$(git -C "$source_dir" rev-parse --show-toplevel) || fail '앱 저장소 경로가 Git 작업 트리에 있어야 합니다.'
commit=$(git -C "$repo" rev-parse --verify 'HEAD^{commit}') || fail '앱 소스를 먼저 커밋하세요.'
prefix=$(git -C "$source_dir" rev-parse --show-prefix)
tree=$commit
if [[ -n $prefix ]]; then tree="$commit:${prefix%/}"; fi

work_dir=$(mktemp -d "${TMPDIR:-/tmp}/appmgr-blob.XXXXXXXX")
blob="$app-${commit:0:12}-${work_dir##*.}.tar.gz"
archive="$work_dir/$blob"
trap 'rm -f -- "$archive"; rmdir -- "$work_dir"' EXIT

log "커밋된 앱 소스 패키징: $source_dir (${commit:0:12})"
git -C "$repo" archive --format=tar.gz -o "$archive" "$tree" -- . \
  ':(glob,exclude)**/.env*' ':(glob,exclude)**/node_modules/**' \
  ':(glob,exclude)**/dist/**' ':(glob,exclude)**/.vite/**' \
  ':(glob,exclude)**/registration/**' ':(glob,exclude)**/_test.md' ||
  fail '앱 디렉터리가 커밋에 있는지 확인하세요.'
tar -tzf "$archive" Dockerfile >/dev/null || fail '아카이브 루트에 Dockerfile이 필요합니다.'
archived_app=$(tar -xOzf "$archive" app.config.json | jq -er '.app | strings') ||
  fail '아카이브 루트의 app.config.json에서 app 값을 읽을 수 없습니다.'
[[ $archived_app == "$app" ]] ||
  fail "커밋된 app.config.json의 app 값이 ${app}과 일치해야 합니다."

upload_file=$archive
case ${OSTYPE:-} in msys*|cygwin*) upload_file=$(cygpath -am "$archive") ;; esac
log "Blob 업로드 시작: $storage/upload/$blob"
azure storage blob upload --subscription "$subscription" --account-name "$storage" \
  --container-name upload --name "$blob" --file "$upload_file" --auth-mode login \
  --content-type application/gzip --overwrite false --no-progress --output none >/dev/null ||
  fail 'Blob 업로드에 실패했습니다. 스토리지 접근 경로와 로그인 계정의 Blob 쓰기 권한을 확인하세요.'
log "Blob 업로드 완료: $storage/upload/$blob"
printf '%s\n' "$blob"
