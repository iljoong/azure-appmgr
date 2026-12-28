# azure-appmgr

**ACA 앱 매니저**는 Azure Container Apps(ACA)에 호스팅하는 여러 정적 웹 앱을 한 곳에서 등록하고 운영할 수 있게 해줍니다. BFF(Backend for Frontend)/Gateway 패턴을 적용해 앱마다 로그인과 토큰 처리를 구현할 필요 없이, 공통 게이트웨이가 Microsoft Entra ID 인증, 앱 접근 제어, 백엔드 API 연결을 맡습니다.

- **앱 등록과 운영:** 개발자는 `/gw/dev`에서 개발 앱을 관리하고, 관리자는 `/gw/admin`에서 앱과 API를 등록하거나 개발 앱을 운영으로 승격합니다. **레지스트리**(운영 Azure Table Storage, 로컬 파일) 변경에는 게이트웨이 재배포가 필요 없으며, 관리 화면에서 저장한 변경은 같은 인스턴스에 즉시 반영됩니다.
- **공통 접속과 인증:** 사용자는 홈에서 권한이 있는 운영 앱을 열고, 브라우저는 공통 주소(`/app/{app}/`)로만 내부 nginx 앱에 접근합니다. 게이트웨이는 등록된 API로 요청을 전달할 때 사용자 위임 토큰(또는 카탈로그에서 `managed-identity`로 지정한 API는 게이트웨이 관리 ID 토큰)을 붙이며, 토큰은 브라우저에 전달하지 않습니다.
- **앱 개발:** React + Vite 스타터로 시작하고, 로컬 Vite 개발 서버를 게이트웨이와 **개발 페어링**해 실제 로그인과 앱에 등록된 API를 사용할 수 있습니다. 스타터는 기본적으로 백엔드 API를 호출하지 않습니다.

- **관리 앱 배포:** `gwctl apps deploy`는 웹 설정을 `app.config.json`에 반영하고 STAGE(`/app/{app}-stage/`)에 배포합니다. 자동 준비를 켠 환경에서는 Worker가 최초 배포 시 고정 ACA를 준비합니다. PROD 전환은 관리자 승인 후에만 이뤄집니다. [용어집](GLOSSARY.md) · [배포 절차](manual/gateway-management-cli.md#선택-기능-클라우드-배포)

## 저장소 구조

| 경로 | 내용 |
|---|---|
| `apps/starter-template/` | 로그인 프로필과 카운터를 제공하는 React + TypeScript + Vite 앱 스타터. 앱 설정·배포 스크립트와 [개발 플러그인](apps/starter-template/packages/gateway-dev/README.md)을 포함합니다. [README](apps/starter-template/README.md) |
| `apps/starter-openai/` | 스타터 기반 샘플. `openai` SDK로 게이트웨이 경유 Azure OpenAI Responses API를 스트리밍 호출하는 챗봇입니다. [README](apps/starter-openai/README.md) |
| `gateway/` | ACA 앱 매니저의 BFF/Gateway 서버. 앱 레지스트리와 관리 화면, Entra 로그인·세션, 앱 및 API 프록시를 담당합니다. [README](gateway/README.md) |
| `gateway-cli/` | 개발 앱 조회·생성·부분 수정, 설정 동기화와 배포를 위한 로컬 [gwctl 사용법](manual/gateway-management-cli.md) |
| `gateway-worker/` | 관리 앱의 ACA 준비·리비전 배포·승인·롤백을 실행하는 [Worker](manual/gateway-worker-guide.md) |
| [`infra/`](infra/README.md) | 앱 매니저·레지스트리·정적 앱의 Bicep와 배포 참고 사항. 배포 현황은 로컬 [프로필별 `deployments.md`](infra/environments/README.md)에서만 관리합니다. |
| [`manual/`](manual/README.md) | 앱 준비부터 등록·로컬 개발·배포까지 읽는 순서와 문서별 요약 |
| [`docs/`](docs/README.md) | 구현 계획·설계 명세·리서치 목록과 구현 상태 |

## 매뉴얼

[매뉴얼 목차](manual/README.md)에서 앱 계약, 레지스트리 등록, 로컬 페어링, Azure 배포 순서로 시작하세요.

설계 배경과 구현 현황은 [단일 Gateway BFF 설계](docs/research/single-gateway-bff-local-dev-design.md#구현-현황)를 참고하세요. 기존 Dashboard/Todos는 현재 저장소에 포함되지 않습니다.

커밋된 스타터 파일만 별도로 내보내려면 저장소 루트에서 `git archive --format=zip --output=starter-template.zip HEAD:apps/starter-template`을 실행합니다.

## 검증

```powershell
npm ci --prefix .\apps\starter-template
npm run verify --prefix .\apps\starter-template
npm test --prefix .\apps\starter-template\packages\gateway-dev
npm ci --prefix .\gateway
npm test --prefix .\gateway
npm run lint --prefix .\gateway
node --test .\infra\tests\release.test.mjs
```

GitHub Actions는 앱 매니저와 스타터를 검사합니다. 기존 앱 매니저는 [GitHub Actions와 Azure OIDC](manual/app-deployment-guide.md#8-github-actions로-릴리스)로 업데이트할 수 있고, 최초 설치와 클라이언트 앱 배포는 수동 절차를 따릅니다.
