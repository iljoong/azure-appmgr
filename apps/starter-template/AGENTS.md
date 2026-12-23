# 에이전트 지침

게이트웨이(BFF) 뒤에서 동작하는 React + TypeScript + Vite 정적 SPA입니다. 스타터는 API 호출 없이 기본 화면과 카운터만 표시하며, 게이트웨이 연결·배포 기반은 유지합니다.

## 필수 규칙

- 백엔드 연동은 [add-backend-api](.github/skills/add-backend-api/SKILL.md)를 따릅니다. JSON은 `src\api\<api>.ts`에서 `apiFetch('api/<api>/...')`, SDK·스트림·파일은 `src\gateway\<api>.ts`에서 `createGatewayTransport`를 사용합니다. 선행 `/`, 앱 base 하드코딩, 업스트림 직접 호출과 `src\gateway` 밖의 직접 `fetch`는 금지합니다.
- STAGE와 PROD는 같은 빌드를 사용합니다. API 경로는 `appBase(location.pathname)`으로 결정하고 STAGE에서 `/app/<app>-stage/` 접두사를 유지합니다.
- 절대 요청 경로는 `GET /auth/me`, `POST /auth/logout`(form), 로그인 이동 `/auth/login`만 허용합니다.
- 401 `AUTH_REQUIRED`는 `safeLoginUrl`로 검증한 `loginUrl`로 최상위 창을 이동합니다. 나머지 오류는 `describeError`로 표시합니다.
- token·secret·MSAL·Azure SDK 인증·`Authorization`·`Bearer`·쿠키 조작·브라우저 저장소의 토큰 저장 코드를 추가하지 않습니다. `.env`에는 `GATEWAY_URL`만 두고 `.env`와 `registration`은 커밋하지 않습니다.
- 앱 정보·포트·API 목록·배포 값은 `app.config.json`에서만 변경합니다. 표시명 변경 시 HTML `<title>`도 맞춥니다. 앱 ID는 `^[a-z0-9][a-z0-9-]{1,30}$`, 예약어 `auth`, `dev`, `gw`, `api`, `app`, `healthz` 금지, 포트는 5173~5179입니다.
- 커밋할 `gatewayUrl`과 `deploy.*`는 빈 문자열로 둡니다. 자격증명·쿠키·콜백 URL·HAR 원본·`.env` 내용을 출력하거나 공유하지 않습니다.
- `packages\gateway-dev`는 수정하지 않습니다. `src\gateway`에는 필요한 어댑터만 추가하고 공통 인증·경로 처리를 복제하지 않습니다.
- 새 API는 [README의 백엔드 API 추가 절차](README.md#백엔드-api-추가)를 따릅니다. 명세가 없으면 추측하지 말고 요청합니다. 기존 웹 `apis`를 보존하고 등록 변경·배포 전 승인을 받습니다. 사용자에게 보이는 문구는 한국어로 씁니다.

## 검증

완료 전에 `npm run verify`가 통과해야 합니다(typecheck + lint + 계약 검사 + test + build).

## 필요한 자료만 읽기

- API·인증·게이트웨이 연동을 바꿀 때: [게이트웨이 계약](.github/references/gateway-contract.md).
- 개발·로그인·배포 오류를 다룰 때: [문제 해결](.github/references/troubleshooting.md). 오류 코드는 이 문서에서 관리합니다.
- 설치·명령·작업 흐름: [README](README.md), 작업별 절차: `.github\skills\<name>\SKILL.md`.
- 화면은 `src\App.tsx`·`src\styles.css`, 공통 도구는 `scripts`, 배포 스크립트는 `.github\skills\azure-deploy\scripts\deploy.ps1`, 배포 Bicep은 `.github\skills\azure-deploy\assets\app.bicep`에 있습니다.
