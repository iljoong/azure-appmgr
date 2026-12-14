# Gateway·gwctl·Worker의 TypeScript 도입 검토

검토일: 2026-12-14 · 기준 리비전: `d5c5a9b`. 아래는 도입 권고이며 구현·배포 결과가 아닙니다.

**권고: 지금은 `.mjs`를 유지하고, 레지스트리와 배포 계약부터 선택적으로 타입 검사합니다.** 주석이 코드보다 읽기 어려워지거나 여러 호출부를 바꿀 때 같은 종류의 불일치가 반복되는 모듈만 `.mts` → `.mjs` 빌드로 전환할 가치가 있습니다. 전체 파일 일괄 전환이나 운영 환경에서 TypeScript 직접 실행은 첫 단계로 권하지 않습니다.

## 1. 현재 구조와 타입 검사의 가치

| 영역 | 현재 구현 | 이 프로젝트에서 타입 검사가 유용한 곳 |
| --- | --- | --- |
| Gateway | [`node:http` 서버](../../gateway/src/server.mjs), Node가 [`index.mjs`](../../gateway/index.mjs)를 직접 실행, [`node --test`와 ESLint](../../gateway/package.json)로 검사 | 레지스트리의 입력·메모리·저장·HTTP 응답 형태 구분. 예를 들어 `staticUpstream`은 검증 직후 `URL \| null`이고, 저장할 때 문자열 또는 `null`이 됩니다. `etag`는 동시성에 필요하지만 저장 대상에서는 제외됩니다([검증](../../gateway/src/registry/validate.mjs)·[직렬화](../../gateway/src/registry/registry.mjs)). |
| `gwctl` | [`cli.mjs`가 `bin` 진입점](../../gateway-cli/package.json)이며 [로컬 `npm link` 또는 Node 직접 실행](../../manual/gateway-management-cli.md#로컬-cli-설치)을 지원 | SAS·Gateway 중계 티켓의 필수 필드와 응답 상태를 구분. 외부 Gateway의 JSON은 지금처럼 검증하고, 검증한 이후에만 내부 타입을 부여합니다([CLI 배포 처리](../../gateway-cli/deployment.mjs)). |
| Worker | 별도 ACA Job에서 [`job.mjs` 직접 실행](../../gateway-worker/Dockerfile). 재실행 시 Table에 저장한 진행 상태를 읽음 | 정상 진행·실패·운영자 확인이 필요한 상태와 각 단계에 필요한 값을 구분. 전이 누락은 정적 검사로 줄일 수 있지만, Queue 재전송에서 중복 동작이 없는지나 ETag 충돌 시 안전하게 멈추는지는 런타임 테스트가 필요합니다([Job](../../gateway-worker/job.mjs)·[상태 전이](../../gateway-worker/worker.mjs)). |
| 스타터와 운영 도구 | `starter-template`·`starter-openai`는 이미 **React·TypeScript·Vite**이고 일부 도구만 `.mjs`입니다. [Gateway 브라우저 스크립트](../../gateway/public)는 `.js`이며, 인프라에는 별도의 `.mjs` 운영 도구가 있습니다. | 스타터의 `tsc -b && vite build`는 유지합니다. Vite는 자체적으로 타입을 검사하지 않으며, 스타터의 `moduleResolution: bundler`를 Node 직접 실행 코드에 그대로 쓰지 않습니다([스타터 설정](../../apps/starter-template/tsconfig.app.json)·[Vite 공식 문서](https://vite.dev/guide/features.html#transpile-only)). |

Gateway·CLI·Worker의 Git 추적 `.mjs`는 82개이며 그중 `*.test.mjs`는 33개입니다. 세 패키지는 Node `>=22.18.0`을 선언하지만, [CI](../../.github/workflows/ci.yml)와 [Gateway](../../gateway/Dockerfile)·[Worker](../../gateway-worker/Dockerfile) 운영 이미지는 Node 24 계열을 사용합니다. 이미지에는 현재 개발 의존성이나 별도 JS 컴파일 단계가 없습니다.

## 2. 선택지 비교

| 방식 | 유지보수·안정성 | 비용·적합한 범위 |
| --- | --- | --- |
| **순수 `.mjs` + 테스트·lint** | 실행과 배포가 단순하고 장애 시 소스와 실행 파일이 같습니다. 필드명·누락 값·함수 인자 변경은 테스트가 덮지 않는 경로까지 자동 검출하지 못합니다. | 안정적인 진입점, 단순 운영 스크립트, 브라우저 자산은 그대로 두는 편이 낫습니다. |
| **`.mjs` + JSDoc + `tsc --noEmit`** | 기존 런타임을 그대로 두고 편집기·CI에서 타입 불일치를 검출합니다. 파일별로 적용할 수 있습니다. | 개발 의존성·CI 검사 시간과 JSDoc 유지보수가 늘어납니다. [JS 타입 추론](https://www.typescriptlang.org/docs/handbook/type-checking-javascript-files.html)은 TS보다 느슨하고, 복합 타입은 주석이 길어집니다. **초기 권고**입니다. |
| **`.mts` → `.mjs` 사전 빌드** | 복합 타입·상태별 유니언·공통 인터페이스를 코드 가까이 명시하고 [`strictNullChecks`](https://www.typescriptlang.org/tsconfig/strictNullChecks.html)나 [분기 완전성 검사](https://www.typescriptlang.org/docs/handbook/2/narrowing.html#exhaustiveness-checking)를 적용하기 쉽습니다. | 빌드 산출물·정적 자산·테스트·이미지·CLI 배포 경로까지 관리해야 합니다. 이 비용을 감수할 만큼 변경이 잦은 내부 모듈에 한정합니다. |
| **Node에서 `.mts` 직접 실행** | 별도의 JS 생성 단계가 없습니다. 하지만 Node는 타입을 지울 뿐 검사하지 않으므로 CI에 `tsc --noEmit`은 여전히 필요합니다. | Node 버전·문법·import 규약을 제약합니다. `node_modules` 아래 TS 파일 실행을 거부하므로 설치 형태로 제공하는 CLI의 기본 경로로는 부적합합니다. 환경이 통제된 내부 도구에서만 별도 검토합니다([Node 공식 문서](https://nodejs.org/docs/latest-v24.x/api/typescript.html)). |

**타입은 런타임 검증을 대체하지 않습니다.** HTTP·환경 변수·Table/Queue·Azure 응답은 신뢰할 수 없는 입력으로 취급하고, 검증을 거쳐 얻은 값만 내부 타입으로 다룹니다. `as`로 단언해도 값이 검증되지 않습니다([TypeScript 타입 단언](https://www.typescriptlang.org/docs/handbook/2/everyday-types.html#type-assertions)). 인가, ETag, 상태 복구, 구버전 데이터 호환성에 대한 기존 검증과 테스트를 유지합니다.

## 3. 마이그레이션 순서와 중단 기준

1. **Gateway 레지스트리에서 작게 시작합니다.** 모듈 몇 개를 대상으로 `allowJs`, `noEmit`, `strict`, `module: NodeNext`를 쓰고, `checkJs`는 전체에 켜지 않은 채 JSDoc과 `// @ts-check`를 붙인 파일부터 CI에서 검사합니다. `allowJs`만으로는 JS 오류가 보고되지 않습니다. `checkJs: true`는 프로젝트에 포함된 JS 전체에 적용되며, 시작 파일을 하나만 지정해도 import된 파일이 포함될 수 있습니다([allowJs](https://www.typescriptlang.org/tsconfig/allowJs.html)·[checkJs](https://www.typescriptlang.org/tsconfig/checkJs.html)·[noEmit](https://www.typescriptlang.org/tsconfig/noEmit.html)·[JSDoc](https://www.typescriptlang.org/docs/handbook/jsdoc-supported-types.html)). 컴파일러와 `@types/node`는 개발 의존성으로 고정하고 [`types: ["node"]`](https://www.typescriptlang.org/tsconfig/types.html)를 명시합니다. Node 22 지원을 유지한다면 타입 선언과 실제 최소 버전 테스트를 맞춥니다. 이 단계에는 소스 확장자, 실행 명령, Dockerfile, 저장 형태를 바꿀 이유가 없습니다.
2. **Gateway·CLI·Worker 사이의 계약으로 넓힙니다.** 두 종류의 업로드 티켓, 상태·이벤트, ETag를 우선합니다. 예를 들어 기존 SAS 응답에 새 구분 필드를 강제하는 대신 현재 응답을 검증해 내부에서만 두 유형으로 정규화할 수 있습니다([Gateway 티켓 생성](../../gateway/src/deployments.mjs)·[CLI 수신](../../gateway-cli/deployment.mjs)). 컴포넌트별 타입만 선언하면 실제 버전 간 호환은 검증되지 않으므로 동일 계약 사례로 구·신버전 응답의 호환성을 테스트합니다. 스키마 패키지나 코드 생성은 계약 변경이 반복돼 중복 유지 비용이 확인될 때 도입합니다. Gateway와 Worker는 [Docker 빌드 컨텍스트가 분리](../../.github/workflows/ci.yml)되어 있어 저장소 상위 경로에 있는 파일을 단순 상대 import해 공유할 수 없습니다.
3. **JSDoc의 비용이 큰 경우에만 단일 패키지에서 빌드형을 시험합니다.** 런타임과 배포 계약을 유지하는 상태 전이·변환 로직부터 선택합니다. `NodeNext`의 `.mts`는 `.mjs`로 출력되며, 출력 기반으로 실행한다면 코드에서 `./module.mjs`를 import하고 TypeScript가 검사 시 `module.mts`를 찾게 할 수 있습니다. 혼합 기간에는 기존 `.mjs`와 변환된 `.mts`를 같은 산출물 트리에 배치하고, 소스와 산출물을 혼용하지 않습니다. 직접 실행은 반대로 실제 `.mts` 확장자가 필요합니다. TS 5.7 이후 `rewriteRelativeImportExtensions`에 의존하는 경우에도 별칭이나 동적으로 계산한 경로까지 자동으로 바뀐다고 가정하면 안 됩니다([TS 모듈 해석](https://www.typescriptlang.org/docs/handbook/modules/reference.html#file-extension-substitution)·[TS 5.7 릴리스 노트](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-7.html#path-rewriting-for-relative-paths)).

**다음 단계로 넘어갈 기준:** 타입 검사에서 실제로 막은 불일치, 계약 수정에 필요한 리뷰와 파일 수, JSDoc의 가독성, CI 추가 시간을 관찰합니다. 주석만으로 계약이 충분히 표현되고 CI 비용이 낮다면 1~2단계에서 멈춰도 됩니다. 새 파일 수나 타입 검사 적용률을 전환의 목표로 삼지 않습니다.

### 빌드 전환 시 확인할 실행·배포 계약

- **Gateway:** 빌드 스테이지에서만 개발 의존성과 컴파일러를 설치하고 운영 스테이지에는 실행할 JS, 필요한 자산과 메타데이터, 런타임 의존성만 둡니다. `dist` 도입 시 `import.meta.url`에 상대적인 [`public/`](../../gateway/src/server.mjs)과 [`release-id.txt`](../../gateway/index.mjs), `seed`·마이그레이션·스모크 진입점을 이미지에서 확인하고 로컬 설정 경로도 따로 검증합니다. 기존 [이미지 스모크](../../.github/workflows/ci.yml)의 인증 오류 검사를 유지하고 정적 자산과 프록시/SSE 경로까지 확인합니다.
- **CLI:** `gwctl` 명령, shebang, `package.json`의 `bin`과 직접 실행 안내를 맞춥니다. 신규 체크아웃과 지원 Node 버전에서 [로컬 링크](https://docs.npmjs.com/cli/v11/commands/npm-link/) 및 실행 파일을 검증합니다. 빌드 전용 의존성이 실행 경로에 들어가거나 사용자가 모르는 사전 빌드가 필요해지지 않도록 합니다.
- **Worker:** Docker의 `COPY *.mjs`가 새 결과물과 엔트리 위치를 가리키게 하고, 구·신 이미지가 기존 Table 행과 진행 중인 상태를 안전하게 읽는지 확인합니다. [운영 가이드](../../manual/gateway-worker-guide.md)에 따라 새 제출을 멈추고 대기·실행 작업과 잠금을 확인한 뒤 Job 이미지를 교체합니다. 이전 digest로 복원해도 이미 연결된 앱 주소는 되돌아가지 않습니다.
- **롤백:** 최초 타입 검사만 추가할 때는 실행 및 데이터 변경이 없으므로 해당 변경을 되돌리면 됩니다. 빌드 전환 시에는 HTTP/Queue/저장 형식을 별도 변경으로 분리합니다. Gateway 이미지 전환 실패 시 이전 리비전의 전체 트래픽 가중치를 복원하고, 메모리 세션 때문에 재로그인·재페어링이 필요한 점을 고려합니다([Gateway 업데이트 절차](../../manual/app-deployment-guide.md#6-게이트웨이-업데이트)). Worker Job과 CLI는 각각 되돌릴 수 있어야 합니다.

### Node에서 TypeScript를 직접 실행한다면

Type stripping은 Node 22.6.0에서 도입됐고, [22.18.0](https://nodejs.org/download/release/v22.18.0/docs/api/typescript.html)에서 기본 켜짐·경고 제거가 적용됐지만 당시 문서의 안정성은 1.1입니다. 24 계열은 24.3.0에서 경고가 제거되고 [24.12.0](https://nodejs.org/download/release/v24.12.0/docs/api/typescript.html)에서 안정 기능이 됐습니다. `node:24` 태그만 보고 특정 이미지가 그 패치 이상이라고 단정하지 않습니다.

직접 실행에서는 `tsconfig.json` 경로 별칭·다운레벨 변환이 적용되지 않습니다. 기본 모드는 enum·파라미터 프로퍼티처럼 JS 생성이 필요한 문법과 `.tsx`를 처리하지 않습니다. 타입 전용 import는 `import type`으로 분리하고, `erasableSyntaxOnly`와 `verbatimModuleSyntax`를 CI 검사에 적용합니다. 현재 최소 Node 버전, Docker 이미지, CLI 설치 형태를 검증하지 않는 한 이 방식을 패키지 기본값으로 삼지 않습니다.

## 4. 성능과 확인한 근거

**TypeScript 도입 자체를 성능 개선으로 보지 않습니다.** 타입이 삭제되고 같은 알고리즘·대상 런타임에서 같은 JS가 실행된다면 타입 표기가 요청 경로의 실행 비용을 바꾸지 않습니다. 사전 빌드는 CI·이미지 빌드 시간을 늘릴 수 있으나 컴파일러를 운영 이미지에 넣을 이유는 없습니다. 직접 실행은 런타임에 타입 구문을 지우므로 시작 비용을 별도로 확인합니다. 동작이 변하는 트랜스파일 설정이나 새로운 런타임 검증을 추가한다면 이 비용도 별도로 취급합니다.

실제 비교가 필요하면 동일한 Node 패치·이미지 리소스·워크로드에서 현재 `.mjs`와 후보를 나란히 측정합니다. Gateway는 프로세스 시작→준비 시간, 정상·동시 요청의 p50/p95와 처리량, SSE 첫 이벤트 시간과 RSS를 봅니다([스트림 프록시](../../gateway/src/proxy.mjs)·[SSE와 연결 처리 테스트](../../gateway/src/proxy.test.mjs)). CLI는 `--help`의 콜드 실행 시간, Worker는 프로세스 시작과 외부 API 대기 제외 처리 시간, CI는 타입 검사·이미지 빌드 시간과 산출물 크기를 분리합니다. Entra·Storage·Azure 호출 시간이나 ACA 이미지 pull을 컴파일러의 효과로 해석하지 않습니다. **이 검토에서는 이들 성능 지표를 실측하지 않았습니다.**

로컬에서 확인한 범위:

- TypeScript **5.6.2**로 `tsc --checkJs --noEmit --strict --module NodeNext --target es2023 --pretty false gateway/src/registry/validate.mjs`를 실행했습니다. import된 `app-icons.mjs`와 `members.mjs`를 포함해 **진단 36개**가 나왔습니다. `--checkJs` 대신 `--allowJs`만 실행하면 진단은 0개였지만 JS 검사를 통과했다는 뜻은 아닙니다. 36개는 암시적 `any` 등을 포함한 진단 수이며, 결함 수나 전체 전환 비용이 아닙니다.
- 동일 컴파일러의 메모리 내 최소 예제에서 `.mjs` 진입점이 `./boundary.mjs` 지정자로 `.mts` 소스를 해석했고, 지정자를 유지한 채 두 모듈을 `.mjs`로 출력했습니다. Gateway Docker 빌드를 전환해 검증한 것은 아닙니다.
- 로컬 Node **26.13.1**에서 `node --test gateway/src/registry/validate.test.mjs gateway/src/registry/members.test.mjs`의 16건이 통과했습니다. 현재 레지스트리 테스트의 기준점이며 Node 22/24, Azure 배포 또는 부하 검증 결과는 아닙니다.
