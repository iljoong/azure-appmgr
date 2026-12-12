# 스타터 ZIP 릴리즈 배포와 `gwctl apps create` 설계 명세

**상태:** 구현됨 · `v0.1.0` 게시·Gateway 배포 완료(2026-12-12) · **근거:** [스타터 ZIP 릴리즈 배포 리서치](../../research/starter-template-release-distribution.md) · **계획:** [구현 계획](../plans/2026-12-12-starter-template-release-distribution.md)

## 목적

**전제:** 커밋 `f794ca7` 기준이다. 이 커밋에서 기존 `gwctl apps create --app-id`는 `apps add <앱 ID>`가 되었고, `--no-confirm`이 추가되었으며, 스타터 배포 스크립트는 `.github/skills/azure-deploy/scripts/deploy.ps1`로 이동했다. 이 명세의 `apps create`는 새로운 명령이다.

개발자가 새 클라이언트 앱을 시작할 때 모노레포를 내려받거나 `git archive`를 직접 실행하지 않아도 된다. 대신 **누구나 받을 수 있는 공통 스타터 ZIP**을 GitHub Release asset으로 발행한다. 개발자는 아래 두 경로 중 하나를 선택한다.

- **Web:** `/gw/dev` 개발자 페이지에서 공통 ZIP을 받고 기존 앱별 `app.config.json`을 따로 받아 반영한다.
- **CLI:** `gwctl apps create <앱 ID>` 한 번으로 템플릿 다운로드·검증·압축 해제, Gateway 개발 앱 등록, 등록된 앱의 `app.config.json` 반영을 수행한다.

## 결정 사항

| 항목 | 결정 | 근거 |
| --- | --- | --- |
| 공개 범위 | **공개.** 링크를 아는 누구나 인증 없이 ZIP을 받는다. 템플릿에는 비밀이 없어야 한다. | 사용자 결정(2026-12-12) |
| 릴리즈 흐름 | 저장소 단일 stable 릴리즈. `vMAJOR.MINOR.PATCH` 태그마다 두 asset을 올린다. prerelease·draft는 latest 대상이 아니다. | 사용자 결정(권장안 채택) |
| 명령 범위 | `apps create`는 다운로드·등록·설정 반영을 모두 수행한다. | 리서치 결정(2026-12-12) |
| 기존 앱 | 같은 ID가 이미 등록되어 있으면 중단한다. 기존 앱에 프로젝트를 붙이지 않는다. | 리서치 결정(2026-12-12) |

## 목표와 비목표

**목표**

- 템플릿만 담은 ZIP과 checksum을 태그 릴리즈에서 자동 발행한다. 발행 전에 ZIP을 격리해 풀고 검증한다.
- 개발자 페이지에 고정 latest 다운로드 링크를 추가한다.
- `gwctl apps create`가 실패해도 기존 로컬 파일을 덮어쓰지 않는다. 원격 등록은 로컬 준비가 끝난 뒤에만 수행한다.

**비목표**

- 비공개 배포, GitHub 인증 다운로드, Gateway의 ZIP 프록시·앱별 ZIP 재작성.
- 자동 `npm install`·`npm ci`, Git 초기화, 기존 디렉터리 병합·덮어쓰기.
- CLI의 앱 삭제·원격 롤백. 등록 후 실패하면 안내만 하고 삭제는 Web에서 한다.
- `apps/starter-openai`의 별도 배포, 템플릿 채널·버전 선택 옵션.
- 구버전 `gwctl`과 새 템플릿의 호환성 협상. CLI는 항상 latest를 받는다. 필수 파일이나 `app.config.json` 형식이 바뀌어 검증에 실패하면 “gwctl을 업데이트하세요”를 함께 안내한다.

**실패로 보는 경우(동작하더라도 불가)**

- GitHub 다운로드 요청에 Gateway Bearer·쿠키·페어링 키가 실리는 경우.
- 다운로드한 템플릿의 코드를 CLI가 `import`하거나 실행하는 경우.
- 이미 있는 폴더나 다른 프로세스가 만든 파일을 덮어쓰거나 삭제하는 경우.
- 검증 job이 건너뛰어진 상태로 Release가 게시되는 경우.

## 1. 릴리즈 계약

### Asset

| 이름 | 내용 |
| --- | --- |
| `starter-template.zip` | `git archive --format=zip HEAD:apps/starter-template`의 결과. ZIP 루트에 `app.config.json`, `package.json`, `.github/`, `packages/`가 바로 있다. 래퍼 폴더는 없다. |
| `starter-template.zip.sha256` | `sha256sum` 형식의 한 줄: `<64자리 소문자 hex>  starter-template.zip\n`. 업로드할 ZIP 바이트에서 계산한다. |

- 이 저장소의 **모든 stable 릴리즈에 두 asset을 포함**한다. 그래야 Web의 latest 링크가 유지된다. 이 규칙은 `infra/README.md`에 적는다.
- `apps/starter-template/.gitattributes`의 `export-ignore`는 그대로 적용된다.
- 같은 태그의 asset은 교체하지 않는다. 문제가 있으면 새 패치 버전을 발행한다. `gh release upload --clobber`는 사용하지 않는다.

### 워크플로

새 파일 `.github/workflows/github-release.yml`(이름 `GitHub Release`)를 둔다. 트리거는 `push: tags: ['v*.*.*']`이다.

1. **태그 검사:** 태그가 `^v\d+\.\d+\.\d+$`과 일치하고 태그 커밋이 기본 브랜치에서 도달 가능해야 한다. 아니면 실패한다.
2. **검증:** 기존 `ci.yml`을 `workflow_call`로 재사용한다. 현재 `verify` job 조건은 태그 ref에서 false가 되므로 `ci.yml`에 `workflow_call` 입력 `release`(boolean, 기본 `false`)를 추가하고 조건에 `|| inputs.release`를 더한다. 릴리즈 워크플로는 `release: true`로 호출한다. `deploy.yml`과 일반 push·PR 동작은 바꾸지 않는다.
   - 호출된 워크플로 안의 job이 조건 때문에 건너뛰어져도 호출 job은 성공으로 보인다. 따라서 `verify` job의 마지막 step이 job output `verified=true`를 설정하고, `ci.yml`은 이를 `workflow_call.outputs.verified`로 노출한다. 패키징·게시 job은 `needs.verify.outputs.verified == 'true'`를 조건으로 둔다.
3. **패키징·격리 검증**(`contents: read`): 저장소 루트에서 ZIP과 checksum을 만든다. 그다음 저장소 밖 임시 디렉터리에 풀어 아래를 확인한다.
   - 필수 경로: `.github/copilot-instructions.md`, `.github/skills/azure-deploy/assets/app.bicep`, `.github/skills/azure-deploy/scripts/deploy.ps1`, `.env.example`, `AGENTS.md`, `app.config.json`, `index.html`, `package.json`, `package-lock.json`, `packages/gateway-dev/package.json`, `scripts/app-config.mjs`.
   - 금지 경로: `.env`, `node_modules/`, `dist/`, `registration/`, `.superpowers/`, 그리고 `.gwctl` 등 토큰 캐시로 보이는 파일.
   - 템플릿 기본값: `app.config.json`의 `gatewayUrl`과 `deploy.*`가 모두 빈 문자열이어야 한다.
   - 풀린 디렉터리에서 `npm ci`, `npm run verify`, `npm test --prefix packages/gateway-dev`.
   - 검증한 ZIP과 checksum을 workflow artifact로 넘긴다.
4. **게시**(`contents: write`는 이 job에만 부여): GitHub environment `release`를 사용한다. 저장소 소유자가 이 environment에 필수 검토자를 설정하므로 태그를 push할 수 있는 사람도 승인 없이는 public latest를 바꿀 수 없다. `gh api --paginate repos/{owner}/{repo}/releases`로 draft까지 포함해 같은 `tag_name`이 있는지 확인한다. 태그 조회 API는 draft를 찾지 못하기 때문이다. 같은 태그가 있으면 실패한다. 없으면 `gh release create <tag> --draft --verify-tag`로 두 asset과 함께 draft를 만들고 `gh release edit <tag> --draft=false --latest`로 게시한다. 3단계 artifact를 그대로 올리며 다시 만들지 않는다.
   - 게시가 중간에 실패해 draft가 남으면 자동 복구하지 않는다. `infra/README.md`에 “draft를 삭제한 뒤 실패한 workflow run을 다시 실행” 절차를 적는다.

액션 참조는 기존 워크플로처럼 커밋 SHA로 고정하고 버전 주석을 단다. 첫 실제 릴리즈는 구현 PR 병합 후 저장소 소유자의 승인을 받아 수행한다. 순서는 `release` environment 설정 → `v0.1.0` 태그 push·게시 → 링크가 포함된 Gateway 배포다. 이 순서를 지켜야 Web 링크가 404를 가리키는 기간이 없다.

## 2. 개발자 페이지

- `gateway/src/developer-page.mjs`의 제목 영역(`앱 추가` 버튼 옆)에 일반 링크를 추가한다.
  `<a class="button" href="https://github.com/iljoong/azure-appmgr/releases/latest/download/starter-template.zip" rel="noopener noreferrer">스타터 ZIP 다운로드</a>`
- 브라우저 `fetch`, Blob 생성, `download` 속성 의존, CSP 변경은 하지 않는다.
- 제목 영역 설명에 “ZIP을 받은 뒤 앱의 `설정 다운로드`로 받은 `app.config.json`을 프로젝트에 넣으세요”라는 안내를 짧게 덧붙인다. 앱 행의 기존 `설정 다운로드`의 권한과 내용은 바꾸지 않는다.
- URL은 Gateway 코드의 상수 하나로 둔다. 환경 변수 설정은 만들지 않는다.

## 3. `gwctl apps create`

### 명령 형태

```text
gwctl apps create <앱 ID> [--display-name <이름>] [--description <설명>] [--api <API>]...
                          [--static-upstream <URL>] [--json <JSON|@파일>] [--dry-run] [--no-confirm]
```

- 옵션 파싱은 기존 `parseChange()`를 그대로 사용한다. 모든 옵션과 검증은 `apps add`와 같다. `--static-upstream`도 허용한다. `apps add`와 다르게 둘 이유가 없기 때문이다.
- 쓰기 조건은 `apps add`와 같다: `~/.gwctl/config.json`, `auth login`, `allowApply: true`, 사람이 제어하는 TTY 승인 또는 `--no-confirm`.
- 생성 경로는 항상 `<현재 작업 디렉터리>\<앱 ID>`이다. 경로 옵션은 없다.
- 템플릿 저장소 `iljoong/azure-appmgr`와 asset 이름은 CLI의 상수로 둔다. 설정 파일로 바꾸지 않는다.

### 처리 순서

| 단계 | 동작 | 실패 시 |
| --- | --- | --- |
| 1. 입력 | `parseChange()`로 앱 ID와 필드를 검증한다. | 아무것도 만들지 않는다. |
| 2. 로컬 사전 검사 | `lstat(대상)`이 파일·폴더·링크 중 하나라도 찾으면 중단한다. | 아무것도 만들지 않는다. |
| 3. 원격 사전 검사 | 로그인 후 `client.read(app)`. `200`은 “이미 있는 앱”으로 중단, `404`만 계속, 그 밖의 오류는 그대로 중단한다. | “이미 있는 앱”이면 `gwctl apps config <앱 ID>`로 설정만 받을 수 있다고 안내한다. |
| — `--dry-run` | 여기서 템플릿 저장소·생성 경로와 `changeApp()` 미리보기를 출력하고 끝낸다. 다운로드·파일 쓰기·등록을 하지 않는다. | — |
| 4. 템플릿 확보 | latest release metadata를 한 번 조회해 tag를 확정한다. 그 tag의 ZIP과 checksum을 받는다. | 임시 디렉터리를 정리한다. 원격은 변경되지 않는다. |
| 5. 검증·압축 해제 | checksum, ZIP 엔트리, 필수 파일을 검사한 뒤 OS 임시 디렉터리 아래 CLI 전용 디렉터리에 푼다. | 위와 같다. |
| 6. 등록 | `changeApp(client, 'add', ...)`. 승인 프롬프트 앞에 stderr로 템플릿 tag와 생성 경로를 보여 준다. | 승인 거부, `409`, 그 밖의 등록 오류는 임시 디렉터리만 정리한다. `409`와 3단계의 `200`은 같은 “이미 있는 앱” 문구를 쓴다. |
| 7. 설정 반영 | `client.read(app, true)`로 받은 JSON을 CLI 내부 validator로 검사하고 임시 프로젝트의 `app.config.json`에 쓴다. 이름 관련 파일도 맞춘다(아래 표). | 아래 “등록 후 실패” 참고. |
| 8. 배치 | `mkdir(대상)`을 비재귀로 호출해 대상 폴더를 배타적으로 만든다. 임시 프로젝트의 파일을 `cp(..., { recursive: true, errorOnExist: true, force: false })`로 복사한다. | `EEXIST`이면 중단하고 그 경로를 건드리지 않는다. 직접 만든 대상 폴더의 복사가 실패하면 그 폴더만 지운다. |
| 9. 안내 | stdout에 결과 JSON을, stderr에 다음 단계(`cd <앱 ID>`, `npm ci`, `npm run dev`)를 출력한다. | — |

임시 디렉터리는 성공·실패와 상관없이 `finally`에서 지운다. 대상 폴더는 8단계에서 직접 만든 경우에만 지운다.

### 등록 후 실패

원격 앱은 이미 등록되었고 CLI는 이를 되돌리지 않는다.

- **설정 조회나 검증 실패:** 템플릿의 `app.config.json`에 등록 정보(`app`, `displayName`, `description`, `apis`)만 반영하고 나머지는 템플릿 기본값으로 둔 채 배치를 계속한다. 이후 stderr에 “앱은 등록되었지만 Gateway 설정을 받지 못했습니다. `gwctl apps config <앱 ID>`로 다시 받으세요.”를 출력하고 종료 코드를 1로 한다.
- **배치 실패:** “앱 `<앱 ID>`는 Gateway에 등록되었습니다. 프로젝트를 만들지 못했습니다. Web에서 앱을 삭제한 뒤 다시 실행하거나, 다른 위치에서 스타터 ZIP과 `gwctl apps config <앱 ID>`로 직접 구성하세요.”를 출력하고 종료 코드를 1로 한다.

### 파일 초기화

| 파일·필드 | 처리 |
| --- | --- |
| `app.config.json` | Gateway 응답 전체를 2칸 들여쓰기 JSON과 끝 개행으로 쓴다. |
| `index.html`의 `<title>` | 등록된 `displayName`을 HTML 이스케이프해 첫 `<title>` 요소의 내용으로 바꾼다. |
| `package.json`의 `name` | 앱 ID로 바꾼다. 다른 필드와 키 순서는 유지한다. |
| `package-lock.json` | 최상위 `name`과 `packages[""].name`만 앱 ID로 바꾼다. 의존성은 그대로다. |

CLI 내부 validator는 스타터 `scripts/app-config.mjs`의 `validateAppConfig()`와 같은 규칙(앱 ID·예약어, 비어 있지 않은 `displayName`, 문자열 `description`, 포트 5173~5179, 문자열 배열 `apis`, `gatewayUrl` HTTPS 또는 loopback HTTP 또는 빈 문자열, `deploy`의 문자열 7개 키)을 `gateway-cli` 안에 복제한다. 다운로드한 스크립트를 불러오지 않기 위해서다. 두 validator가 같은 결과를 내는지 테스트 하나로 확인한다.

### 템플릿 다운로드

- 새 모듈 `gateway-cli/template.mjs`에 둔다. `createClient()`를 재사용하지 않는다. 주입 가능한 `fetcher`를 받는다(테스트용).
- 모든 요청에 `Authorization`, 쿠키, 페어링 헤더를 넣지 않는다. 헤더는 `Accept`와 `User-Agent: gwctl`만 쓴다.
- **metadata:** `GET https://api.github.com/repos/iljoong/azure-appmgr/releases/latest`, `Accept: application/vnd.github+json`. 응답에서 `tag_name`(`^v\d+\.\d+\.\d+$`), `draft === false`, `prerelease === false`를 확인한다. `assets`에 두 이름이 모두 있어야 한다. 없으면 “배포 계약 오류”로 중단한다.
- **바이너리:** URL은 metadata의 `browser_download_url`을 믿지 않고 `https://github.com/iljoong/azure-appmgr/releases/download/<tag>/<asset>`로 직접 만든다. `redirect: 'follow'`를 허용한다. 최종 응답 URL은 `https:`여야 한다.
- 요청당 시간 제한은 30초다. 응답 본문은 스트림으로 읽으면서 크기를 제한한다(ZIP 10 MiB, checksum 1 KiB). `Content-Length`만 믿지 않는다.
- 상태 코드: `404`는 “릴리즈 또는 asset이 없습니다”, `403`/`429`는 “GitHub 요청 제한”(가능하면 `x-ratelimit-reset` 시각 포함), 그 밖의 오류는 일반 다운로드 실패로 표시한다.
- **checksum:** 파일은 `^[0-9a-f]{64}  starter-template\.zip\n?$` 형식이어야 하고 ZIP의 SHA-256과 같아야 한다. metadata의 ZIP asset `digest`가 `sha256:<hex>`이면 그 값과도 같아야 한다. `null`이면 건너뛴다.

### ZIP 추출

- 의존성으로 `yauzl`을 정확한 버전으로 고정해 추가한다(조사 시점 최신 3.4.0, 구현 시 재확인). 메모리 버퍼에서 `fromBuffer`, `lazyEntries: true`, `validateEntrySizes: true`, `strictFileNames: true`로 연다. 기본값(`strictFileNames: false`)은 `\`를 `/`로 바꿔 아래 검사를 우회하게 한다.
- yauzl이 자체적으로 거부하는 절대 경로·드라이브 문자·`..`는 그 오류를 “안전하지 않은 ZIP 엔트리”로 바꿔 표시한다. CLI는 그 외에 다음을 직접 거부한다: UNC, `:`(ADS) 포함, `\` 포함, 디렉터리 엔트리의 끝 `/`를 제외한 빈 세그먼트, 심볼릭 링크(외부 속성 상위 16비트의 `S_IFLNK`), 암호화 엔트리. `git archive`가 만드는 `.github/` 같은 디렉터리 엔트리는 허용한다. 대소문자와 NFC 정규화 기준으로 중복된 경로도 거부한다.
- 한도: 엔트리 2,000개, 파일당 압축 해제 5 MiB, 전체 50 MiB. 실제로 읽은 바이트 수로 판단한다.
- 필수 파일은 1장의 필수 경로 목록과 같다. 하나라도 없으면 중단한다.
- 압축을 푼 파일은 실행하거나 불러오지 않는다. JSON·HTML만 읽고 쓴다.

### 출력

성공 시 stdout:

```json
{ "app": "todo-x", "path": "C:\\work\\todo-x", "template": "v0.1.0", "registered": true, "appConfig": "gateway" }
```

`appConfig`는 Gateway 설정을 반영하면 `"gateway"`, 등록 후 실패 규칙으로 기본값을 쓰면 `"template"`이다. `--dry-run` 출력은 `{ "dryRun": true, "path": ..., "templateRepository": "iljoong/azure-appmgr", "preview": <changeApp 미리보기> }`이다.

## 4. 문서

- `gateway-cli/help.mjs`: 전체·`apps` 도움말에 `create`를 추가하고 `apps create --help`를 새로 쓴다.
- `manual/gateway-management-cli.md`: `apps create` 사용법과 등록 후 실패 시 복구 방법.
- `manual/client-app-development-guide.md`의 “앱 준비와 등록”: Web 경로(ZIP + 설정 다운로드)와 CLI 경로.
- `apps/starter-template/README.md`의 “템플릿 zip 만들기”: Release에서 받는 방법을 먼저 안내하고, 로컬 생성 명령은 저장소 루트 기준(`HEAD:apps/starter-template`)으로 바꾼다.
- `infra/README.md`: 릴리즈 절차와 “모든 stable 릴리즈에 두 asset 포함” 규칙.
- `docs/README.md`: 이 명세·계획을 추가하고, 구현 후 리서치 상태를 갱신한다.

## 5. 수용 기준

- 태그 push에서 `ci.yml`의 `verify` job이 실제로 실행되고, 실패하거나 건너뛰어지면(`verified` output 없음) 패키징·게시 job이 실행되지 않는다. 일반 push·PR·`deploy.yml`의 기존 동작은 같다.
- 발행한 ZIP을 격리해 풀었을 때 필수 경로가 있고 금지 경로가 없으며, `npm ci`·`npm run verify`·`npm test --prefix packages/gateway-dev`가 통과한다.
- `/gw/dev`의 링크가 latest asset URL을 가리키고 CSP·기존 설정 다운로드는 바뀌지 않는다.
- `gwctl apps create todo-x`(모의 GitHub·Gateway)는 승인 후 `POST`를 정확히 한 번 보낸다. `todo-x\app.config.json`은 Gateway 응답과 같고 `package.json`·lockfile·`<title>`도 맞춰진다. GitHub 요청에는 `Authorization`·`Cookie`가 없다.
- 이미 있는 앱(사전 `200` 또는 등록 `409`), 이미 있는 대상, `--dry-run`, 승인 거부에서는 대상 폴더가 생기지 않는다. `--dry-run`·사전 거절에서는 GitHub 요청도 0건이다.
- metadata `404`·제한·timeout, asset 누락, checksum 누락·형식 오류·불일치, digest 불일치, 손상된 ZIP, 경로 탈출·링크·중복·크기 초과에서는 **등록 전에** 실패하고 원격 쓰기는 0건이다.
- metadata 조회 뒤 latest가 바뀌어도 ZIP과 checksum은 확정한 tag의 URL에서만 받는다.
- 등록 후 설정 조회 실패와 배치 실패에서 각각 정해진 안내와 종료 코드 1을 낸다.
- 기존 `auth`, `apps list/show/config/add/set`, help 테스트가 그대로 통과한다.

## 6. 빌더 재량

- 워크플로의 job·step 이름, artifact 이름, 금지 경로 검사 스크립트의 형태(셸 또는 Node).
- `template.mjs`의 내부 함수 분할과 오류 문구의 세부 표현. 단, 위에서 인용한 안내 문구의 의미는 유지한다.
- 테스트용 ZIP은 `node:zlib`의 `crc32`로 저장(stored) 방식 ZIP을 만드는 작은 헬퍼로 생성한다. ZIP 작성용 개발 의존성은 추가하지 않는다.
