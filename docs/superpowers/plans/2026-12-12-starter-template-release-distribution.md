# 스타터 ZIP 릴리즈 배포와 `gwctl apps create` Implementation Plan

**상태:** 구현됨 · `v0.1.0` 게시·Gateway 배포 완료(2026-12-12)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 태그 릴리즈에서 공개 스타터 ZIP을 자동 발행한다. 개발자 페이지에 다운로드 링크를 추가하고, `gwctl apps create <앱 ID>` 한 번으로 템플릿 다운로드·Gateway 등록·설정 반영까지 끝낸다.

**Architecture:** GitHub Actions가 `git archive HEAD:apps/starter-template`으로 ZIP을 만들고 격리 검증한 뒤 draft→게시 순서로 Release asset을 올린다. `gwctl`은 인증 없는 별도 downloader(`template.mjs`)로 확정한 tag의 ZIP·checksum을 받는다. `extract.mjs`가 엔트리를 검증해 임시 디렉터리에 풀고, 기존 `changeApp()`으로 등록한다. 그다음 `project.mjs`가 설정을 반영해 대상 폴더에 배타적으로 배치한다.

**Tech Stack:** Node.js ≥22.18 ESM, `node:test`, `yauzl`(정확한 버전 고정), GitHub Actions, `gh` CLI.

**Spec:** [설계 명세](../specs/2026-12-12-starter-template-release-distribution-design.md). 근거는 [리서치](../../research/starter-template-release-distribution.md)다.

## Global Constraints

- 전제: 커밋 `f794ca7`. `apps add <앱 ID>`, `--no-confirm`, `.github/skills/azure-deploy/scripts/deploy.ps1`이 이미 있다.
- 템플릿 저장소 `iljoong/azure-appmgr`, asset `starter-template.zip`과 `starter-template.zip.sha256`은 상수다. 태그 형식은 `^v\d+\.\d+\.\d+$`이다.
- Web 링크: `https://github.com/iljoong/azure-appmgr/releases/latest/download/starter-template.zip`.
- GitHub 요청 헤더는 `Accept`와 `User-Agent: gwctl`만 쓴다. `Authorization`·`Cookie`·페어링 헤더는 넣지 않는다.
- 한도: ZIP 10 MiB, checksum 1 KiB, 엔트리 2,000개, 파일당 5 MiB, 전체 50 MiB, 요청당 30초.
- 필수 경로(릴리즈 검사·CLI 공통): `.github/copilot-instructions.md`, `.github/skills/azure-deploy/assets/app.bicep`, `.github/skills/azure-deploy/scripts/deploy.ps1`, `.env.example`, `AGENTS.md`, `app.config.json`, `index.html`, `package.json`, `package-lock.json`, `packages/gateway-dev/package.json`, `scripts/app-config.mjs`.
- 다운로드한 템플릿 파일은 `import`하거나 실행하지 않는다. 기존 파일·폴더는 덮어쓰거나 지우지 않는다.
- 사용자 문구는 한국어로 쓴다. 각 작업은 실패 테스트 → 구현 → 통과 → 커밋 순서로 진행한다. 실제 태그 push·Release 게시·Azure 배포는 구현 범위가 아니며 소유자 승인 후 수행한다.

## Review Focus

| 입력·조건 | 기대 동작 | 담당 |
| --- | --- | --- |
| 다른 사람의 같은 ID 앱(사전 조회 `404`, 등록 시 `409`) | “이미 있는 앱”으로 중단하고 대상 폴더를 만들지 않는다. | 작업 6 |
| 사전 검사 뒤 다른 프로세스가 대상 폴더를 만든 경우 | `EEXIST`로 중단하고 그 폴더를 건드리지 않는다. | 작업 5 |
| `displayName`에 `<`, `&`, `</title>`가 있는 경우 | `<title>`에는 이스케이프된 텍스트만 들어간다. | 작업 5 |
| BOM 또는 CRLF가 있는 템플릿 JSON | 정상 처리하고 출력은 BOM 없는 LF JSON이다. | 작업 5 |
| 사용자가 승인 프롬프트를 거절한 경우 | 원격 쓰기 0건, 대상 폴더 없음, 종료 코드 1, 임시 디렉터리 정리. | 작업 6 |

---

### Task 1: 릴리즈 패키지 검사기와 GitHub Release 워크플로

**Files:**
- Create: `infra/starter-package.mjs`, `infra/starter-package.test.mjs`, `.github/workflows/github-release.yml`
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- Produces: `checkStarterPackage(dir: string): Promise<string[]>`. 오류 문구 배열을 반환하고, 문제가 없으면 `[]`이다. 직접 실행하면 `node infra/starter-package.mjs <dir>` 형태로 오류를 stderr에 쓰고 종료 코드 1을 반환한다.
- Produces: `ci.yml`의 `workflow_call.inputs.release`(boolean, 기본 `false`)와 `workflow_call.outputs.verified`.

- [ ] **Step 1: 실패 테스트 작성** — `infra/starter-package.test.mjs`
  - `test('accepts the archived starter template')`: 임시 디렉터리에 `git archive --format=tar HEAD:apps/starter-template`를 풀고(`tar -x`) `checkStarterPackage` 결과가 `[]`인지 확인한다.
  - `test('reports missing required and present forbidden paths')`: 위 디렉터리에서 `packages/gateway-dev/package.json`을 지우고 `.env`, `node_modules/x`, `dist/a.js`, `registration/r.json`, `.superpowers/s`, `.gwctl/config.json`을 만든다. 결과에 각 경로 이름이 포함되는지 확인한다.
  - `test('rejects non-empty gatewayUrl or deploy values')`: `app.config.json`의 `gatewayUrl`을 `https://gw.example`로, `deploy.fqdn`을 `x`로 바꾸면 두 키가 결과에 포함되는지 확인한다.
- [ ] **Step 2: 실패 확인** — `node --test infra/starter-package.test.mjs`. 모듈이 없어 FAIL이어야 한다.
- [ ] **Step 3: 구현** — `infra/starter-package.mjs`. 필수 경로는 Global Constraints 목록을 쓴다. 금지 경로는 `.env`, `node_modules`, `dist`, `registration`, `.superpowers`, `.gwctl`이고 디렉터리 어디에 있든 이 이름의 세그먼트가 있으면 금지한다. `.env.example`은 허용한다. JSON은 BOM을 제거한 뒤 파싱한다.
- [ ] **Step 4: 통과 확인** — 같은 명령이 PASS여야 한다.
- [ ] **Step 5: `ci.yml` 수정**
  - `workflow_call`에 `inputs.release`를 추가하고 `outputs.verified.value: ${{ jobs.verify.outputs.verified }}`를 노출한다.
  - `verify.if`에 `|| inputs.release`를 붙인다. job에 `outputs.verified: ${{ steps.done.outputs.verified }}`를 두고, 마지막 step(`id: done`)에서 `echo "verified=true" >> "$GITHUB_OUTPUT"`를 실행한다.
  - 기존 `node --test infra/release.test.mjs` 줄을 `node --test infra/release.test.mjs infra/starter-package.test.mjs`로 바꾼다.
- [ ] **Step 6: `github-release.yml` 작성** — `on.push.tags: ['v*.*.*']`, 최상위 `permissions: contents: read`. job은 아래 네 개다.
  1. `tag`: `fetch-depth: 0`으로 checkout한다. 태그 정규식을 확인하고 `git merge-base --is-ancestor "$GITHUB_SHA" "origin/${{ github.event.repository.default_branch }}"`로 기본 브랜치에서 도달 가능한지 확인한다.
  2. `verify`: `needs: tag`, `uses: ./.github/workflows/ci.yml`, `with: { release: true }`.
  3. `package`: `needs: verify`, `if: needs.verify.outputs.verified == 'true'`.
     - 저장소 루트에서 `git archive --format=zip --output=starter-template.zip HEAD:apps/starter-template`과 `sha256sum starter-template.zip > starter-template.zip.sha256`을 실행한다.
     - `$RUNNER_TEMP/pkg`에 `unzip`한 뒤 `node infra/starter-package.mjs "$RUNNER_TEMP/pkg"`를 실행한다.
     - 풀린 디렉터리에서 `npm ci && npm run verify && npm test --prefix packages/gateway-dev`를 실행한다.
     - 두 파일을 `actions/upload-artifact`로 올린다.
  4. `publish`: `needs: [verify, package]`, 같은 `if`, `environment: release`, `permissions: contents: write`, `GH_TOKEN: ${{ github.token }}`.
     - `actions/download-artifact`로 두 파일을 받는다.
     - `gh api --paginate "repos/$GITHUB_REPOSITORY/releases" --jq '.[].tag_name'`에 같은 태그가 있으면 실패한다.
     - `gh release create "$GITHUB_REF_NAME" starter-template.zip starter-template.zip.sha256 --draft --verify-tag --title "$GITHUB_REF_NAME"`를 실행한다.
     - `gh release edit "$GITHUB_REF_NAME" --draft=false --latest`를 실행한다.

  checkout, setup-node, upload-artifact, download-artifact 액션은 모두 커밋 SHA와 버전 주석으로 고정한다. checkout과 setup-node는 `ci.yml`과 같은 SHA를 쓴다. checkout에는 `persist-credentials: false`를 둔다.
- [ ] **Step 7: 로컬 모의 실행** — PowerShell에서 아래를 실행한다. 모두 성공해야 한다.

```powershell
git archive --format=zip --output=$env:TEMP\st.zip HEAD:apps/starter-template
Expand-Archive $env:TEMP\st.zip $env:TEMP\st -Force
node infra/starter-package.mjs $env:TEMP\st
Push-Location $env:TEMP\st; npm ci; npm run verify; npm test --prefix packages/gateway-dev; Pop-Location
```

  성공을 확인한 뒤 임시 파일을 지운다. 워크플로 YAML은 로컬에서 실행할 수 없으므로 리뷰어가 job 조건·권한·SHA 고정을 읽어 확인한다. 실제 실행은 첫 릴리즈 때 이루어진다.
- [ ] **Step 8: 커밋** — `git commit -m "Publish starter template ZIP from tagged GitHub releases"`

### Task 2: 개발자 페이지 다운로드 링크

**Files:**
- Modify: `gateway/src/developer-page.mjs`, `gateway/src/developer.test.mjs:363-375`

**Interfaces:**
- Produces: `developer-page.mjs`의 `export const STARTER_TEMPLATE_URL = 'https://github.com/iljoong/azure-appmgr/releases/latest/download/starter-template.zip'`.

- [ ] **Step 1: 실패 테스트** — `developer page renders developer mode without admin controls` 테스트에 아래 단언을 추가한다.
  - HTML에 `href="https://github.com/iljoong/azure-appmgr/releases/latest/download/starter-template.zip"`, `rel="noopener noreferrer"`, `스타터 ZIP 다운로드`가 있다.
  - 링크에 `download` 속성이 없다.
  - CSP 헤더에 `github.com`이 없다.
- [ ] **Step 2: 실패 확인** — `node --test gateway/src/developer.test.mjs`가 FAIL이어야 한다.
- [ ] **Step 3: 구현** — `.admin-heading` 안 `앱 추가` 버튼 앞에 `<a class="button" href="${STARTER_TEMPLATE_URL}" rel="noopener noreferrer">스타터 ZIP 다운로드</a>`를 둔다. 두 요소는 한 묶음으로 배치한다. 설명 문단 끝에 “새 앱은 스타터 ZIP을 받은 뒤 앱의 설정 다운로드로 받은 app.config.json을 넣어 시작합니다.”를 덧붙인다.
- [ ] **Step 4: 통과 확인** — `Push-Location gateway; npm test; npm run lint; Pop-Location`이 PASS여야 한다.
- [ ] **Step 5: 커밋** — `git commit -m "Link the public starter ZIP from the developer page"`

### Task 3: 템플릿 downloader

**Files:**
- Create: `gateway-cli/template.mjs`, `gateway-cli/template.test.mjs`

**Interfaces:**
- Consumes: `CliError`(`client.mjs`).
- Produces:
  - `TEMPLATE_REPOSITORY = 'iljoong/azure-appmgr'`
  - `TEMPLATE_ASSET = 'starter-template.zip'`
  - `downloadTemplate(fetcher = fetch): Promise<{ tag: string, zip: Buffer }>`

- [ ] **Step 1: 실패 테스트** — 모의 `fetcher`가 URL별 응답을 돌려주고 요청을 기록하게 한다. `zip`은 임의 바이트로 충분하다.
  - `downloads ZIP and checksum from the tag resolved once`
    - metadata 요청은 정확히 1건이다. 두 번째 metadata 응답은 다른 tag를 주도록 해 둔다.
    - 바이너리 URL은 `https://github.com/iljoong/azure-appmgr/releases/download/v0.1.0/starter-template.zip`과 `.sha256`이다.
    - 결과는 `{ tag: 'v0.1.0', zip }`이다.
  - `never sends credentials`: 모든 요청 헤더 키가 `accept`와 `user-agent`뿐이다.
  - `rejects broken release contracts before download`: 다음 경우마다 `CliError`가 나고 바이너리 요청은 0건이다.
    - tag가 `v1.0` 또는 `v1.0.0-rc.1`이다.
    - `draft`나 `prerelease`가 `true`이다.
    - asset이 하나 빠졌다.
  - `maps HTTP failures`: metadata `404`는 `/릴리즈 또는 asset이 없습니다/`, `403`·`429`는 `/GitHub 요청 제한/`, fetch 예외와 timeout은 `/다운로드하지 못했습니다/`로 표시된다.
  - `verifies checksum and digest`: 아래 checksum은 모두 거부한다.
    - 공백 1칸 형식
    - 대문자 hex
    - 다른 파일명
    - 해시 불일치
    - 1 KiB 초과

    다음 경우는 허용한다.
    - metadata `digest: null`
    - `digest: 'sha256:<일치>'`

    다음 경우는 거부한다.
    - `digest: 'sha256:<불일치>'`
  - `limits body size by bytes read`: `Content-Length`를 주지 않은 10 MiB + 1바이트 스트림은 거부한다.
- [ ] **Step 2: 실패 확인** — `node --test gateway-cli/template.test.mjs`가 FAIL이어야 한다.
- [ ] **Step 3: 구현**
  - metadata는 `Accept: application/vnd.github+json`, 바이너리는 `Accept: application/octet-stream`으로 요청한다. 둘 다 `redirect: 'follow'`, `AbortSignal.timeout(30_000)`을 쓰고 최종 `response.url`이 `https:`인지 확인한다.
  - 본문은 `response.body` reader로 누적하면서 한도를 넘으면 즉시 `cancel()`한다.
  - `403`/`429` 문구에 `x-ratelimit-reset`이 있으면 현지 시각을 덧붙인다.
- [ ] **Step 4: 통과 확인** — 같은 명령이 PASS여야 한다.
- [ ] **Step 5: 커밋** — `git commit -m "Add unauthenticated starter release downloader to gwctl"`

### Task 4: 안전한 ZIP 추출

**Files:**
- Create: `gateway-cli/extract.mjs`, `gateway-cli/extract.test.mjs`, `gateway-cli/zip-fixture.mjs`(테스트 전용 헬퍼)
- Modify: `gateway-cli/package.json`, `gateway-cli/package-lock.json`

**Interfaces:**
- Consumes: `CliError`.
- Produces:
  - `REQUIRED_TEMPLATE_FILES: string[]`(Global Constraints의 필수 경로).
  - `extractTemplate(zip: Buffer, dir: string): Promise<void>`. `dir`은 이미 존재하는 빈 디렉터리다.
  - `makeZip(entries: Array<{ name: string, data?: string|Buffer, mode?: number, flags?: number }>): Buffer`(`zip-fixture.mjs`). stored 방식, `zlib.crc32`, `name`이 `/`로 끝나면 디렉터리 엔트리, `mode`는 외부 속성 상위 16비트다.

- [ ] **Step 1: 의존성 추가** — `npm view yauzl version`으로 최신 버전을 확인한다. `npm install --save-exact yauzl@<버전> --prefix gateway-cli`를 실행하고 `package.json`과 lockfile만 바뀌었는지 확인한다.
- [ ] **Step 2: 실패 테스트** — `extract.test.mjs`
  - `extracts the required template including directory entries`: 필수 파일 전부와 `.github/`, `packages/` 디렉터리 엔트리가 있는 ZIP을 풀면 각 파일 내용이 같다.
  - `rejects unsafe names`: 이름별로 `CliError(/안전하지 않은 ZIP 엔트리/)`가 나고 `dir`은 비어 있어야 한다. 대상 이름은 `../x`, `/abs`, `C:/x`, `a\\b`, `//server/share/x`, `a:stream`, `a//b`, `a/./b`이다. 엔트리 단위로 검사하므로 오류 전에 쓴 파일이 있으면 지운다.
  - `rejects symlinks, encryption and duplicates`: `mode: 0o120777`, `flags: 1`, `README.md`와 `readme.md`가 함께 있는 경우, NFC·NFD로 같은 이름이 둘 있는 경우를 각각 거부한다.
  - `enforces count and size limits`: 엔트리 2,001개, 5 MiB + 1바이트 파일, 합계 50 MiB 초과를 각각 거부한다.
  - `requires template files`: `packages/gateway-dev/package.json`이 빠지면 `/필수 파일.*packages\/gateway-dev\/package.json/`.
  - `reports corrupt archives`: 임의 바이트는 `/ZIP을 읽을 수 없습니다/`.
- [ ] **Step 3: 실패 확인** — `node --test gateway-cli/extract.test.mjs`가 FAIL이어야 한다.
- [ ] **Step 4: 구현**
  - `yauzl.fromBuffer(zip, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true })`로 연다.
  - yauzl의 경로 오류는 “안전하지 않은 ZIP 엔트리”로 바꿔 표시한다.
  - 파일은 `openReadStream`으로 읽으면서 실제 바이트 수로 한도를 판단한다.
  - 쓰기는 `writeFile(path, data, { flag: 'wx' })`로 한다.
  - 필수 파일 검사는 전체 엔트리를 처리한 뒤에 한다.
- [ ] **Step 5: 통과 확인** — `npm test --prefix gateway-cli`가 PASS여야 한다. 기존 19개 테스트도 포함한다.
- [ ] **Step 6: 커밋** — `git commit -m "Extract starter ZIPs with path and size validation"`

### Task 5: 프로젝트 설정 반영과 배치

**Files:**
- Create: `gateway-cli/project.mjs`, `gateway-cli/project.test.mjs`

**Interfaces:**
- Consumes: `CliError`. 테스트 픽스처로 저장소의 `apps/starter-template` 파일을 읽는다.
- Produces:
  - `validateAppConfig(config: unknown): string[]`. 스타터 `validateAppConfig`와 같은 규칙이다.
  - `initProject(dir: string, appConfig: object): Promise<void>`. 대상 파일은 `app.config.json`, `index.html`, `package.json`, `package-lock.json`이다.
  - `fallbackConfig(dir: string, registered: { app, displayName, description, apis }): Promise<object>`.
  - `placeProject(source: string, target: string): Promise<void>`. 대상이 이미 있으면 `CliError`에 `code: 'EEXIST'`를 붙여 던진다.

- [ ] **Step 1: 실패 테스트**
  - `matches the starter validator`: 고정 입력 집합에 대해 `validateAppConfig(x).length === 0`과 스타터 `scripts/app-config.mjs`의 결과가 같아야 한다. 입력은 유효 설정, 예약어 `api`, 포트 5172·5180, `gatewayUrl` 3종(`http://localhost:5000`, `http://gw.example`, `''`), `deploy.fqdn` 누락을 포함한다. 스타터 모듈은 테스트에서만 불러온다.
  - `initializes names and config`: 스타터 파일을 복사한 임시 디렉터리에 `initProject`를 실행한다. 아래를 확인한다.
    - `app.config.json`은 입력과 깊은 비교로 같고 BOM이 없으며 끝이 `}\n`이다.
    - `<title>할 일 &lt;x&gt; &amp; y</title>`이다(`displayName: '할 일 <x> & y'`).
    - `package.json.name`, lock 최상위 `name`, `packages[""].name`이 `todo-x`이고 `dependencies`는 바뀌지 않았다.
  - `accepts BOM and CRLF template JSON`: 템플릿 `package.json`에 BOM과 CRLF를 넣어도 성공한다.
  - `rejects invalid gateway config`: `port: 80`이면 `CliError`가 나고 파일은 바뀌지 않는다.
  - `fallback keeps template defaults`: `gatewayUrl`은 `''`, `port`는 템플릿 값, `app`·`displayName`·`description`·`apis`는 입력값이다.
  - `places exclusively`: 아래를 확인한다.
    - 대상이 없으면 모든 파일이 복사된다(숨김 디렉터리 포함).
    - 대상이 이미 있으면 `code === 'EEXIST'`이고 대상 안의 기존 파일 내용이 그대로다.
    - 복사 중 실패하면 직접 만든 대상만 지워진다. `source`에 읽을 수 없는 파일을 만들거나 `cp`를 주입해 실패시킨다.
- [ ] **Step 2: 실패 확인** — `node --test gateway-cli/project.test.mjs`가 FAIL이어야 한다.
- [ ] **Step 3: 구현**
  - JSON은 BOM을 제거하고 파싱한 뒤 `JSON.stringify(x, null, 2) + '\n'`으로 쓴다.
  - `<title>`은 `/<title>[^<]*<\/title>/` 첫 일치를 교체하고, 일치가 없으면 `CliError`를 던진다.
  - `placeProject`는 `mkdir(target)`(비재귀) 뒤 `cp(source, target, { recursive: true, errorOnExist: true, force: false })`를 실행한다. 실패하면 `rm(target, { recursive: true, force: true })`로 정리한다. `mkdir`이 `EEXIST`이면 정리하지 않는다.
- [ ] **Step 4: 통과 확인** — `npm test --prefix gateway-cli`가 PASS여야 한다.
- [ ] **Step 5: 커밋** — `git commit -m "Initialize and place gwctl-created starter projects"`

### Task 6: `apps create` 오케스트레이션·CLI·도움말

**Files:**
- Create: `gateway-cli/create.mjs`
- Modify: `gateway-cli/cli.mjs:33-53`, `gateway-cli/help.mjs`, `gateway-cli/gwctl.test.mjs`

**Interfaces:**
- Consumes:
  - `changeApp`(`change.mjs`)
  - `downloadTemplate`, `TEMPLATE_REPOSITORY`(작업 3)
  - `extractTemplate`(작업 4)
  - `initProject`, `fallbackConfig`, `placeProject`, `validateAppConfig`(작업 5)
  - `createClient()` 반환값의 `read(app, configFile)`
- Produces: `createProject({ client, app, fields, dryRun, confirm, cwd, fetcher = fetch, log = console.error }): Promise<object>`.
  - 성공하면 `{ app, path, template, registered: true, appConfig: 'gateway' | 'template' }`를 반환한다. `'template'`이면 `warning` 문자열을 함께 넣는다.
  - dry-run이면 `{ dryRun: true, path, templateRepository, preview }`를 반환한다.
  - 승인을 거절하면 `{ applied: false }`를 반환한다.
  - 실패하면 `CliError`를 던진다. 등록 뒤 실패에는 `registered: true`를 붙인다.

- [ ] **Step 1: 실패 테스트** — `gwctl.test.mjs`
  - 모의 GitHub는 `makeZip`과 스타터 실제 파일로 ZIP을 만든다. 모의 Gateway는 기존 `fixture()` 패턴을 따르며 `GET`·`POST`·`GET …/app.config.json` 응답을 순서대로 지정한다.
  - `create downloads, registers once and writes the gateway config`: 아래를 확인한다.
    - Gateway 요청 메서드는 `['GET', 'GET', 'POST', 'GET']`이고 마지막 URL은 `/todo-x/app.config.json`이다.
    - `todo-x/app.config.json`이 Gateway 응답과 같다.
    - GitHub 요청에는 `Authorization`이 없다.
    - stderr 로그에 템플릿 tag와 경로가 나온다.
  - `create stops for an existing app without touching disk or GitHub`: 사전 `GET` `200`과, 사전 `404` 뒤 `POST` `409` 두 경우를 확인한다.
    - 둘 다 `/이미 있는 앱.*gwctl apps config todo-x/`이다.
    - 대상 폴더가 없다.
    - 첫 경우는 GitHub 요청 0건이다.
  - `create refuses an existing target before any request`: 대상 폴더가 이미 있으면 Gateway·GitHub 요청이 모두 0건이다.
  - `dry-run and declined approval leave nothing`: 아래를 확인한다.
    - dry-run은 GitHub 0건, `POST` 0건이고 결과의 `dryRun`이 `true`이다.
    - 승인 거절은 `POST` 0건, 대상 폴더 없음, 결과 `{ applied: false }`이다.
    - 두 경우 모두 `cwd`에 새 항목이 없고 OS 임시 디렉터리에 `gwctl-create-` 잔여물이 없다.
  - `download or ZIP failures never register`: checksum 불일치와 `../x` 엔트리에서 `POST`는 0건이다.
  - `post-registration failures explain recovery`: 아래 두 경우를 확인한다.
    - 설정 `GET`이 `500`이면 결과 `appConfig`는 `'template'`이고 `warning`이 `/gwctl apps config todo-x/`와 일치한다. 파일은 `fallbackConfig` 내용이다.
    - `placeProject`가 `EEXIST`이면(POST 뒤에 대상 폴더를 만드는 fetcher 훅) `CliError`에 `registered === true`가 붙고 메시지가 `/Gateway에 등록되었습니다/`와 일치한다.
  - 기존 `executable shows topic-specific help…`에 `apps create --help`가 `/스타터 ZIP/`과 `/이미 있으면/`을 포함하는지 확인하는 단언을 추가한다.
  - 기존 `executable applies add and set without a TTY…` 패턴으로 `create --no-confirm`을 실행한다. `cwd`는 임시 디렉터리, preload는 GitHub·Gateway를 함께 모의한다. 종료 코드 0, stdout JSON의 `registered: true`, `todo-x/package.json`이 있는지 확인한다.
- [ ] **Step 2: 실패 확인** — `npm test --prefix gateway-cli`에서 새 테스트가 FAIL이어야 한다.
- [ ] **Step 3: `create.mjs` 구현** — 명세 3장의 처리 순서를 따른다.
  - 임시 디렉터리는 `mkdtemp(join(tmpdir(), 'gwctl-create-'))`로 만들고 `finally`에서 지운다.
  - `confirm`은 로그(`템플릿 <tag> → <path>`)를 먼저 출력한 뒤 호출한다.
  - 사전 `200`, `changeApp` 409, POST 409는 모두 `이미 있는 앱입니다: <id>. 설정만 받으려면 gwctl apps config <id>를 실행하세요.`로 바꾼다.
  - 템플릿 검증 실패 문구에는 `최신 템플릿과 맞지 않으면 gwctl을 업데이트하세요.`를 덧붙인다.
  - 등록 후 문구는 명세의 두 문장을 그대로 쓴다.
- [ ] **Step 4: `cli.mjs`·`help.mjs` 수정**
  - `cli.mjs`
    - `['add', 'set']`을 `['add', 'set', 'create']`로 바꾼다.
    - `action === 'create'`이면 `createProject({ client, app: change.app, fields: change.fields, dryRun: change.dryRun, confirm, cwd: process.cwd() })`를 호출한다.
    - 결과가 `applied === false`이면 기존 취소 오류를 쓴다.
    - 그 밖에는 stdout에 `format(result)`를 출력하고, `warning`이 있으면 stderr 출력과 `process.exitCode = 1`을 설정한다.
    - 성공 시 stderr로 `다음 단계: cd <앱 ID> → npm ci → npm run dev`를 출력한다.
    - 등록 후 실패한 `CliError`는 기존 catch가 메시지를 출력한다.
  - `help.mjs`
    - 전체·`apps` 목록에 `gwctl apps create <앱 ID> [옵션]   스타터 ZIP으로 새 앱 프로젝트를 만들고 등록`을 추가한다.
    - `commandUsage['apps create']`에 아래 내용을 적는다.
      - 처리 순서
      - 생성 경로는 현재 디렉터리 아래 앱 ID 폴더
      - 같은 ID의 앱이나 폴더가 이미 있으면 중단
      - 등록 후 실패 시 `gwctl apps config`
      - `npm ci`를 자동 실행하지 않음
      - `${changeOptions}`
      - 예제 `gwctl apps create todo-x --display-name "할 일" --dry-run`
- [ ] **Step 5: 통과 확인** — `npm test --prefix gateway-cli`가 전체 PASS여야 한다.
- [ ] **Step 6: 커밋** — `git commit -m "Add gwctl apps create to scaffold and register starter apps"`

### Task 7: 문서와 상태 갱신

**Files:**
- Modify: `manual/gateway-management-cli.md`, `manual/client-app-development-guide.md`(“앱 준비와 등록”), `apps/starter-template/README.md`(“템플릿 zip 만들기”), `infra/README.md`, `docs/README.md`, `docs/research/starter-template-release-distribution.md`(상태 줄), 이 계획과 명세의 상태 줄

- [ ] **Step 1:** 매뉴얼을 갱신한다.
  - `gateway-management-cli.md`의 “사람이 변경을 적용할 때”에 `apps create` 절을 추가한다. 예제, 이미 있는 앱·폴더, 등록 후 복구를 다룬다.
  - `client-app-development-guide.md`에 Web 경로(스타터 ZIP + 설정 다운로드)와 CLI 경로를 각 3줄 이내로 추가한다.
- [ ] **Step 2:** 스타터 README의 ZIP 절을 고친다. Release latest 링크를 먼저 안내하고, 로컬 생성은 저장소 루트의 `git archive --format=zip --output=starter-template.zip HEAD:apps/starter-template`로 바꾼다.
- [ ] **Step 3:** `infra/README.md`에 “GitHub Release” 절을 추가한다.
  - `release` environment와 필수 검토자 설정
  - `vX.Y.Z` 태그 push 절차
  - 모든 stable 릴리즈에 두 asset 포함
  - 게시 실패 시 draft 삭제 후 재실행
  - 첫 릴리즈 → Gateway 배포 순서
- [ ] **Step 4:** `docs/README.md`의 명세·계획 상태를 “구현됨”(실제 Release 게시 전이면 “구현됨 · 첫 릴리즈 미게시”)으로, 리서치 상태를 “구현됨”으로 갱신한다.
- [ ] **Step 5:** 문서 링크를 확인한다. `Select-String`으로 새 앵커와 상대 경로가 실제 파일·헤딩과 맞는지 점검한다.
- [ ] **Step 6: 커밋** — `git commit -m "Document starter releases and gwctl apps create"`
