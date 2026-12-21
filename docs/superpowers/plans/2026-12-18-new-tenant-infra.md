# 다중 Azure 테넌트 인프라 구축 및 업데이트 실행 계획 (v3)

> **배포 정책 변경:** 아래 후보 배포와 이전 설정은 보관용입니다. 새 설치와 이관은 [현행 설치 절차](../../../infra/SETUP-GUIDE.md)와 [Worker 가이드](../../../manual/gateway-worker-guide.md)를 따릅니다.

> **실행 담당자:** 운영자와 AI가 함께 사용합니다. AI는 `superpowers:executing-plans` 또는 `superpowers:subagent-driven-development`로 아래 항목을 순서대로 수행합니다. 계획 검토는 배포 승인이 아닙니다.

**목표:** 기존 테넌트의 리소스나 GitHub 연동 없이 새 테넌트·구독·리소스 그룹에 ACA 앱 매니저를 구축하고, 다음 환경에서 재현할 수 있는 절차를 남깁니다.

**구성:** 로컬 Git 커밋에서 빌드할 소스를 준비하고 Azure CLI와 Bicep으로 인프라를 구성합니다. ACR에서 빌드한 이미지의 digest를 ACA에 배포합니다. Gateway 직접 배포와 개발 앱용 Worker·ACR Task, GitHub 연동은 서로 독립적으로 선택합니다.

**구현 반영 (2026-12-18):** 신규 기본 설치에는 신뢰 팀용 개발 앱 배포 플랫폼(Worker Job·고정 ACR Task·Queue·Blob·배포 Table·관리 ID·RBAC)을 포함하도록 변경했습니다. [`deployment.bicep`](../../../infra/deployment.bicep)과 [현행 구축 절차](../../../manual/app-deployment-guide.md#471-기본-개발-앱-배포-플랫폼)를 기준으로 적용합니다. 기존 비활성 설치는 자동 변경하지 않으며 GitHub 연동은 계속 선택 사항입니다. 아래 계획의 과거 선택 기준을 현행 기본값으로 해석하지 않습니다.

**기술:** PowerShell 7, Azure CLI, Bicep, Entra ID, Managed Identity, Key Vault, Storage, ACR, ACA, Node.js.

**기준:** [인프라 README](../../../infra/README.md) · [최초 플랫폼 구성](../../../manual/app-deployment-guide.md#4-최초-플랫폼-구성) · [Gateway](../../../gateway/README.md) · [Worker 운영](../../../manual/gateway-worker-guide.md)

## 공통 제약

- 현행 모듈은 기존 ACA 환경과 ACR을 참조합니다. **빈 구독에서의 자동 구축은 아직 검증되지 않았습니다.** 현행 수동 절차는 [시작 가이드](../../../infra/SETUP-GUIDE.md)를 따릅니다.
- 기본 경로에서는 GitHub 계정·원격 저장소·토큰·Actions·OIDC·Release를 요구하지 않습니다. 로컬 Git 사용은 GitHub 연동과 구분합니다.
- 환경 키는 `TENANT_ID + SUBSCRIPTION_ID + RESOURCE_GROUP`입니다. `infra/environments/<tenant-id>/<subscription-id>/<resource-group>/`의 `.env`와 `deployments.md`, `infra/environments/index.json`은 로컬 전용입니다. 실제 환경 식별자나 비밀값을 예제·공통 변경 목록·커밋에 넣지 않습니다.
- 구독과 Gateway 인증은 같은 테넌트를 기본으로 합니다. 테넌트 변경은 일반 업데이트가 아닌 별도 마이그레이션입니다. 기존 환경의 검증 상태와 권한을 새 테넌트에 그대로 승계하지 않습니다.
- 승인 범위 밖의 자원 생성, 권한 변경, 트래픽 전환, 삭제는 중단합니다. 재실행 시 기존 리소스를 무조건 덮어쓰지 않습니다.

## 환경 관리 준비 상태

- [x] [신규 설치 결정표](../../../infra/SETUP-GUIDE.md#1-배포-전에-결정할-사항)에 네트워크·인증·선택 기능·승인 기준을 정리하고, [직접 배포 명령](../../../manual/app-deployment-guide.md#48-게이트웨이)에 gwctl·Graph·워크로드 프로필 전달을 반영했습니다. 운영자의 역할 할당, 테넌트 동의, 실제 사용자 검증은 환경별로 별도 추적합니다.

- [x] [환경 선택·이관 규칙](../../../infra/environments/README.md), [이력 양식](../../../infra/environments/deployment-template.md), [공통 변경 목록](../../../infra/CHANGELOG.md)과 Git 제외 규칙을 마련했습니다.
- [ ] **1차:** 기존 `infra/.env`와 `infra/deployments.md`의 대상 환경을 각각 확인하고 미확인 이력을 구분합니다. 기록만으로 확인할 수 없으면 3차 조회 승인까지 이관을 보류합니다.
- [ ] **2차:** 환경 선택 및 검증 자동화를 구현합니다. 별칭은 고유한 환경 키로만 해석하고 선택이 모호하거나 정보가 누락되면 중단합니다. 기존 파일을 덮어쓰거나 루트 설정으로 대체하지 않습니다.
- [ ] **3차:** 운영자가 확인한 기록만 원본을 보존한 채 이관합니다. 실제 배포 상태와 대조하고 환경별 미적용 Update ID 및 수동 작업을 정리합니다.

## 우선 확인할 실패 조건

| 조건 | 기대 동작 | 확인 단계 |
| --- | --- | --- |
| 로그인한 테넌트·구독이 설정과 다름 | 쓰기 전에 중단 | 8, 11, 12 |
| 별칭 중복, 경로·설정·이력 불일치, 동일 구독의 테넌트 변경 | 자동 선택 금지, 테넌트 변경은 이전 이력 보존 후 별도 심사 | 8, 11, 12 |
| 대상 그룹·ACA 환경·ACR이 없음 | 신규 생성 주체와 순서를 안내하고 기존 환경으로 대체하지 않음 | 1, 4, 12 |
| GitHub 설정과 원격 저장소가 없음 | 기본 배포와 로컬 스타터 사용 가능 | 2, 11, 14 |
| Entra 동의 또는 Azure 역할이 없음 | 필요한 관리자와 범위를 표시하고 중단 | 5, 12 |
| 재실행 시 기존 권한·리비전 변경 또는 삭제 예정 | What-If 검토 후 별도 승인 전 중단 | 12, 14 |

## 1차 — 읽기 전용 분석

**결과물:** 운영자가 검토할 입력값 표, 리소스 의존 순서, 수동 작업·권한 표, 변경 및 삭제 후보 목록. 이 단계에서는 Azure에 변경을 적용하지 않습니다.

- [ ] **1. 리소스 목록 작성.** `infra/*.bicep`의 `existing`, 모듈, 매개변수, 출력을 `manual/app-deployment-guide.md`와 대조합니다. 구독·그룹·리전별 생성/재사용 여부와 고정 이름, DNS·네트워크 전제를 기록합니다.
- [ ] **2. GitHub 의존성 분리.** `infra/release.mjs`, `infra/starter-package.mjs`, `.github/workflows/`, `gateway-cli/`를 따라 빌드·업데이트·스타터 획득 경로를 확인합니다. `gwctl apps create`와 개발자 페이지의 Release 의존성은 로컬 스타터 절차와 구분합니다.
- [ ] **3. 입력값 확정.** `TENANT_ID`, `SUBSCRIPTION_ID`, `RESOURCE_GROUP` 외의 값을 필수·기본값·자동 생성·자동 조회·비밀 참조·선택 기능으로 분류합니다. 각 값에 소비 파일, 형식, 획득 시점, 누락 시 동작을 붙입니다.
- [ ] **4. 운영자 작업 확정.** 리소스 공급자 등록, ACA 환경·ACR 준비, Entra Web 앱 등록 및 리디렉션 URI, 앱 역할·최초 관리자, Key Vault, 선택적 Graph 동의를 자동/수동으로 구분합니다.
- [ ] **5. 권한표 작성.** 배포자·운영자·Gateway·앱 pull ID·Worker·Task별 역할명, 대상 범위, 부여 주체, 필요 시점과 회수 조건을 적습니다. Azure RBAC, Entra 디렉터리 역할, 앱 역할, Graph 권한을 분리하고 ACR의 ABAC 여부를 확인합니다.
- [ ] **6. 정리 후보 확정.** 코드·CI·매뉴얼 참조와 기능 중복을 확인합니다. OS별 검증 스크립트와 선택 기능은 미사용으로 간주하지 않습니다. 삭제 후보마다 대체 경로와 영향을 제시합니다.

**승인 ①:** 운영자가 자동화 범위, Worker 포함 여부, 추가 입력값, 삭제할 파일을 확정합니다.

## 2차 — 로컬 구현 및 문서화

- [ ] **7. [`.env.example` 초안](../../../infra/.env.example) 확정.** 직접 배포용 초안에 3단계 표를 반영합니다. `ENABLE_GITHUB_INTEGRATION=false`를 기본으로 하고 자동화 시 관련 값은 연동을 선택한 경우에만 검사합니다.
- [ ] **8. 배포 진입점 보완.** `infra/scripts/`와 기존 Bicep을 재사용합니다. 새 동작은 `infra/tests/`에 대상 불일치, 필수값 누락, GitHub 미설정 사례를 먼저 추가하고 실패를 확인한 뒤 구현합니다. Azure 변경은 미리 보기와 적용을 분리합니다.
- [ ] **9. `infra/SETUP-GUIDE.md` 확장.** 기존 수동 절차에 빈 구독용 기반 리소스 생성과 환경 선택 자동화를 추가합니다. 각 단계에 담당자, 명령, 기대 출력, 중단·재개 기준을 넣고 GitHub 설정은 선택 항목으로 분리합니다.
- [ ] **10. 문서와 파일 정리.** `infra/README.md`, `manual/README.md`, `manual/app-deployment-guide.md`에서 절차를 연결합니다. 승인된 파일만 정리하고 `docs/README.md` 상태를 갱신합니다.
- [ ] **11. 로컬 검증.** 저장소 루트에서 아래 명령을 실행합니다. 테스트 실패·Bicep 컴파일 오류가 없어야 합니다. 별도로 GitHub 설정과 원격이 없는 로컬 복제본에서 사전 검사 및 소스 준비가 성공하고, 잘못된 대상에서는 쓰기가 발생하지 않는지 확인합니다.

```powershell
node --test infra/tests/*.test.mjs
python -B -m unittest discover -s infra\build-input -p test_prepare.py
foreach ($file in Get-ChildItem .\infra\*.bicep) {
    az bicep build --file $file.FullName --stdout > $null
    if ($LASTEXITCODE -ne 0) { throw $file.Name }
}
git diff --check
```

두 테넌트에 같은 이름의 그룹, 한 구독에 서로 다른 두 그룹을 둔 가상 입력으로 환경 간 기록이 섞이지 않는지 확인합니다. 별칭 중복, 경로·이력 불일치, 테넌트 이전 시 쓰기 전에 중단하고, 검증 실패와 롤백 후 해당 Update ID가 완료로 남지 않아야 합니다.

**승인 ②:** 변경 내역과 로컬 검증 결과를 검토한 뒤 대상 Azure 환경 조회·미리 보기 범위를 승인합니다.

## 3차 — 대상 환경 검토 및 실제 구축

- [ ] **12. 사전 확인.** `az account show --query "{tenant:tenantId,subscription:id}"` 결과를 로컬 설정과 대조합니다. 그룹 존재 여부, 공급자, 할당량, 정책, 가용 이름, 비용과 권한을 확인합니다. 가능한 범위에서 구독 또는 그룹 What-If를 실행합니다. 그룹이 없어 검토할 수 없는 하위 배포와 Entra 변경은 별도 목록으로 제시합니다.

**승인 ③:** 운영자가 대상, 비용, 생성·변경 목록, 권한 부여를 승인한 범위에서만 진행합니다. 선행 자원 생성 후 가능해진 What-If에서 예상 밖 변경이 나오면 다시 중단합니다.

- [ ] **13. 순차 배포.** 승인된 기반 리소스와 Entra 등록을 준비하고 관리 ID·권한·Key Vault·Storage를 구성합니다. 로컬 소스를 ACR에서 빌드해 digest로 Gateway를 배포한 뒤 공개 주소와 리디렉션 URI를 대조합니다. 승인된 경우에만 Worker·Task를 추가합니다.
- [ ] **14. 인수 확인.** `/healthz`의 `status`, `registry`, `release`와 실제 로그인·관리자 접근·로컬 스타터 등록 및 배포를 확인합니다. Worker를 선택했다면 업로드부터 앱 연결까지 확인합니다. 동일 입력으로 What-If를 반복해 예기치 않은 변경이 없는지 확인합니다.
- [ ] **15. 기록 및 후속 업데이트.** 공통 변경은 `infra/CHANGELOG.md`에 적용 조건과 Update ID로 등록합니다. 환경별 `deployments.md`에 커밋·digest·리비전·트래픽·롤백 결과를 누적하고 마지막 검증 상태와 Pending Updates를 갱신합니다. 다음 배포 전에는 실제 Azure 상태와 다시 대조합니다. 재현 가능한 절차는 `infra/SETUP-GUIDE.md`에, 실제 구현 범위는 `docs/README.md`에 반영합니다.
