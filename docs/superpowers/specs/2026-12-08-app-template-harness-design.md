# 독립 앱 스타터와 AI 코딩 지침 설계

> **구현 기준 요약.** 별도 템플릿 프로젝트의 설계 결정을 작업 기록과 현재 코드에서 재구성했으며, 이후 추가된 설정 다운로드 계약을 포함한다. 작업 순서는 [구현 계획](../plans/2026-12-08-app-template-harness.md)을 참고한다.

## 목적과 범위

- `apps/starter-template/`만 복사해도 개발·빌드·배포할 수 있어야 한다. Vite 개발 플러그인, Dockerfile, nginx 설정, 앱 배포용 Bicep과 에이전트 지침은 템플릿에 포함한다.
- 기존 ACA 앱 매니저와 ACA 환경·ACR·이미지 풀 관리 ID를 사용한다. 스타터는 게이트웨이와 공유 인프라를 만들지 않는다.
- 기본 UI는 로그인 프로필과 카운터를 제공한다. `pgapi` 등 특정 백엔드의 코드·타입·카탈로그 항목을 기본 의존성으로 요구하지 않는다.

## 설정과 게이트웨이 계약

- `app.config.json`에 `app`, `displayName`, `description`, `port`, `apis`, `gatewayUrl`, `deploy`를 둔다. 앱 ID는 `/app/{app}/` 경로의 기준이며 로컬 개발에서만 `GATEWAY_URL`로 게이트웨이 주소를 덮어쓸 수 있다. 앱별 설정은 [스타터 README](../../../apps/starter-template/README.md)를 따른다.
- 앱의 API 호출은 `apiFetch('api/{api}/...')`로 위임한다. 앱은 액세스 토큰을 받거나 저장하지 않으며, 게이트웨이가 허용된 API를 확인하고 사용자 위임 토큰을 붙인다. 경로·로그인·오류 처리는 [클라이언트 계약](../../../apps/starter-template/.github/references/gateway-contract.md)을 따른다.
- 최초 페어링 전에는 레지스트리에 앱이 있어야 하고 호출자에게 페어링 권한이 있어야 한다. 개발자는 `/gw/dev` 또는 별도 설치한 [gwctl](../../../manual/gateway-management-cli.md)로 개발 앱을 등록한다. `gwctl`은 사용자 위임 Bearer 인증으로 미리 보기·승인 후 생성·부분 수정하며, 최초 등록 요청서 생성 스크립트를 대체한다. CLI는 독립 스타터나 앱 이미지에 포함하지 않는다. 권한이 없거나 운영 앱이면 관리자에게 변경을 요청한다.
- 배포는 앱을 내부 ingress로 만들고 `deploy.fqdn`을 기록한다. 레지스트리의 `staticUpstream` 반영 및 필요 시 운영 승격은 별도 단계다. [배포 가이드](../../../manual/app-deployment-guide.md)를 참고한다.

## 후속 계약: `app.config.json` 내려받기

- `GET /gw/api/dev/apps/{app}/app.config.json`은 쿠키로 로그인한 관리자 또는 해당 개발 앱을 관리할 권한이 있는 개발자에게 JSON 첨부 파일을 반환한다. 위임 관리 API가 활성화되면 같은 경로를 `gwctl apps config <앱 ID>`로 호출할 수 있으며, 관리자는 모든 개발 앱, 개발자는 OID 멤버인 개발 앱만 내려받는다. 권한 범위 밖의 앱이나 운영 앱은 내려받을 수 없다. 다운로드는 레코드를 변경하지 않는다.
- 앱 ID·표시명·설명·API 목록은 저장된 레지스트리 레코드, `gatewayUrl`은 게이트웨이 공개 주소에서 가져온다. 생성된 개발 포트는 `5175`이며, `deploy.fqdn`은 HTTPS `staticUpstream`의 호스트가 있을 때만 채운다.
- 배포 대상은 게이트웨이 배포 설정에서 가져온다. 로컬 `--dev`에서는 루트 `.env`가 배포 값의 보조 출처이며 Azure에 조회하지 않는다. 알 수 없는 값은 빈 문자열일 수 있으므로 사용자가 배포 전에 확인한다. [설정 코드](../../../gateway/src/config.mjs)와 [다운로드 처리](../../../gateway/src/developer.mjs)를 참고한다.
