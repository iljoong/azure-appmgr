# ACA 앱 매니저 에이전트 지침

- 작업 전 [문서 인덱스](docs/README.md)에서 관련 구현 계획·설계 명세·리서치의 상태를 확인합니다. 보관용 문서의 체크리스트를 현재 작업 목록으로 사용하지 않습니다.
- 현재 동작은 코드와 [게이트웨이 README](gateway/README.md)를, 개발·운영 절차는 [매뉴얼 목차](manual/README.md)를 기준으로 확인합니다.
- `docs/`에 계획·명세·리서치를 추가하거나 구현 상태가 바뀌면 [문서 인덱스](docs/README.md)의 링크와 상태를 함께 갱신합니다.
- 배포 전 [환경 선택 규칙](infra/environments/README.md)에 따라 프로필을 명시하고 `index.json`·프로필 폴더·`.env`·이력과 Azure의 테넌트·구독·리소스 그룹·Gateway를 대조합니다. 기본 프로필로 추정하지 않습니다. 미등록·중복·누락·불일치 시 중단하고 테넌트 변경은 이관으로 처리합니다.
- ACA 배포·트래픽 전환·롤백은 검증 후 로컬 `infra/environments/<profile>/deployments.md`에 누적하고 현재 상태와 Pending Updates를 갱신합니다. [공통 변경 목록](infra/CHANGELOG.md)에는 환경별 정보 없이 Update ID와 적용 조건을 남깁니다.
- `apps/starter-template/` 작업에는 독립 배포용 템플릿의 [별도 지침](apps/starter-template/AGENTS.md)도 따릅니다.
