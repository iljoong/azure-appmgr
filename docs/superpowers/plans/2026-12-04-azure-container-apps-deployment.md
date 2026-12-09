# Azure Container Apps 배포 계획

> **보관용 · 대체됨.** BFF 도입 전 단독 Dashboard Node 서버용 배포 계획이다.
> 아래 리소스 이름과 체크리스트는 당시 입력값·절차이며 실행하지 않는다.
> 현재 구성은 [구현 현황](../../research/single-gateway-bff-local-dev-design.md#구현-현황),
> 독립 앱 배포는 [스타터 README](../../../apps/starter-template/README.md)를 참고한다.

**목표:** 공공 ICT 사업 대시보드를 기존 Azure Container Apps(ACA) 환경에 배포하고, Entra 로그인과 사용자 권한에 따른 데이터 조회가 운영 주소에서 동작하도록 한다.

**구성:** 브라우저 → ACA HTTPS ingress → Node HTTP 서버(`3000`) → 기존 HTTPS API. Node 서버는 React/Vite 빌드 결과, `/auth/config`, `/auth/callback`, `/api/rows`를 같은 출처에서 제공한다. ACA가 ACR에서 이미지를 가져올 때만 사용자 할당 관리 ID를 사용하고, API 호출에는 기존 MSAL 위임 사용자 토큰을 그대로 사용한다.

**기술:** React/Vite, Node.js 22.18 이상, Docker, Azure CLI, Bicep, ACR, Microsoft Entra ID, GitHub Actions.

**요구사항 출처:** 사용자 제공 `.env` 배포 변수, `README.md`, `package.json`, `server\index.mjs`, `server\spa-config.mjs`.

## 배포 입력과 범위

| `.env` 키 | 예시 값 | 용도 |
|---|---|---|
| `RESOURCE_GROUP_NAME` | `<resource-group>` | 기존 리소스 그룹, 앱과 관리 ID의 배포 대상 |
| `ACA_ENVIRONMENT_NAME` | `<aca-environment>` | 기존 ACA 환경 재사용 |
| `ACA_APP_NAME` | `<dashboard-app>` | 동일 이름 앱 생성 또는 검증 후 업데이트 |
| `CONTAINER_REGISTRY_NAME` | `<registry-name>` | 기존 ACR 재사용 |
| `PREFIX` | `<dashboard-app>` | 신규 보조 리소스 이름 접두사. 이미지 pull 관리 ID는 `${PREFIX}-acr-pull-mi` |

기존 리소스 이름에는 접두사를 다시 붙이지 않는다. 앱 이름은 `ACA_APP_NAME` 그대로 사용한다. 신규 보조 리소스가 추가로 필요하면 `${PREFIX}-<용도>` 규칙을 적용한다. 이름이 GUID여야 하는 역할 할당은 결정적 GUID로 생성한다. 리소스 그룹·ACA 환경·ACR·업스트림 API를 새로 만들거나 공유 네트워크 정책을 바꾸지 않는다. 구독, 리전, 리소스 존재 여부, 네트워크 공개 범위는 실행 전 확인 항목이다.

## 주요 실패 조건

| 조건 | 배포를 계속하기 전에 확인할 결과 |
|---|---|
| 대상 환경 또는 동명 앱이 예상과 다름 | 조회 오류와 리소스 부재를 구분하고, 다른 환경의 앱은 덮어쓰지 않음 |
| ACR 역할 또는 네트워크가 pull을 막음 | 관리 ID로 지정한 digest를 pull하고 새 revision이 준비됨 |
| ACA FQDN이 사용자 네트워크에서 접근 불가 | 의도한 사용자 네트워크에서 HTTPS로 도달하며 승인 없이 공개 범위를 넓히지 않음 |
| 리디렉션 URI가 고정 호스트와 불일치 | 기본 서비스 주소에서 `/auth/config` 값과 Entra SPA 등록이 정확히 일치함 |
| 앱은 뜨지만 API 조회 실패 | 실제 사용자 토큰으로 조회하고, 권한 부족과 업스트림 연결 오류를 구분함 |
| PR 또는 승인되지 않은 실행에서 Azure에 접근 | PR은 CI만 실행하고, CD의 OIDC 토큰은 보호된 GitHub Environment에서만 발급됨 |

## 1. Azure 대상과 접속 범위 확인

- [ ] Azure CLI와 `containerapp` 확장을 준비한다. `az account show`, `az group show`, `az containerapp env show`, `az containerapp show`, `az acr show`로 대상 구독과 실제 리소스 ID, ACA 환경의 리전·워크로드 프로필·네트워크 설정, 앱 존재 여부, ACR의 실제 리소스 그룹과 `loginServer`를 확인한다. 앱이 이미 있으면 환경 ID, 기존 이미지 digest, ingress·인증 설정, revision 모드와 트래픽 비율을 기록한다. 일부 조회만 실패했다면 권한 오류를 부재로 간주하지 않는다.
- [ ] 사용자 브라우저의 진입 경로를 확인한다. ACA 환경 **외부의 브라우저**에서 접근해야 하면 앱 ingress를 `external`로 설정하되, **internal ACA 환경의 external ingress는 인터넷에 공개되지 않는다**. 이 경우 VNet·VPN 등 승인된 경로와 DNS가 필요하다. 공개 환경에서 인터넷 접근이 필요한 경우에만 공개 HTTPS ingress를 승인하고, `allowInsecure: false`를 유지한다. `EXTERNAL` 여부와 별개로 기존 API와 ACR은 각각 ACA에서 DNS·네트워크 접근이 가능해야 한다.
- [ ] 실행 주체가 앱·관리 ID를 생성하거나 갱신하고, ACR 범위에서 역할을 할당하며, 승인된 방식으로 이미지를 push할 권한이 있는지 확인한다. Entra SPA 등록을 변경할 담당자도 확인한다.

## 2. 실행 이미지 준비

**추가 예정 파일:** 루트 `Dockerfile`, `.dockerignore`.

- [ ] 멀티스테이지 Linux 이미지에서 잠금 파일 기준 `npm ci` 및 `npm run build`를 실행한다. 런타임에는 `dist`와 `server`만 복사하고 비루트 사용자로 `node server/index.mjs`를 실행한다. `HOST=0.0.0.0`, `PORT=3000`을 사용한다. `.dockerignore`에서 `.env`와 `.env.*`, `node_modules`, `dist`, `.git`을 제외한다. `.env` 내용이나 인증 토큰을 빌드 인수·레이어에 넣지 않는다.
- [ ] `npm test`, `npm run lint`, `npm run build`를 통과시킨다. 컨테이너를 로컬에서 실행해 `/`와 `/auth/callback`이 200, 유효한 공개 설정을 주입한 `/auth/config`가 200, Bearer 없는 `POST /api/rows`가 401인지 확인한다. 설정 주입 없이 `/auth/config`가 503인지도 확인한다.
- [ ] 승인된 ACR 접근 경로에서 `<loginServer>/<ACA_APP_NAME>:<release-id>`로 이미지 한 번을 빌드·게시하고, 레지스트리에서 digest를 확인한다. 이후 배포와 롤백에는 `:latest`가 아닌 `<loginServer>/<ACA_APP_NAME>@sha256:<digest>`를 사용한다.

## 3. 이미지 pull 권한과 ACA 앱 구성

**추가 예정 파일:** Azure Bicep 파일은 모두 루트의 `infra\` 아래에 둔다. `infra\identity.bicep`는 이미지 pull 관리 ID와 ACR 역할 할당을, `infra\app.bicep`는 Container App 및 revision 설정을 관리한다. ACR이 다른 그룹에 있으면 해당 범위의 역할 할당을 `infra\acr-pull-role.bicep` 모듈로 분리한다. `infra\README.md`에 파라미터, `what-if`, 최초 적용 순서와 재적용 시 주의사항을 기록한다.

- [ ] `${PREFIX}-acr-pull-mi` 사용자 할당 관리 ID를 생성하거나 소유·용도가 일치하는 기존 ID를 재사용한다. ACR의 권한 모델이 기존 Registry RBAC이면 `AcrPull`, RBAC + ABAC이면 `Container Registry Repository Reader`를 부여하고, ABAC에서는 `ACA_APP_NAME` 저장소로 조건을 제한한다. ACR의 ARM audience 토큰 허용 여부를 확인한다. 설정 변경이 필요하면 공유 ACR 소유자의 승인을 받는다. ACR 관리자 계정과 비밀번호는 사용하지 않는다.
- [ ] Bicep에서 ACA 환경과 ACR은 `existing`으로 참조한다. 앱에 관리 ID를 할당하고 registry 설정에도 같은 ID의 **리소스 ID**를 지정한다. 정해진 ingress 범위와 target port `3000`, `/` HTTP readiness probe를 구성한다. `/` probe는 앱 준비 상태만 확인하며 로그인과 API 검증은 다음 단계에서 별도로 진행한다.
- [ ] 배포 시 `.env`의 `API_HOST`, `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_SCOPE`만 선별해 ACA 런타임에 전달한다. `API_HOST`는 실제 업스트림의 HTTPS 주소여야 하며, `ENTRA_REDIRECT_URI`는 로컬 값을 전달하지 않고 `https://<실제-서비스-FQDN>/auth/callback`으로 지정한다. SPA 공개 설정을 `VITE_` 변수나 이미지 레이어에 넣지 않는다. 클라이언트 시크릿·고정 Bearer 토큰·PostgreSQL 자격 증명은 전달하지 않는다.
- [ ] 각 Bicep 진입점을 `az bicep build`로 검증하고, 관리 ID/역할과 앱 배포 각각에 `az deployment group what-if`를 실행한다. 예상하지 않은 리소스 변경이 없으면 ID/역할을 먼저 적용한 후 앱을 배포한다. 신규 앱의 운영 FQDN을 사전에 확정하지 못하면 먼저 초기 revision을 준비하고 FQDN을 조회한 뒤 다음 단계의 콜백 설정을 완료한다. 실제 브라우저 검증 전에는 사용자에게 공개하거나 정상 배포로 판정하지 않는다.

## 4. Entra 연결, 검증, 트래픽 전환

- [ ] 서비스의 고정 FQDN을 Azure에서 확인한다. `ENTRA_CLIENT_ID`의 기존 Entra 앱 등록에서 **Single-page application (SPA)** 플랫폼에 `https://<실제-서비스-FQDN>/auth/callback`을 추가하고 ACA의 `ENTRA_REDIRECT_URI`와 정확히 일치시킨다. 로컬 콜백은 유지한다. API의 delegated permission, 필요한 동의, 대상 사용자의 접근 권한을 확인한다.
- [ ] 의도한 네트워크에서 HTTPS `/`, `/auth/callback`, `/auth/config`를 확인한다. `/auth/config`는 200과 운영 콜백을 반환하고, Bearer 없이 `POST /api/rows`를 호출하면 401이어야 한다. 운영 기본 FQDN에서 로그인 → 새로고침 → 사업·마감 공고 조회 → 로그아웃을 확인한다. 가능하면 API 권한이 없는 테스트 계정으로 403도 확인한다. 502이면 ACA에서 업스트림 DNS·라우팅·TLS를 확인하고, 시스템·컨테이너 로그에 토큰이나 인증 헤더를 남기지 않는다.
- [ ] 기존 앱 업데이트는 가능하면 다중 revision 모드에서 기존 revision에 트래픽을 유지하고, 새 revision의 준비 상태를 확인한 후 테스트 창에 기본 FQDN 트래픽을 전환한다. MSAL은 등록된 출처에서 시작해야 하므로 revision 전용 주소 검증을 운영 FQDN 로그인 검증으로 대체하지 않는다. 전환 후 위 브라우저 검증이 통과하면 새 revision에 100%를 유지한다. 첫 배포는 모든 검증에 성공한 뒤 서비스 주소를 공유한다.

## 5. 롤백

- [ ] 이미지 pull 또는 readiness 실패 시 전환하지 않는다. 전환 후 로그인·권한 있는 API 조회에 실패하면 다중 revision에서는 이전 정상 revision으로 트래픽을 복원한다. 단일 revision이면 이전 digest와 런타임 구성을 사용하여 다시 배포한다. ingress·인증·Entra 등록 등 revision 외부 변경은 필요한 항목만 별도로 복원한다.
- [ ] 첫 배포라 이전 revision이 없으면 새 앱의 ingress를 비활성화하고 원인을 수정한 뒤 재배포한다. 재사용한 ACA 환경·ACR·업스트림 및 기존 Entra 등록은 삭제하지 않는다.

## 6. GitHub Actions CI/CD 워크플로 구현

| 추가 예정 파일 | 역할 |
|---|---|
| `.github\workflows\ci.yml` | PR 및 기본 브랜치 push에서 잠금 파일 기준 `npm ci`, 테스트·린트·빌드, Docker 이미지 빌드, Bicep 컴파일. Azure 로그인·이미지 push·배포 없음 |
| `.github\workflows\deploy.yml` | `workflow_dispatch`로 시작하는 승인 기반 릴리스. 유효한 이미지 digest를 ACR에 게시하고 기존 ACA 앱의 새 revision에 배포 |
| `infra\github-oidc.bicep` | 최초 설정 담당자가 적용하는 CD 전용 관리 ID 및 GitHub Environment 연합 자격 증명. 실행 권한과 사전 설정 절차는 `infra\README.md`에 기록 |

- [ ] 초기에는 현재 Azure 대상 하나만 GitHub Environment에 연결한다. 기본 브랜치만 배포 가능하도록 제한하고, 필요한 검토자 승인 또는 동등한 승인 절차를 설정한다. 배포 대상별 `concurrency`를 두어 동시 전환을 막고, CD job에서 체크아웃한 동일 커밋의 검증을 통과한 뒤 이미지를 게시한다. PR에서 CD를 호출하지 않는다.
- [ ] 별도 `${PREFIX}-github-deploy-mi`를 사용하고, 기존 승인된 ID용 리소스 그룹이 있으면 그곳을 사용한다. 연합 자격 증명은 `${PREFIX}-github-deploy-fic`로 명명하고 `repo:<owner>/<repo>:environment:<environment>` subject와 `api://AzureADTokenExchange` audience로 제한한다. CD job에만 `id-token: write`를 주고 `azure/login`으로 OIDC 로그인한다. 저장소에서는 클라이언트 시크릿이나 ACR 관리자 암호를 사용하지 않는다.
- [ ] 초기 인프라·RBAC·Entra 구성은 승인된 운영자가 수행한다. CD 관리 ID에는 ACR 권한 모델에 맞춰 `AcrPush` 또는 해당 저장소로 제한된 `Container Registry Repository Writer`와, 기존 ACA 앱에서 revision 배포·조회·트래픽 전환에 필요한 권한만 부여한다. 로그인 또는 대상 검증에 필요한 조회 권한은 해당 리소스 범위로 제한한다. 역할 할당 권한은 CD에 주지 않는다. 이미지 pull과 사용자 API 인증은 기존 설계대로 분리한다.
- [ ] GitHub Environment 변수로 `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` 및 기존 배포 변수 5개를 관리한다. 워크플로에 리소스 이름을 하드코딩하거나 로컬 `.env`를 커밋·업로드하지 않는다. CD는 기존 ACA 환경 ID를 확인하고 **이미지 digest만** 갱신한다. Bicep 설정 변경은 별도 `what-if`와 승인으로 적용하며, 재적용 시 현재 운영 digest와 의도한 트래픽 설정을 입력해 이전 상태로 되돌리지 않는다.
- [ ] ACR이나 ACA 서비스 주소가 사설이면 게시·smoke test를 해당 네트워크와 DNS에 접근할 수 있는 승인된 runner에서 실행한다. runner 때문에 공유 리소스의 공개 범위를 넓히지 않는다.
- [ ] 승인된 첫 실행에서 CI와 CD가 분리되는지 확인한다. CD는 다중 revision 모드와 기존 revision에 고정된 트래픽을 전제한다. `latestRevision`을 추적 중이거나 전제 조건이 충족되지 않으면 운영자가 설정을 정리할 때까지 중단한다. CD는 SHA 태그로 이미지를 게시하고 digest를 조회한 뒤 기존 트래픽을 유지한 채 revision을 준비한다. 준비 실패 시 전환하지 않는다. 전환 후 `/`, `/auth/config`와 무인증 API 응답을 확인하고 실패하면 이전 트래픽을 복구한다. 실제 Entra 로그인·API 조회는 4단계의 운영자 확인으로 남긴다. 릴리스 요약에는 커밋 SHA, 이미지 digest, 이전·신규 revision을 기록한다.

참고: [관리 ID로 ACR 이미지 가져오기](https://learn.microsoft.com/azure/container-apps/managed-identity-image-pull) · [ACR ABAC 저장소 권한](https://learn.microsoft.com/azure/container-registry/container-registry-rbac-abac-repository-permissions) · [ACA ingress](https://learn.microsoft.com/azure/container-apps/ingress-overview) · [ACA revision과 트래픽](https://learn.microsoft.com/azure/container-apps/revisions) · [Azure 로그인과 GitHub Actions OIDC](https://learn.microsoft.com/azure/developer/github/connect-from-azure-openid-connect)
