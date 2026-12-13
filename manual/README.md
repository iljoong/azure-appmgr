# ACA 앱 매니저 매뉴얼

ACA 앱 매니저는 로그인과 API 연결을 맡고, 각 클라이언트 앱은 별도로 개발·배포합니다. 이미 앱 매니저가 있다면 아래 순서로 진행하세요. 기본 스타터는 백엔드 API가 필요하지 않습니다.

| 순서 | 문서 | 먼저 알아야 할 내용 |
| --- | --- | --- |
| 0. 전체 구조 | [ACA 앱 매니저 아키텍처](architecture.md) | 앱 매니저와 클라이언트 앱의 역할, 로그인·API·페어링 흐름, Azure 배포 구성과 운영 절차를 다이어그램으로 살펴봅니다. |
| 1. 앱 준비 | [클라이언트 앱 개발 — 앱 계약](client-app-development-guide.md#앱-계약) | 스타터 설정, `/app/{app}/` 경로, 로그인과 상대 경로 API 호출 규칙을 확인합니다. |
| 2. 레지스트리 등록 | [레지스트리 API·앱 등록](registry-app-api-registration-guide.md#7-새-앱을-처음부터-추가하기) | `/gw/dev`에서 개발 앱을 만들거나 관리자에게 등록을 요청합니다. 백엔드를 연결할 때만 API 카탈로그와 Entra 위임 권한·동의를 준비합니다. |
| 3. 로컬 개발 | [클라이언트 앱 개발 — 스타터로 페어링하기](client-app-development-guide.md#스타터로-페어링하기) | Vite 개발 서버를 게이트웨이와 연결해 로그인과 앱 동작을 확인합니다. 포트, 개발 권한, 세션 오류도 이 문서에서 다룹니다. |
| 4. Azure 배포 | [Azure 배포 — 새 앱 배포](app-deployment-guide.md#7-새-앱-배포) | 내부 Container App으로 배포하고 `staticUpstream`을 갱신합니다. 개발 앱은 검토 후 [운영으로 승격](registry-app-api-registration-guide.md#14-개발-앱과-승격)합니다. |
| 5. 인증 진단·확장 | [게이트웨이 인증과 API 토큰](gateway-authentication-guide.md) | 로그인·세션·Bearer 토큰 흐름과 오류를 확인하고, 사용자 위임·OBO·app-only를 언제 구분해 쓰는지 알아봅니다. 이 단계는 필요할 때 참고하세요. |

**OpenAI(Responses API) 연결:** 스타터 앱에서 게이트웨이의 `openai` API를 openai SDK로 호출하려면 [스타터 앱에서 OpenAI API 사용하기](openai-api-client-guide.md)의 단계별 절차를 따르세요. AI 코딩 도구도 이 문서를 그대로 사용할 수 있습니다.

**로컬 CLI:** [gwctl로 개발 앱 조회·변경하기](gateway-management-cli.md)는 브라우저 로그인, 앱 설정 다운로드, 생성·부분 수정과 [선택적 클라우드 배포](gateway-management-cli.md#선택-기능-클라우드-배포)를 설명합니다.

**기존 멤버 이관:** [앱 멤버를 Entra Object ID에 연결하기](registry-member-migration.md)는 운영자용 앱별 매핑 검증, 미리 보기, ETag 조건부 적용과 롤백 절차를 설명합니다.

**운영자:** 앱 매니저 자체를 새로 설치한다면 [인프라 사전 확인](../infra/README.md#신규-앱-매니저-배포)과 [최초 플랫폼 구성](app-deployment-guide.md#4-최초-플랫폼-구성)부터 읽으세요. 커밋된 앱 소스의 업로드부터 연결까지 확인하려면 [Blob 소스 검증](app-deployment-guide.md#71-blob-소스-클라우드-배포-검증)을, 기존 배포에는 [정적 앱 업데이트·롤백](app-deployment-guide.md#5-정적-앱-업데이트)과 [앱 매니저 업데이트](app-deployment-guide.md#6-게이트웨이-업데이트)를 참고하세요.
