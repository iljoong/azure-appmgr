# 독립 앱 스타터와 AI 코딩 지침 구현 계획

> **보관용 · 핵심 범위 구현됨.** 별도 템플릿 프로젝트에서 작성했던 계획 중 이 저장소와 관련된 내용을 작업 기록과 현재 코드에서 재구성했다. 원본 작업 순서나 체크리스트를 재현한 문서가 아니다. 범위와 동작은 [설계 명세](../specs/2026-12-08-app-template-harness-design.md), 사용 절차는 [스타터 README](../../../apps/starter-template/README.md)를 참고한다.

목표는 개발자가 템플릿만 내려받아 앱 정보를 수정하고, 기존 ACA 앱 매니저에 연결해 로컬 개발·검증·배포까지 할 수 있게 하는 것이다.

| 단계 | 작업 | 구현 상태와 근거 |
| --- | --- | --- |
| 1. 독립 앱 구성 | React·TypeScript·Vite로 전환하고 앱 ID, API 목록, 게이트웨이 주소, 배포 대상을 `app.config.json`으로 관리한다. | 구현됨: [설정 검증 도구](../../../apps/starter-template/scripts/app-config.mjs), [Vite 설정](../../../apps/starter-template/vite.config.ts). |
| 2. 게이트웨이 연동 | 로그인 프로필과 계약에 맞는 API 클라이언트를 제공한다. Vite 개발 프록시는 기존 개발 페어링을 재사용한다. | 구현됨: [API 클라이언트](../../../apps/starter-template/src/gateway/client.ts), [Vite 플러그인](../../../apps/starter-template/packages/gateway-dev/README.md). |
| 3. 지침·검증 | 에이전트 지침, 계약 문서, 로컬 개발·배포 스킬과 검증 명령을 템플릿에 포함한다. | 구현됨: [스타터 지침](../../../apps/starter-template/AGENTS.md), [검증 스크립트](../../../apps/starter-template/package.json). |
| 4. 앱 등록 | 최초에는 등록·갱신 요청서를 생성해 관리자가 반영했다. | 대체됨: 요청 스크립트는 제거했으며 [gwctl](../../../manual/gateway-management-cli.md)의 승인된 `create/set` 또는 Web 화면을 사용한다. |
| 5. 독립 배포 | 템플릿 자체의 Dockerfile과 Bicep으로 기존 ACA 환경·ACR을 사용한다. 배포 후 FQDN을 설정에 기록하고 레지스트리 변경을 요청한다. | 구현됨: [배포 스크립트](../../../apps/starter-template/scripts/deploy.ps1), [앱 Bicep](../../../apps/starter-template/.github/skills/azure-deploy/assets/app.bicep). |
| 후속. 설정 내려받기 | 개발자 페이지에서 저장된 개발 앱의 설정을 내려받아 템플릿 시작 설정으로 사용한다. | 구현됨: [개발자 API](../../../gateway/src/developer.mjs), [다운로드 테스트](../../../gateway/src/developer.test.mjs). |

당시 계획의 `pgapi` 조회 예제와 생성된 API 타입은 이 저장소의 스타터에 포함되지 않는다. 현재 기본 화면은 로그인 프로필과 카운터만 제공한다. CLI/외부 Bearer 등록은 당시 계획에서 제외했지만 후속 [Gateway 사용자 위임 REST CLI](2026-12-11-gateway-delegated-rest-cli.md)에서 구현했다.

로컬 검증은 스타터에서 `npm run verify`를 사용한다. 실제 통합 검증에는 테스트 앱 레지스트리 등록, 로컬 페어링, ACA 배포, `staticUpstream` 반영과 게이트웨이 경유 접속 확인이 필요하다. 이 기록은 실제 Azure 환경에서의 검증 완료를 뜻하지 않는다.
