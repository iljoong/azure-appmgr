# 스타터 ZIP 릴리즈 배포와 `gwctl apps create` 리서치

**조사일:** 2026-12-11 · **갱신일:** 2026-12-12 (명령 범위 결정 반영)

**상태:** 구현됨 · `v0.1.0` 게시·Gateway 배포 완료(2026-12-12). 이 리서치를 바탕으로 [설계](../superpowers/specs/2026-12-12-starter-template-release-distribution-design.md)를 확정해 구현했다. 아래 내용은 구현 전 조사 기록이며 현재 동작은 설계와 코드를 따른다.

## 결론

요청한 방식으로 구현할 수 있다. **`apps/starter-template`만 담은 ZIP을 GitHub Release asset으로 공개 발행하고, 개발자 페이지와 `gwctl apps create <앱 ID>`가 같은 asset을 사용**하는 구성을 권장한다.

- 개발자 페이지에는 **공통 스타터 ZIP 다운로드** 링크를 추가한다. 현재의 **앱별 `app.config.json` 다운로드**는 유지한다.
- `gwctl apps create <앱 ID>`는 **템플릿 다운로드·압축 해제 → Gateway 개발 앱 등록(`apps add`와 같은 경로) → 등록된 앱의 `app.config.json` 반영**을 한 명령으로 수행한다.
- **같은 ID의 앱이 이미 등록되어 있으면 생성을 중단**한다. 기존 앱에 프로젝트를 붙이는 동작은 제공하지 않는다. 로컬 대상 폴더가 이미 있어도 중단한다.
- 되돌리기 어려운 원격 등록은 로컬 준비(다운로드·검증·압축 해제)가 모두 성공한 뒤 마지막에 가깝게 수행한다.
- 다운로드 프록시·브라우저 ZIP 재작성·자동 `npm install`·Git 초기화는 범위에서 제외한다.

원격 관찰 시점(2026-12-11, 2026-12-12 재확인)에 `iljoong/azure-appmgr`는 **public**이고 Release는 없었다. 따라서 첫 asset 발행이 필요하다. 저장소 공개 범위는 앞으로도 같다고 보장되지 않는다.

### 결정 이력

| 일자 | 결정 |
| --- | --- |
| 2026-12-11 | 초안은 로컬 생성만 하는 최상위 `gwctl create`와 원격 등록 분리를 권장했다. |
| 2026-12-12 | 사용자 요청에 따라 `apps` 그룹의 `gwctl apps create`로 바꾸고 등록·설정 반영까지 포함한다. 이미 등록된 앱 ID는 중단한다. |

### 배포 방식 비교

| 방식 | 판단 |
| --- | --- |
| **GitHub Release asset** | **권장.** 공개 저장소에서 인증 없이 받을 수 있고, 고정 latest 링크·버전별 링크·checksum asset을 함께 제공한다. 추가 인프라가 없다. |
| GitHub 자동 source archive | 전체 모노레포 스냅샷이라 템플릿 전용 패키지가 아니다. |
| npm 패키지(`npm create`) | 별도 레지스트리 발행·토큰·패키지명 관리가 추가된다. |
| Azure Blob·GitHub Pages 공개 호스팅 | 별도 리소스·발행 권한·캐시 정책이 필요하다. |
| Gateway가 ZIP 제공 | Gateway 로그인이 필요해 "어디서나 공개 접근" 요구와 맞지 않고 Gateway 배포와 템플릿 버전이 묶인다. |

## 1. 현재 코드 리뷰

브랜치 변경분 리뷰가 아니라, 요청 기능을 추가할 때의 **현행 코드 적합성·구현 장애 요인** 리뷰다. 아래 우선순위는 기존 운영 장애의 심각도가 아니라 구현 시 먼저 해결할 순서다.

### 우선순위 높음: 로컬 준비와 원격 등록의 순서·실패 처리를 정해야 한다

현재 CLI는 `auth`와 `apps`만 인식한다. 도움말을 제외한 정상 명령은 명령 검증 뒤 사용자 프로필을 검증하고 `openAuth()`로 OS 인증 저장소를 연다. [명령 분기와 인증 초기화](../../gateway-cli/cli.mjs#L29-L49)

**제안:** `apps create`는 원격 등록을 포함하므로 `apps add`와 같은 분기에 둔다. 따라서 `~/.gwctl/config.json`, 로그인, `allowApply`, TTY 승인(또는 `--no-confirm`)을 그대로 요구한다. 옵션 파싱은 기존 `parseChange()`를, 등록은 기존 `changeApp(client, 'add', ...)`를 재사용해 승인 미리보기·`409` 처리 계약을 바꾸지 않는다. [기존 변경 처리](../../gateway-cli/change.mjs#L20-L77)

이미 등록된 앱은 중단해야 한다. 기존 `changeApp()`은 조회 결과가 있으면 `409: 같은 ID의 앱이 이미 있습니다.`로 중단하지만, 이 검사는 다운로드 **이후** 호출된다. 또한 Gateway는 관리 권한이 없는 앱을 `404`로 숨기므로, 다른 사람의 앱은 사전 조회로 보이지 않고 `POST`에서 `409`가 날 수 있다. [조회·권한 처리](../../gateway/src/developer.mjs#L95-L96)

**제안:** 다운로드 전에 한 번 조회해 기존 앱을 빠르게 거절하고, 등록 시점의 `409`도 같은 "이미 있는 앱" 오류로 처리한다. 두 경우 모두 로컬 대상 폴더를 만들지 않고 CLI 임시 디렉터리만 정리한다.

등록이 성공한 뒤의 실패(설정 조회·파일 반영)는 원격 상태를 되돌릴 수 없다. CLI에는 앱 삭제가 없고 삭제는 Web에서만 한다. 같은 ID로 다시 `apps create`를 실행하면 "이미 있는 앱" 규칙으로 중단되므로 별도 복구 안내가 필요하다(4장).

### 우선순위 높음: 기존 CI를 태그 릴리즈에서 그대로 재사용하면 검증이 건너뛰어질 수 있다

`ci.yml`은 `workflow_call`을 지원하지만 `verify` job의 조건은 PR 또는 기본 브랜치 이름이다. 태그를 ref로 사용하는 릴리즈 워크플로에서 호출하면 태그 이름은 기본 브랜치와 달라 이 job이 실행되지 않는다. 릴리즈 워크플로가 검증을 재사용한다고 가정해서는 안 된다. [CI 이벤트·job 조건](../../.github/workflows/ci.yml#L3-L18)

**제안:** 릴리즈 ref에서도 실제 검증이 실행되도록 재사용 조건을 명시적으로 정리하거나 릴리즈 전용 검증 job을 둔다. 최종적으로는 **릴리즈 ZIP을 격리된 디렉터리에 풀어 검증**해야 한다. 저장소 안의 원본만 검사하면 ZIP에서 빠진 파일을 발견하지 못한다.

현재 두 워크플로는 GitHub Release asset을 게시하지 않는다. Azure 배포 워크플로의 `release`는 컨테이너 이미지·ACA revision 배포이며 GitHub Release와 다르다. [CI](../../.github/workflows/ci.yml) · [ACA 배포](../../.github/workflows/deploy.yml)

### 우선순위 높음: Gateway 관리 API용 HTTP 클라이언트를 ZIP 다운로드에 재사용하면 안 된다

`createClient()`는 Gateway 고정 경로에 Entra Bearer를 보내고, 리디렉션을 따르지 않으며, 성공 응답을 JSON으로 읽는다. ZIP 다운로드는 바이너리 응답과 GitHub의 asset 리디렉션을 처리해야 하므로 계약이 다르다. [관리 클라이언트](../../gateway-cli/client.mjs#L29-L58)

**제안:** GitHub 공개 다운로드에는 인증 헤더 없는 별도 downloader를 사용한다. Gateway 쿠키·Bearer·페어링 키를 GitHub로 전달하지 않는다. 비공개 배포가 필요해질 때만 별도의 GitHub 인증 방식을 설계한다.

### 우선순위 중간: 템플릿은 이미 독립적이지만 숨김 파일과 로컬 패키지를 모두 포함해야 한다

스타터의 개발 플러그인은 외부 모노레포 경로가 아니라 `file:packages/gateway-dev`에 있다. 따라서 해당 디렉터리와 lockfile을 함께 넣으면 구조상 독립 배포가 가능하다. `.github`에는 에이전트 지침·참고 문서·배포 Bicep이 있으므로 숨김 디렉터리라는 이유로 제외하면 안 된다. [로컬 의존성](../../apps/starter-template/package.json#L17-L19) · [독립 스타터 설계](../superpowers/specs/2026-12-08-app-template-harness-design.md)

스타터 디렉터리에서 README의 `git archive ... HEAD`를 실행하면 템플릿이 ZIP 루트로 내보내진다. **해당 명령 자체를 전체 모노레포를 압축하는 오류로 판단하지 않았다.** 다만 워크플로의 기본 작업 디렉터리는 달라질 수 있으므로 저장소 루트에서는 하위 트리를 명시하는 편이 명확하다.

```powershell
# 저장소 루트 기준. 릴리즈에서는 HEAD가 발행할 태그의 커밋이어야 한다.
git archive --format=zip --output=starter-template.zip HEAD:apps/starter-template
```

Git 추적 파일을 사용하면 로컬 `node_modules`, `dist`, `.env` 등이 통상 제외되지만, **민감 파일을 실수로 추적한 경우까지 막아 주지는 않는다.** 발행 전 파일 목록과 템플릿 기본 설정도 검사한다. [현재 ZIP 안내](../../apps/starter-template/README.md#템플릿-zip-만들기) · [Git archive](https://git-scm.com/docs/git-archive)

### 우선순위 중간: 등록 후 받은 설정으로 프로젝트를 초기화한다

서버는 이미 `GET /gw/api/dev/apps/{app}/app.config.json`으로 저장된 앱 정보, Gateway 주소, 기본 포트 `5175`, 배포 대상을 내려준다. `gwctl apps config <앱 ID>`도 같은 응답을 출력한다. ZIP 생성 기능이나 일반 템플릿 다운로드 링크는 아직 없다. [설정 응답](../../gateway/src/developer.mjs#L97-L108) · [기존 UI 링크](../../gateway/public/admin.js#L124-L130)

**제안:** `apps create`는 등록 직후 이 설정을 조회해 새 프로젝트의 `app.config.json`으로 쓴다. 새로 만든 프로젝트이므로 덮어쓸 사용자 변경이 없고, 서버 응답은 템플릿 validator가 요구하는 모든 필드를 포함한다. 템플릿 규칙상 `gatewayUrl`·`deploy.*`를 비워 두는 것은 **템플릿 저장소**에 대한 규칙이며, 개인 앱 저장소에서는 채워도 된다. [스타터 README](../../apps/starter-template/README.md#L74)

## 2. GitHub 공식 자료 확인

| 주제 | 확인된 사실 | 이 저장소에 대한 의미 |
| --- | --- | --- |
| 자동 source archive와 asset | 자동 ZIP은 저장소 ref의 스냅샷이고, Release에는 별도 asset을 첨부할 수 있다. [source archive](https://docs.github.com/en/repositories/working-with-files/using-files/downloading-source-code-archives) · [release 링크](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases) | 전체 저장소의 `Source code (zip)` 대신 템플릿 전용 asset이 필요하다. |
| 최신 다운로드 링크 | `/releases/latest/download/<asset-name>`으로 latest release의 같은 이름 asset에 연결할 수 있다. [공식 링크 형식](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases) | 파일명은 버전 접미사 없는 `starter-template.zip`으로 고정할 수 있다. |
| latest 범위 | latest는 제품별이 아닌 저장소별이다. draft·prerelease는 latest 대상이 아니며 `make_latest` 설정도 있다. [Releases API](https://docs.github.com/en/rest/releases/releases#get-the-latest-release) | `starter-*` 태그 접두사만으로 템플릿 전용 latest가 생기지 않는다. |
| asset 응답 | 바이너리 asset API는 `Accept: application/octet-stream`에 대해 `200` 또는 `302`를 반환할 수 있다. asset metadata의 `digest`는 nullable이다. [asset API](https://docs.github.com/en/rest/releases/assets#get-a-release-asset) | CLI는 리디렉션과 digest 누락 정책을 구현해야 한다. |
| REST API 제한 | 비인증 요청의 기본 제한은 IP당 시간당 60회, 일반적인 사용자 인증 요청은 시간당 5,000회다. [rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) | 이 수치는 REST API 제한이지 모든 Release 바이너리 다운로드의 동일 제한이 아니다. 공유 IP 환경에서 metadata 조회 실패도 다룬다. |
| 비공개 저장소 | 적절한 GitHub 권한이 필요하고 권한 부족은 `404`로 보일 수도 있다. [REST 인증](https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api) | Gateway에 로그인했다고 비공개 GitHub asset 접근 권한이 생기지는 않는다. |
| 불변 릴리즈 | 활성화된 immutable release는 게시 후 asset·태그를 보호한다. draft에서 asset을 준비하고 게시하는 흐름이 권장된다. [immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases) | 같은 버전의 ZIP을 교체하기보다 새 버전을 발행한다. 이 저장소의 해당 설정 활성화 여부는 확인하지 않았다. |
| 업로드 덮어쓰기 | `gh release upload --clobber`는 기존 asset을 먼저 삭제하며, 업로드 실패 시 이전 파일이 사라질 수 있다. [gh release upload](https://cli.github.com/manual/gh_release_upload) | 최초 배포 자동화에서 무조건적인 `--clobber` 재실행을 피한다. |
| Actions 권한 | `GITHUB_TOKEN`은 필요한 최소 권한으로 제한하고 `GH_TOKEN`으로 CLI에 전달할 수 있다. [Actions 인증](https://docs.github.com/en/actions/tutorials/authenticate-with-github_token) | 발행 job에만 `contents: write`를 주고 기존 검사 job은 읽기 권한을 유지한다. |

### 권장 릴리즈 계약

이 저장소에는 아직 관찰된 릴리즈가 없으므로, **우선 저장소 단일 stable 릴리즈 흐름**을 권장한다. 예를 들어 `v0.1.0`에 아래 asset을 함께 올린다.

```text
v0.1.0
  starter-template.zip
  starter-template.zip.sha256
```

- ZIP 내부 루트는 `app.config.json`, `package.json`, `.github`, `packages` 등이 바로 있는 구조로 고정한다. 추가 최상위 래퍼 폴더는 넣지 않는다.
- 이 저장소의 **모든 stable 릴리즈에 두 asset을 포함**한다는 규칙이 있어야 Web의 latest 링크가 계속 유효하다.
- 향후 `gwctl`이나 Gateway를 서로 독립적으로 릴리즈하고 싶다면 별도 저장소·전용 버전 목록 등 템플릿 채널 선택 방식을 먼저 도입한다. 태그 접두사만 바꾸고 latest 링크를 그대로 쓰면 안 된다.
- Web은 아래 고정 링크를 사용하고, CLI는 latest metadata를 **한 번 조회해 tag를 확정한 뒤 그 tag의 ZIP과 checksum**을 받는다. ZIP과 checksum을 각각 latest URL로 받으면 중간 릴리즈 갱신으로 버전이 엇갈릴 수 있다.

```text
https://github.com/iljoong/azure-appmgr/releases/latest/download/starter-template.zip
https://github.com/iljoong/azure-appmgr/releases/download/v0.1.0/starter-template.zip
```

Checksum은 실제 업로드할 ZIP 바이트에서 생성한다. 파일 집합이 같더라도 다른 archive 생성 방식의 ZIP 바이트까지 같다고 가정하지 않는다. checksum 비교는 손상·파일 혼동 검출 수단이며 같은 게시자가 바꿀 수 있는 checksum만으로 게시자의 신뢰성까지 증명하지는 않는다.

권장 기본 검증원은 필수 asset인 `.sha256` 파일이다. API의 `digest`가 `null`이어도 유효한 checksum 파일이 있으면 검증할 수 있다. API digest까지 제공되면 추가로 일치 여부를 확인할 수 있다.

## 3. 개발자 페이지 UX

**권장:** `/gw/dev` 제목 영역에 `스타터 ZIP 다운로드` 링크를 두고, 앱 목록의 기존 `설정 다운로드`는 그대로 둔다. [페이지 헤더](../../gateway/src/developer-page.mjs#L3-L10)

```text
스타터 ZIP 다운로드 → 압축 풀기 → 앱 등록 또는 기존 앱 선택
→ 해당 앱의 app.config.json 다운로드 → 프로젝트에 반영 → npm ci
```

이는 **공통 ZIP과 개인별 설정을 별도로 받는 방식**이다. 첫 요청의 “개발자 페이지에서 해당 패키지 다운로드”를 만족하면서 ZIP을 사용자별로 다시 만들 필요가 없다.

현재 페이지 CSP의 `connect-src`는 `'self'`다. 따라서 브라우저에서 GitHub를 `fetch()`해 Blob으로 만드는 방식은 기존 CSP와 맞지 않으며 별도 CORS 검토도 필요하다. 일반 `<a href="https://github.com/...">` 탐색·다운로드 링크로 연결하고, 크로스오리진 `download` 속성으로 파일명 강제를 기대하지 않는 편이 단순하다. 파일명과 첨부 응답은 GitHub에 맡긴다. [현재 CSP](../../gateway/src/http.mjs#L11)

공개 asset이므로 페이지 접근에 Gateway 권한이 필요하더라도 ZIP 자체는 링크를 아는 누구나 받을 수 있다. 패키지 배포까지 개발자에게만 제한해야 한다면 공개 Releases 방식은 요구사항과 맞지 않으므로 비공개 배포 설계를 별도로 해야 한다.

**별도 후속 범위:** 앱 행에서 한 번에 `{app-name}.zip`과 개인별 설정을 받게 하려면 서버의 안전한 ZIP 재작성, 별도 응답 경로, 권한 검사·캐시 정책이 필요하다. 현재 요청에 필수라고 보지 않았다.

## 4. `gwctl apps create <앱 ID>` 권장 동작

### 명령 형태

```text
gwctl apps create <앱 ID> [--display-name <이름>] [--description <설명>] [--api <API>]...
                          [--json <JSON|@파일>] [--dry-run] [--no-confirm]
```

- 등록 옵션은 `apps add`와 같다(`parseChange()` 재사용). `--display-name`을 생략하면 앱 ID를 표시명으로 등록하는 것을 권장한다.
- `--static-upstream`은 배포 전에는 의미가 없으므로 허용 여부는 설계 시 정한다. 허용한다면 `apps add`와 같은 검증을 따른다.
- `--dry-run`은 사전 검사와 등록 미리보기만 출력하고 다운로드·파일 쓰기·등록을 하지 않는다.
- 쓰기 조건(`allowApply`, TTY 승인 또는 `--no-confirm`)은 `apps add`와 같다.

### 성공 경로

1. **입력 검증:** `checkApp()`과 같은 앱 ID 규칙을 적용한다. 대상은 경로 입력이 아니라 `현재 디렉터리\앱-ID` 하나다. [기존 검증](../../gateway-cli/client.mjs#L16-L20)
2. **로컬 사전 검사:** 대상 파일·폴더·링크가 이미 있으면 중단한다. 병합·덮어쓰기 옵션은 넣지 않는다.
3. **원격 사전 검사:** 로그인 후 앱을 조회한다. **응답이 `200`이면 "이미 있는 앱"으로 중단**한다. `404`일 때만 계속한다. 그 밖의 오류도 중단한다.
4. **템플릿 확보:** 저장소·asset 이름을 고정하고 latest stable의 tag를 확정한다. 인증 헤더 없는 downloader로 **같은 tag의** ZIP과 checksum을 받는다. HTTP 상태, 시간 초과, 제한 응답, 바이트 수를 검증한다.
5. **검증·압축 해제:** CLI가 소유한 임시 디렉터리에서 checksum, ZIP 구조, 필수 파일을 검사하고 압축을 푼다. 다운로드한 스크립트는 실행하지 않는다.
6. **등록:** `changeApp(client, 'add', ...)`로 승인 미리보기를 보여 주고 `POST`한다. 승인이 거부되거나 `409`가 나면 **"이미 있는 앱"으로 중단**하고 임시 디렉터리만 정리한다.
7. **설정 반영:** `GET .../app.config.json` 응답을 템플릿 validator로 검증한 뒤 임시 프로젝트의 `app.config.json`에 쓴다. `index.html`의 `<title>`, `package.json`, lockfile의 이름도 맞춘다.
8. **배치:** 최종 경로를 배타적으로 확보한 뒤 파일을 옮긴다. 대상이 도중에 생기면 중단하며 다른 프로세스의 파일은 삭제하지 않는다.
9. **안내:** 생성 경로, 템플릿 tag, 등록된 앱 ID, 다음 단계(`npm ci`, 개발 서버 실행)를 출력한다. 의존성 설치와 Git 초기화는 하지 않는다.

임시 디렉터리의 `rename()` 한 번만으로 모든 OS에서 “기존 대상 절대 덮어쓰기 금지”가 보장된다고 가정하지 않는다. 구현 시 배타적 대상 생성과 자신이 만든 파일만 정리하는 소유권 규칙을 테스트한다.

### 실패 처리

| 실패 시점 | 원격 상태 | 로컬 처리 | 안내 |
| --- | --- | --- | --- |
| 1~3단계(검증·기존 폴더·기존 앱) | 변경 없음 | 아무것도 만들지 않음 | 이미 있는 앱이면 `gwctl apps config <앱 ID>`로 설정만 받을 수 있음을 안내 |
| 4~5단계(다운로드·checksum·ZIP 오류) | 변경 없음 | 임시 디렉터리 정리 | 재시도 안내 |
| 6단계(승인 거부·`409`·등록 오류) | 변경 없음 | 임시 디렉터리 정리 | `409`는 "이미 있는 앱"으로 표시 |
| 7~8단계(설정 조회·검증·배치 오류) | **앱 등록됨** | 가능한 경우 템플릿 기본 설정에 앱 ID만 반영해 배치하고, 불가능하면 임시 디렉터리 정리 | 앱이 등록되었음을 명시하고 `gwctl apps config <앱 ID>`로 설정을 다시 받거나 Web에서 앱을 삭제한 뒤 다시 실행하도록 안내 |

등록 후 실패 시 CLI가 원격 앱을 자동 삭제하지 않는다. 현재 CLI에는 삭제 명령이 없고 삭제는 Web 관리 화면의 책임이다.

### 파일별 초기화 계약

| 파일·필드 | 권장 처리 |
| --- | --- |
| 생성 경로 | `현재 디렉터리\앱-ID` |
| `app.config.json` | 등록 직후 Gateway 설정 응답 전체를 사용한다(`app`, `displayName`, `description`, `apis`, `port: 5175`, `gatewayUrl`, `deploy.*`). 쓰기 전에 템플릿 validator로 검증한다. |
| `index.html`의 `<title>` | 등록된 `displayName`으로 갱신한다. [스타터 지침](../../apps/starter-template/AGENTS.md) |
| `package.json.name` | 앱 ID로 정리한다. lockfile 최상위 `name`과 `packages[""].name`도 맞추고 의존성 버전은 바꾸지 않는다. |

`app.config.json`을 앱 ID만 있는 JSON으로 쓰면 안 된다. 현재 validator는 표시명, 설명, 포트, API 목록, Gateway 주소, 배포 객체도 요구한다. Vite의 base 경로는 설정의 `app`에서 계산되므로 소스 전체에서 `starter` 문자열을 치환할 필요도 없다. [설정 validator](../../apps/starter-template/scripts/app-config.mjs#L22-L47) · [Vite 설정](../../apps/starter-template/vite.config.ts#L6-L18)

### ZIP 처리 선택

Node 22의 `node:zlib`은 gzip·deflate 등의 압축 스트림 API이며 ZIP 컨테이너 추출 API가 아니다. 외부 `unzip`·PowerShell 실행에 의존하면 지원 OS별 차이가 생긴다. **유지보수되는 ZIP 라이브러리를 검토하되 엔트리를 직접 검증할 수 있는 방식**을 권장한다. 예를 들어 `yauzl`은 엔트리 순회·파일명·압축 해제 크기 검증 인터페이스를 설명한다. 라이브러리 채택과 버전 고정은 구현 시 확정한다. [Node 22 zlib](https://nodejs.org/docs/latest-v22.x/api/zlib.html) · [yauzl 공식 README](https://github.com/thejoshwolfe/yauzl/blob/master/README.md)

필요한 방어 조건은 절대 경로, `..`, Windows 드라이브·UNC·ADS 경로, 심볼릭 링크, 정규화·대소문자 충돌과 중복 파일 거부다. 엔트리 수·개별 파일·전체 압축 해제 크기도 제한한다. 헤더에 적힌 크기만 믿지 않고 실제 읽은 바이트를 제한한다. 이는 아직 없는 downloader의 설계 조건이며 기존 코드에서 발견한 취약점이라는 뜻이 아니다.

## 5. 변경 범위와 검증 기준

| 영역 | 예상 변경 |
| --- | --- |
| `.github\workflows` | 템플릿 검증 → scoped archive → checksum → draft asset 업로드 → 게시. 발행 job만 `contents: write`. |
| `gateway\src\developer-page.mjs` | 공통 스타터 다운로드 링크와 기존 설정 다운로드와의 구분 안내. |
| `gateway-cli\cli.mjs`, `help.mjs` | `apps create` 라우팅·도움말. `apps add`의 옵션 파싱·쓰기 조건·승인 흐름 재사용. |
| `gateway-cli` 신규 생성 모듈·테스트 | Release 선택, downloader, 안전한 추출과 설정 초기화. ZIP 라이브러리 채택 시 manifest·lockfile 변경. |
| 사용자 문서 | 스타터 README, CLI 매뉴얼, 개발 가이드의 다운로드·생성·등록 절차 갱신. |

수용 기준:

- 발행한 ZIP에는 `.github`, `.env.example`, 배포 Bicep, 로컬 개발 플러그인과 lockfile이 있고 `.env`, 토큰 캐시, `node_modules`, `dist`, `registration`은 없다.
- 격리해 푼 ZIP에서 `npm ci`, `npm run verify`, `npm test --prefix packages\gateway-dev`가 통과한다. 생성 후 프로젝트에서도 설정 검증과 빌드 base가 새 앱 ID를 사용한다.
- `gwctl apps create todo-x`는 승인 후 앱을 한 번만 `POST`로 등록하고, 등록된 앱의 Gateway 설정으로 `todo-x\app.config.json`을 쓴다. 다운로드 요청에는 Gateway Bearer·쿠키를 보내지 않는다.
- 같은 ID의 앱이 이미 있으면(사전 조회 `200` 또는 등록 시 `409`) 로컬 대상 폴더를 만들지 않고 중단한다. 원격 `PATCH`는 호출하지 않는다.
- `--dry-run`·승인 거부 시 다운로드 결과를 남기지 않고 원격 쓰기도 하지 않는다.
- 기존 대상, 예약어·잘못된 이름, 다운로드 `404`, 제한 응답, timeout, checksum 파일 누락·잘못된 형식·불일치, 손상된 ZIP, ZIP 경로 탈출·크기 초과 시 **등록 전에** 실패하며 기존 파일을 보존한다.
- 등록 후 설정 조회·배치가 실패하면 앱이 등록되었다는 사실과 복구 방법을 출력한다.
- 최신 버전이 조회 도중 바뀌어도 ZIP과 checksum은 같은 확정 tag에서 받는다. 필수 checksum asset 누락은 배포 계약 오류로 중단한다.
- Web 링크가 실제 asset을 가리키고 기존 앱별 설정 다운로드의 권한·내용은 바뀌지 않는다.
- 기존 `auth`, `apps add/set`, 승인·ETag 테스트와 help 테스트가 그대로 통과한다.
- 태그 이벤트에서 검증 job이 실제 실행되며 게시 전에 실패를 차단한다.

## 6. 이번 조사에서 확인한 범위

- 현재 CLI·개발자 API의 관련 기존 테스트 **45개가 통과**했다. 실행 명령은 `node --test gateway-cli\gwctl.test.mjs gateway\src\developer.test.mjs`다.
- Git archive를 파일로 남기지 않고 메모리에서 검사했다. 스타터 작업 디렉터리의 `HEAD`와 루트의 `HEAD:apps/starter-template`은 같은 파일 집합을 만들었다. 디렉터리 엔트리 포함 70개, 실제 파일 57개였고 ZIP은 약 90KB였다. 이 수치는 조사 시점의 관찰값이지 패키지 계약이 아니다.
- 필수 숨김 파일·로컬 플러그인 포함, `.env`·빌드 결과·의존성 디렉터리 제외와 배포 기본값 공백을 확인했다. 이름·표시명 변경 설정은 현재 validator에서 오류가 없었다.
- 다운로드할 실제 Release가 관찰되지 않아 **실제 asset 다운로드·새 CLI 생성·다운로드 링크의 브라우저 동작은 검증하지 않았다.** 격리 ZIP의 의존성 설치·전체 빌드도 이번 조사에서는 수행하지 않았다.
- 기능 코드·의존성·GitHub Release·Azure 리소스는 변경하지 않았다.
- 2026-12-12 갱신 시 `gh release list`로 Release가 여전히 없음을 재확인했고, `apps add`의 `changeApp()`·설정 응답 코드를 다시 읽어 명령 범위 변경을 반영했다. 테스트는 다시 실행하지 않았다.

구현 전에 확정할 제품 정책 중 **명령 범위**(`apps create`가 다운로드·등록·설정 반영을 모두 수행)와 **기존 앱 처리**(생성 중단)는 2026-12-12에 결정되었다. 남은 정책은 **공개 배포 허용 여부**와 **저장소 단일 릴리즈 흐름 채택 여부**이며, 기본 권장안은 공개 배포와 단일 stable 흐름이다.
