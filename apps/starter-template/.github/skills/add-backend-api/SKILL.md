---
name: add-backend-api
description: 게이트웨이 뒤의 스타터 앱에 백엔드 API를 추가·변경하거나 여러 API를 연계할 때 사용합니다. REST CRUD, 앱 apis 연결, OpenAI Responses 스트리밍, SDK 어댑터, AI 도구 호출을 요청받으면 이 절차를 따르세요.
---

# 백엔드 API 연결

1. [앱 규칙](../../../AGENTS.md)과 [연동 절차](../../references/backend-api-guide.md)를 읽습니다. 앱 ID, 대상 프로필, 기존 웹 연결, 카탈로그 이름과 허용 작업을 대조합니다. 사용자에게는 필요한 명세나 누락된 값만 요청합니다. URL·모델명·요청 스키마를 추측하지 않습니다.
2. 기존 연결을 유지한 변경안을 먼저 보여 줍니다. 승인 전에는 조회와 `--dry-run`만 실행합니다. 카탈로그 등록이나 권한 부여가 필요하면 관리자에게 요청할 내용을 구분합니다.
3. 필요한 문서만 선택합니다.
   - [REST](../../references/rest-api-guide.md): JSON, 페이지네이션, ETag, 204.
   - [SDK 및 스트리밍](../../references/openai-api-guide.md): OpenAI 등 동일 출처 어댑터. 파일은 연동 절차의 원본 응답 규칙을 사용합니다.
   - [도구 호출](../../references/tool-calling-guide.md): 모델이 다른 API를 호출할 때 추가 적용합니다.
4. API별 모듈과 테스트를 먼저 추가하고 화면에는 로딩·빈 결과·취소·한국어 오류를 연결합니다. 기본 템플릿 전체를 샘플로 교체하거나 사용하지 않는 SDK를 설치하지 않습니다.
5. `npm run verify`를 실행합니다. 로컬은 [local-dev](../local-dev/SKILL.md)로 확인하고, STAGE·PROD 경로는 테스트로 검증합니다. 실제 쓰기·비용 발생 호출·배포는 별도 승인을 받습니다.
6. 변경 파일, 연결 전후 API 이름, 검증 결과와 미확인 환경을 보고합니다. 로그에 인증 정보나 실제 사용자 데이터를 포함하지 않습니다.
