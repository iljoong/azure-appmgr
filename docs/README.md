# ACA 앱 매니저 문서 인덱스

구현 계획, 설계 명세, 리서치와 각 문서의 구현 상태를 정리합니다. 상태는 이 저장소의 코드·설정 기준이며 실제 Azure 배포 여부를 뜻하지 않습니다. 현행 동작과 절차는 [게이트웨이 README](../gateway/README.md), [스타터 README](../apps/starter-template/README.md), [운영·개발 매뉴얼](../manual/README.md)을 참고하세요.

- **구현됨**: 표에 적힌 핵심 범위가 현재 코드에 있습니다. 역사 문서의 세부 절차는 다를 수 있습니다.
- **부분 구현**: 연구나 설계의 일부만 현재 코드에 있습니다.
- **대체됨**: 당시 계획·설계이며 후속 구현으로 대체되었습니다. 과거 체크리스트는 현재 작업 목록이 아닙니다.
- **미구현**: 현재 저장소에 해당 기능이 없습니다. **미채택**은 다른 방식을 선택한 연구안을 뜻합니다.

## 운영 결정

- [2026-12-20 · 관리 ACA 단일 작성자](adr/0001-managed-aca-single-writer.md) — 시험 운영 종료 검토에서 Worker 단독 변경 규칙 유지. 직접 쓰기 재발 시 재검토한다. 자동 감시는 미구현이다. [활성화·재검토와 긴급 인계](../manual/gateway-worker-guide.md#단일-작성자-운영-규칙)

## 구현 계획

| 문서 | 상태 | 현재 범위 |
| --- | --- | --- |
| [2026-12-28 · Gateway FIC 전환](superpowers/plans/2026-12-28-gateway-fic.md) | 구현됨 | 1~4단계 구현. [Azure 전환·복귀 검증과 정리](../manual/app-deployment-guide.md#fic-전환과-복귀)는 환경별 별도 승인 대기 |
| [2026-12-21 · gwctl 자동 준비와 웹 우선 동기화](superpowers/plans/2026-12-21-gwctl-auto-prepare-sync.md) | 관리자 삭제·수동 비활성화 운영 적용 · Web 관리자 및 일부 Azure 인수 대기 | CLI sync·배포 파일 동기화, Worker 최초 생성·복구, [관리자 삭제](../manual/gateway-worker-guide.md#관리-앱-삭제와-복구), [전체 관리 앱 수동 비활성화](../manual/gateway-worker-guide.md#온라인-리비전-비활성화) |
| [2026-12-19 · gwctl 고정 ACA와 STAGE/PROD 교환](superpowers/plans/2026-12-19-gwctl-aca-revisions.md) | 운영 개별·일괄·Bootstrap 자동 비활성화 확인 · 기존 역할 할당 재사용 what-if 확인 · 리뷰 후속 6건 로컬 완료, Azure 반영 대기 | [온라인 비활성화](../manual/gateway-worker-guide.md#온라인-리비전-비활성화), 운영자 이관·정리, 전환 이력 복구, 재활성화와 요청 배출. |
| [2026-12-18 · 신규 테넌트 인프라 구축](superpowers/plans/2026-12-18-new-tenant-infra.md) | Registry 기본·[최초 설치 검증](../infra/scripts/initialize-managed-deployment.ps1) 구현 · Azure 인수 대기 | [사전 결정표 및 직접 배포](../infra/SETUP-GUIDE.md), [기본 개발 앱 배포 모듈](../infra/deployment.bicep), [프로필 등록과 이력](../infra/environments/README.md), [공통 변경 목록](../infra/CHANGELOG.md). 배포 권한과 그룹은 [현행 Worker 운영 절차](../manual/gateway-worker-guide.md)를 따릅니다. |
| [2026-12-13 · gwctl Gateway 업로드 중계](superpowers/plans/2026-12-13-gwctl-gateway-upload.md) | 구현됨 | 개발 앱 소스를 인증된 Gateway를 통해 업로드할 수 있습니다. |
| [2026-12-13 · gwctl 개발 앱 클라우드 배포](superpowers/plans/2026-12-13-gwctl-cloud-app-deployment.md) | 대체됨 | 후보 ACA 생성과 두 배포 모드는 폐기됐습니다. 신규 작업은 고정 ACA 계획을 따릅니다. |
| [2026-12-13 · 멤버 디렉터리와 앱 멤버 UX](superpowers/plans/2026-12-13-member-directory.md) | 구현됨 | 관리자 디렉터리 탭·영속 저장, 선택적 Graph UPN 조회와 앱 멤버 + 선택·× 삭제 UX. 코드·DOM 검증 완료, Azure 배포와 Graph 역할 부여는 별도입니다. |
| [2026-12-04 · Azure Container Apps 배포](superpowers/plans/2026-12-04-azure-container-apps-deployment.md) | 대체됨 | 단독 Dashboard Node 서버 배포 계획. 현행은 게이트웨이와 독립 정적 앱을 배포합니다. |
| [2026-12-04 · BFF 게이트웨이](superpowers/plans/2026-12-04-bff-gateway.md) | 대체됨 | BFF는 유지되지만 정적 라우트 설정, Dashboard 중계, 초기 로컬 실행 방식은 레지스트리·페어링으로 대체되었습니다. |
| [2026-12-07 · 앱 레지스트리·개발 페어링](superpowers/plans/2026-12-07-gateway-app-registry.md) | 구현됨 | 앱·API 카탈로그, 관리 화면, Vite 개발 페어링. 홈 카드의 [아이콘 설정](../manual/registry-app-api-registration-guide.md#62-앱-레코드)은 후속 구현입니다. 당시 Dashboard/Todos 앱은 현재 저장소에 없습니다. |
| [2026-12-08 · 개발자 페이지·개발 앱 등록](superpowers/plans/2026-12-08-gateway-developer-apps.md) | 구현됨 | 개발 앱 관리와 `dev` → `live` 승격, ETag 동시성 제어. 외부 Bearer 등록은 계획 범위에서 제외되었습니다. |
| [2026-12-08 · 독립 앱 스타터와 AI 코딩 지침](superpowers/plans/2026-12-08-app-template-harness.md) | 구현됨 | React/TypeScript 스타터, 계약 검사, 페어링·배포 도구. 등록 요청 스크립트는 후속 `gwctl apps add/set`(스타터 생성까지는 `apps create`)으로 대체했습니다. 당시 `pgapi` 예제는 현행 스타터에 포함되지 않습니다. |
| [2026-12-10 · Azure OpenAI `openai` API와 `starter-openai` 챗봇](superpowers/plans/2026-12-10-starter-openai.md) | 구현됨 | Gateway 관리 ID 인증 모드·허용 작업 목록, OpenAI SDK 기반 Responses 스트리밍 챗봇 샘플(`apps/starter-openai`). 독립 스타터는 [백엔드 API 연동 스킬](../apps/starter-template/.github/skills/add-backend-api/SKILL.md)과 공통 클라이언트를 제공하며 SDK는 선택 설치합니다. |
| [2026-12-11 · Gateway 사용자 위임 REST CLI](superpowers/plans/2026-12-11-gateway-delegated-rest-cli.md) | 구현됨 | [gwctl](../manual/gateway-management-cli.md)로 개발 앱 조회·설정 다운로드·승인 후 생성/부분 수정(`--no-confirm`으로 확인 생략 가능). 기존 스타터 요청서와 `diff/apply`는 `apps add/set` 및 `--dry-run`으로 대체했습니다. |
| [2026-12-12 · 스타터 ZIP 릴리즈 배포와 `gwctl apps create`](superpowers/plans/2026-12-12-starter-template-release-distribution.md) | 구현됨 | 태그 릴리즈의 공개 스타터 ZIP 발행 워크플로, 개발자 페이지 링크, 다운로드·등록·설정 반영을 한 번에 하는 `gwctl apps create`. 2026-12-12 `v0.1.0`을 게시하고 링크가 포함된 Gateway를 배포해 다운로드 링크와 `apps create`를 운영 환경에서 확인했습니다([절차](../infra/README.md#github-release)). |

## 설계 명세

| 문서 | 상태 | 현재 범위 |
| --- | --- | --- |
| [2026-12-28 · Gateway FIC 인증 설계](superpowers/specs/2026-12-28-gateway-fic-design.md) | 구현됨 | 세션별 MSAL 유지, UAMI assertion과 로컬 secret 분리, 기존 리비전 롤백 조건 |
| [2026-12-24 · 관리 앱 무중단 전환과 원복](superpowers/specs/2026-12-24-reversible-revision-routing-design.md) | 신규 앱 최초 배포·재배포·승인·롤백 확인, Azure 분 단위 지표 대조. 연속 표본·원복 인수 대기 | Registry 정책 이관, [전환 측정·배포 경보](../manual/gateway-worker-guide.md#운영-상태-확인과-복구), [전용 Job 없는 복구](../manual/gateway-recovery-guide.md) |
| [2026-12-23 · 관리 앱 Git 리비전과 이미지 태그](superpowers/specs/2026-12-23-git-revision-design.md) | 운영 적용 · 실제 앱 재배포 인수 대기 | `git-<SHA 7자리>-<Run ID>`, 기존 요청 복구와 digest 고정 |
| [2026-12-23 · 관리자 앱 목록 통합](superpowers/specs/2026-12-23-admin-apps-design.md) | v0.2.1 및 후속 UI 변경 운영 반영 · Web 인수 대기 | 통합 목록·검색·필터, 웹 앱 추가는 개발자 화면에서만 제공, 배포 방식과 작업 아이콘 통일. 관리자 개발 세션 UI 제외 |
| [2026-12-21 · gwctl 자동 준비와 웹 우선 동기화](superpowers/specs/2026-12-21-gwctl-auto-prepare-sync-design.md) | 관리자 삭제·수동 비활성화 운영 적용 · Web 관리자 및 일부 Azure 인수 대기 | 웹 우선 설정·버전 충돌 차단, 전용 그룹의 자동 준비·관리자 삭제, 검증된 자동 준비 환경의 수동 리비전 비활성화(기본 켜짐) |
| [2026-12-19 · gwctl 고정 ACA와 STAGE/PROD 교환](superpowers/specs/2026-12-19-gwctl-aca-revisions-design.md) | 전용 그룹 수동 정책 적용 · Web 관리자 인수 대기 | Table 잠금과 ACA 세대·변경 태그, `/app/{app}-stage/` 미리보기, 관리자 승인·롤백, 개발 앱 유지, 변경 우선 처리와 비동기 삭제 확인. |
| [2026-12-13 · gwctl 개발 앱 클라우드 배포 명세](superpowers/specs/2026-12-13-gwctl-cloud-app-deployment-design.md) | 대체됨 | 업로드 계약은 유지하며 배포 권한과 전환은 고정 ACA 명세로 대체했습니다. |
| [2026-12-13 · 멤버 디렉터리와 앱 멤버 UX](superpowers/specs/2026-12-13-member-directory-design.md) | 구현됨 | 파일/Table 영속 디렉터리·ETag·관리자 API·Graph 조회 신뢰 경계와 기존 멤버 보존 규칙. |
| [2026-12-04 · BFF 게이트웨이 설계](superpowers/specs/2026-12-04-bff-gateway-design.md) | 대체됨 | 중앙 로그인과 토큰 처리는 유지합니다. 앱·API 프록시와 로컬 개발은 후속 설계를 따릅니다. |
| [2026-12-07 · 앱 레지스트리·로컬 개발 페어링 설계](superpowers/specs/2026-12-07-gateway-app-registry-design.md) | 구현됨 | 파일·Azure Table Storage 레지스트리, 정적 앱·API 라우팅 분리, 로컬 페어링. |
| [2026-12-08 · 개발자 페이지·개발 앱 등록 설계](superpowers/specs/2026-12-08-gateway-developer-apps-design.md) | 구현됨 | `dev`/`live`, 역할·멤버 권한, ETag, 관리자 승격. 이후 개발 세션 관리와 설정 다운로드가 추가되었습니다. |
| [2026-12-08 · 독립 앱 스타터 설계](superpowers/specs/2026-12-08-app-template-harness-design.md) | 구현됨 | 독립 실행·배포, 앱 설정과 게이트웨이 계약, Web·`gwctl` 등록과 `app.config.json` 다운로드의 현행 계약. |
| [2026-12-10 · Azure OpenAI `openai` API와 `starter-openai` 설계](superpowers/specs/2026-12-10-starter-openai-design.md) | 구현됨 | API `auth: managed-identity`·`operations` 허용 목록, OpenAI SDK Responses 스트리밍 챗봇 샘플. 후속 기능: [관리자가 허용한 API는 개발자가 직접 연결](../manual/registry-app-api-registration-guide.md#81-관리-id-인증-api). |
| [2026-12-11 · Gateway 사용자 위임 REST CLI 설계](superpowers/specs/2026-12-11-gateway-delegated-rest-cli-design.md) | 구현됨 | `/gw/api/dev/*` 공유, OID 기반 멤버십, 공통 `PATCH`와 CLI 승인·충돌 처리. 별도 API 등록과 읽기·쓰기 scope는 [기존 Web 역할과 단일 `Gateway.Management.ReadWrite`](../manual/gateway-management-cli.md#운영자-web과-cli의-관리-권한-공유하기)로 대체했습니다. [기존 멤버 이관 절차](../manual/registry-member-migration.md) |
| [2026-12-12 · 스타터 ZIP 릴리즈 배포와 `gwctl apps create` 설계](superpowers/specs/2026-12-12-starter-template-release-distribution-design.md) | 구현됨 | `v0.1.0` 게시·Gateway 배포 완료. 공개 GitHub Release asset·단일 stable `vX.Y.Z` 흐름, 검증 누락 시 게시 차단, 인증 없는 downloader·안전한 ZIP 추출, 이미 있는 앱·폴더 중단과 등록 후 실패 안내. |

## 리서치

| 문서 | 상태 | 현재 범위 |
| --- | --- | --- |
| [ACA 이름 고정과 리비전 자동 배포](research/aca-fixed-app-name-revision-rollout.md) | 부분 구현 · 선행 검증 대기 | 동시 쓰기 보호 검증 조건을 참고합니다. 실제 활성화 전 환경별 검증이 필요합니다. |
| [Gateway·gwctl·Worker의 TypeScript 도입 검토](research/typescript-adoption-analysis.md) | 미구현 | 스타터는 이미 TypeScript를 사용합니다. Gateway·gwctl·Worker는 `.mjs`를 유지하면서 핵심 계약부터 정적 타입 검사를 추가하고, 효과를 확인한 뒤 부분 전환을 검토하는 방안입니다. |
| [공통 셸과 로컬 클라이언트 연동](research/gateway-common-shell-local-client.md) | 미채택 | iframe·`postMessage` 브리지와 HTML 셸 주입 대신 개발 페어링·Vite 프록시를 선택했습니다. |
| [단일 Gateway BFF와 독립 앱 개발·배포](research/single-gateway-bff-local-dev-design.md) | 부분 구현 | 독립 앱 호스팅·페어링·개발 앱 관리는 구현되었습니다. 네 단계 수명주기, 별도 승인 워크플로, Redis 세션은 미구현입니다. |
| [Azure OpenAI Responses API·SDK·SSE 호환성](research/azure-openai-responses-api-catalog-analysis.md) | 구현됨 | 관리 ID 인증 카탈로그 항목(`auth`·`operations`)과 SDK 샘플(`apps/starter-openai`)을 ACA에 배포하고 Azure 환경에서 Responses API·SDK·SSE 호환성 검증을 완료했습니다. |
| [Gateway 로그인: client secret을 관리 ID 페더레이션으로 대체](research/gateway-managed-identity-federation.md) | 구현됨 | [후속 설계](superpowers/specs/2026-12-28-gateway-fic-design.md)에 따라 `fic` 기본값과 명시적 `secret` 호환 지원. 실환경 인수는 별도입니다. |
| [로컬 AI 코딩 도구의 Gateway 관리 API·MCP 인증](research/gateway-management-automation-mcp.md) | 부분 구현 | 1단계 로컬 CLI와 Entra 사용자 위임 인증을 구현했습니다. 최초 제안의 별도 관리 API·분리 scope·요청서는 후속 설계로 대체했습니다. stdio·원격 MCP는 제공하지 않습니다. |
| [gwctl 로그인과 토큰 캐시](research/gwctl-token-cache.md) | 구현됨 | [단일 설정 파일의 프로필 전환과 인증 상태](../manual/gateway-management-cli.md#프로필-전환과-인증-상태), `auth login/logout/status`, OS 사용자별 보호된 캐시. 조회·변경 모두 단일 `Gateway.Management.ReadWrite` scope를 사용합니다. |
| [스타터 ZIP 릴리즈 배포와 `gwctl apps create`](research/starter-template-release-distribution.md) | 구현됨 | GitHub Release의 공통 스타터 ZIP, 개발자 페이지 다운로드 링크, 템플릿 다운로드·앱 등록·설정 반영을 한 번에 하는 `apps create`(이미 있는 앱은 중단)의 코드 리뷰·공식 자료 리서치입니다. 공개 배포·단일 stable 릴리즈로 [설계](superpowers/specs/2026-12-12-starter-template-release-distribution-design.md)를 확정해 구현했고 `v0.1.0`을 게시했습니다. |
| [gwctl 기반 클라우드 앱 빌드·배포](research/gwctl-cloud-app-deployment.md) | 부분 구현 | 2026-12-13 macOS/Bash 운영자 절차로 업로드부터 브라우저 접근까지 확인했습니다. [PowerShell 운영자 절차](../manual/app-deployment-guide.md#71-blob-소스-클라우드-배포-검증)와 후속 제품 구현의 상태는 위 명세·계획을 따릅니다. |

**배포 자동화:** [CI](../.github/workflows/ci.yml)는 앱 매니저와 스타터를 검사하고, [배포 워크플로](../.github/workflows/deploy.yml)는 Azure OIDC로 기존 앱 매니저를 업데이트합니다. 최초 설치와 개별 클라이언트 앱 배포는 [배포 가이드](../manual/app-deployment-guide.md)를 따릅니다.
