# azure-pgapi

Azure Container Apps에서 하나의 BFF 게이트웨이 뒤에 여러 클라이언트 앱을 두고, 게이트웨이가 주입한 사용자 토큰으로 백엔드 API(pgapi, Todo API)를 호출하는 구성입니다.

- 앱과 API는 게이트웨이 재배포 없이 **레지스트리**(Azure Table Storage)에 등록하고, 관리 화면 `/gw/admin`에서 추가·수정·비활성화·삭제합니다. 변경은 최대 30초 안에 반영됩니다.
- 정적 앱은 internal ingress의 nginx 컨테이너이고, 브라우저는 게이트웨이 주소(`/app/{app}/`)로만 접근합니다. 토큰은 브라우저에 전달되지 않습니다.
- 로컬 Vite 개발 서버는 배포된 게이트웨이와 **개발 페어링**해 실제 로그인과 API를 씁니다.

## 저장소 구조

| 경로 | 내용 |
|---|---|
| `apps/` | 클라이언트 앱. 앱마다 독립된 `package.json`, `Dockerfile`, `.env`를 가집니다. |
| `apps/dashboard/` | 대시보드 정적 앱(`/app/dashboard/`). [README](apps/dashboard/README.md) |
| `apps/todos/` | Todos 정적 앱(`/app/todos/`). [README](apps/todos/README.md) |
| `packages/gateway-dev/` | 로컬 개발 서버를 게이트웨이와 페어링하는 Vite plugin. [README](packages/gateway-dev/README.md) |
| `gateway/` | Entra 로그인·세션·토큰 주입과 앱 레지스트리를 담당하는 BFF 게이트웨이. [README](gateway/README.md) |
| `infra/` | Bicep(게이트웨이, 레지스트리 Storage, 정적 앱), 릴리스 스크립트. [Azure 배포 가이드](infra/README.md) |
| `manual/` | 운영·개발 매뉴얼 |
| `docs/` | 설계 검토 문서, 설계 명세·구현 계획(`docs/superpowers/`) |

## 매뉴얼

| 문서 | 내용 |
|---|---|
| [게이트웨이와 앱 Azure 배포 가이드](manual/app-deployment-guide.md) | Entra 앱 등록부터 게이트웨이·정적 앱 배포, 업데이트·롤백, GitHub Actions |
| [레지스트리 API·앱 등록 가이드](manual/registry-app-api-registration-guide.md) | `/gw/admin`으로 API·앱 등록, 필드 참조, 새 앱 추가, 개발 세션 관리 |
| [로컬 개발과 개발 페어링 가이드](manual/local-dev-pairing-guide.md) | 로컬 Vite 개발 서버를 게이트웨이와 페어링, 새 앱 페어링 설정, 게이트웨이 로컬 실행 |
| [게이트웨이 토큰 주입 방식 클라이언트 앱 개발 가이드](manual/client-app-gateway-token-guide.md) | 새 클라이언트 앱의 계약(경로, 로그인, API 호출) |
| [대시보드-Gateway 인증 및 Access Token 흐름](manual/dashboard-gateway-auth-flow.md) | 로그인·세션·토큰 획득 흐름 상세 |
| [Dashboard API 호출과 Authorization 헤더 흐름](manual/dashboard-api-authorization-header-flow.md) | API 요청에 토큰이 주입되는 과정 |
| [BFF 확장 구조를 위한 인증 방식 전략](manual/bff-authentication-strategy.md) | 인증 방식 선택 배경 |
| [Azure Container Apps 배포](infra/README.md) | Bicep 매개변수와 대안 경로 참조 |

설계 배경과 구현 현황은 [단일 Gateway BFF 설계](docs/research/single-gateway-bff-local-dev-design.md#구현-현황)를 참고하세요.

## 검증

```powershell
npm ci --prefix apps/dashboard; npm ci --prefix apps/todos; npm ci --prefix gateway
Push-Location apps/dashboard; npm test; npm run lint; npm run build; Pop-Location
npm test --prefix apps/todos; npm test --prefix packages/gateway-dev
node --test infra/release.test.mjs
npm test --prefix gateway; npm run lint --prefix gateway
```
