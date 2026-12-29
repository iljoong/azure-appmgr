# ACA 앱 매니저 아키텍처

**ACA 앱 매니저는 여러 웹 앱의 공통 출입구입니다.** 개발자는 앱마다 화면과 업무 기능을 만들고 따로 배포합니다. 앱 매니저는 로그인, 앱 목록과 접근 권한, 백엔드 API 연결을 맡습니다. Azure Container Apps(ACA)는 이 앱 매니저와 각 웹 앱을 컨테이너로 실행합니다.

이 문서는 현재 저장소의 코드와 배포 파일을 기준으로 설명합니다. 실제 Azure에 배포된 앱 목록이나 리비전 현황은 다루지 않습니다. 처음 따라 하는 절차는 [매뉴얼 목차](README.md), 과거 설계와 구현 여부는 [문서 인덱스](../docs/README.md)를 참고하세요.

## 1. 구성요소 한눈에 보기

```mermaid
flowchart LR
    User["사용자 브라우저"]
    Ops["개발자와 운영자"]
    CLI["로컬 gwctl<br/>개발 앱 관리·배포 요청"]
    Manager["ACA 앱 매니저<br/>Node.js 게이트웨이"]
    Entra["Microsoft Entra ID<br/>로그인과 토큰 발급"]
    Registry["앱 레지스트리<br/>앱·API·멤버 디렉터리"]
    subgraph Deployment["개발 앱 클라우드 배포 (선택)"]
        Queue["Storage Queue"] -->|"배포 ID"| Worker["ACA Job<br/>gateway-worker"]
    end
    ClientA["클라이언트 앱 A<br/>HTML, JS, CSS"]
    ClientB["클라이언트 앱 B<br/>HTML, JS, CSS"]
    Api["연결한 백엔드 API<br/>선택 사항"]

    User -->|"로그인, 앱 열기, API 요청"| Manager
    Ops -->|"Web에서 앱 등록, 설정 변경, 운영 승격"| Manager
    Ops -->|"터미널"| CLI
    CLI <-->|"브라우저 로그인과 위임 토큰"| Entra
    CLI -->|"개발 앱 관리·배포 요청"| Manager
    Manager <-->|"인증과 토큰 취득"| Entra
    Manager <-->|"주소와 권한 조회, 설정 저장"| Registry
    Manager -->|"정적 화면 요청, 토큰 없음"| ClientA
    Manager -->|"정적 화면 요청, 토큰 없음"| ClientB
    Manager -->|"사용자 위임 또는 관리 ID 토큰"| Api
    Manager -->|"배포 ID 등록"| Queue
    Worker -->|"검증한 리비전 기록"| Registry
```

| 구성 | 하는 일 | 저장소 위치 |
| --- | --- | --- |
| 앱 매니저 | 홈 앱 목록을 만들고, 로그인·권한을 확인한 뒤 요청을 앱 또는 API로 전달합니다. 관리자와 개발자 화면도 여기서 제공합니다. | [`gateway/`](../gateway/README.md) |
| 로컬 CLI | 개발자가 Entra로 로그인해 앱을 등록·수정하고, 활성화된 환경에서 커밋 배포를 요청하거나 상태를 조회합니다. | [`gateway-cli/`](../gateway-cli) |
| 배포 작업자 (선택) | Storage Queue를 소비하는 별도 ACA Job입니다. 빌드 결과를 대조하고 고정 ACA의 STAGE·PROD 리비전을 관리합니다. 일반 웹 요청은 받지 않습니다. | [`gateway-worker/`](../gateway-worker/README.md) |
| 클라이언트 앱 | React·TypeScript로 화면과 업무 기능을 작성합니다. 배포하면 nginx가 빌드된 파일을 제공합니다. 앱에 별도 로그인 서버가 필요하지 않습니다. | [`apps/starter-template/`](../apps/starter-template/README.md) |
| 레지스트리 | 어떤 앱을 누가 열 수 있고 어떤 주소·API에 연결할지 기록합니다. Azure에서는 Table Storage, 로컬 게이트웨이에서는 JSON 파일을 사용할 수 있습니다. | [`gateway/src/registry/`](../gateway/src/registry) |
| 백엔드 API | 필요한 앱만 연결합니다. API는 토큰을 검증하고 호출 주체(사용자 또는 게이트웨이)의 권한을 확인합니다. | [API·앱 등록 가이드](registry-app-api-registration-guide.md#4-api-등록) |
| Azure 배포 구성 | 앱과 이미지, 네트워크, 비밀 저장소, Azure 리소스에 접근할 수 있는 권한을 연결합니다. | [`infra/`](../infra/README.md) |

이 구조를 **BFF(Backend for Frontend) / 게이트웨이 패턴**이라고 부릅니다. 브라우저가 여러 API의 주소와 인증을 각각 알아야 하는 대신, 앱 매니저가 브라우저 앞에서 공통 처리를 합니다. 예를 들어 기본 스타터는 화면·프로필·카운터만으로 동작하고, 재고 조회 같은 업무 기능이 필요할 때만 API를 추가합니다.

## 2. 사용자가 앱을 열고 API를 호출하는 흐름

### 처음 앱을 열 때

```mermaid
sequenceDiagram
    actor U as 사용자 브라우저
    participant G as 앱 매니저
    participant E as Entra ID
    participant R as 레지스트리
    participant A as 클라이언트 앱 nginx

    U->>G: GET /app/starter/
    G-->>U: 로그인 세션이 없으면 /auth/login으로 이동
    U->>G: 로그인 시작
    G-->>U: 브라우저 확인용 쿠키와 Entra 로그인 주소
    U->>E: 회사 계정으로 로그인
    E-->>U: 일회용 로그인 코드가 담긴 콜백 주소
    U->>G: GET /auth/callback
    G->>E: 브라우저와 요청을 확인한 뒤 코드 교환
    E-->>G: 사용자 정보와 인증 결과
    G-->>U: 세션 쿠키 발급, 원래 앱 주소로 이동
    U->>G: GET /app/starter/ + 세션 쿠키
    G->>R: 앱이 활성화되어 있고 접근 가능한지 확인
    G->>A: GET /app/starter/ (쿠키와 토큰 없음)
    A-->>G: HTML과 정적 파일 응답
    G-->>U: 게이트웨이 주소에서 화면 제공
    U->>G: GET /auth/me
    G-->>U: 이름, 사용자명, 역할
```

앱 매니저는 콜백에서 로그인 요청과 브라우저가 처음 요청한 것과 같은지 확인합니다. Entra의 일회용 코드는 로그인 시작 때 앱 매니저가 준비한 검증값과 함께 서버에서 교환합니다(인증 코드 + PKCE 방식).

브라우저가 가진 것은 **앱 매니저에 로그인했다는 세션 쿠키**입니다. 이 쿠키에는 API 액세스 토큰이 없고 앱 JavaScript도 쿠키 값을 읽을 수 없습니다(`HttpOnly`). 앱 매니저가 서버 메모리에서 사용자 세션을 관리하며, 세션은 마지막 사용 후 8시간 또는 발급 후 24시간에 만료됩니다. 미로그인 상태에서 페이지를 열면 로그인 화면으로 이동하지만, 브라우저 코드의 API 요청에는 `401 AUTH_REQUIRED`와 로그인 주소가 반환됩니다. [로그인과 세션 상세](gateway-authentication-guide.md#로그인과-세션)를 참고하세요.

### 화면 파일과 API 요청이 갈라지는 곳

```mermaid
flowchart TD
    Req["브라우저에서 앱 매니저로 요청"]
    Session{"유효한 로그인 세션인가?"}
    Access{"등록된 활성 앱이고<br/>사용자가 열 수 있는가?"}
    Type{"요청이 앱의 API 경로인가?"}
    Address{"내부 앱 주소가 있는가?"}
    Registered{"앱에서 허용한 API이며<br/>카탈로그에 등록됐는가?"}
    Operation{"HTTP 메서드와 경로가<br/>허용된 작업인가?"}
    Token["카탈로그의 auth에 따라<br/>사용자 위임 또는 관리 ID 토큰 취득"]
    Static["내부 nginx에 파일 요청 전달<br/>앱 경로 유지, 토큰과 쿠키 제거"]
    Backend["백엔드 API에 전달<br/>앱과 API 접두사 제거, Bearer 토큰 추가"]
    Login["페이지는 로그인으로 이동<br/>API 호출은 401"]
    Denied["앱 없음 또는 비활성: 404<br/>앱 접근 권한 없음: 403"]
    Unavailable["503 APP_NOT_DEPLOYED"]
    UnknownApi["허용되지 않은 API: 403<br/>카탈로그에 없는 API: 404"]

    Req --> Session
    Session -->|"아니요"| Login
    Session -->|"예"| Access
    Access -->|"아니요"| Denied
    Access -->|"예"| Type
    Type -->|"화면 파일"| Address
    Address -->|"예"| Static
    Address -->|"아니요"| Unavailable
    Type -->|"API"| Registered
    Registered -->|"아니요"| UnknownApi
    Registered -->|"예"| Operation
    Operation -->|"아니요"| Forbidden["403 OPERATION_NOT_ALLOWED"]
    Operation -->|"예"| Token --> Backend
```

| 브라우저 요청 예시 | 실제 전달 대상 |
| --- | --- |
| `/app/starter/` 또는 `/app/starter/assets/main.js` | 앱의 `staticUpstream`에 같은 경로를 전달합니다. nginx는 파일을 제공하고, 화면 내 딥링크에는 SPA의 진입 페이지를 제공합니다. |
| `/app/starter/api/inventory/v1/items?limit=10` | `inventory`의 API 주소에 `/v1/items?limit=10`을 붙입니다. 앱 매니저가 `Authorization: Bearer`를 추가하고, API는 토큰과 업무 권한을 검사합니다. |

앱 매니저는 두 인증 방식 모두에서 로그인과 앱 접근 권한을 확인합니다. 쿠키로 인증된 쓰기 요청은 같은 게이트웨이 주소에서 시작해야 합니다. 카탈로그의 `operations`가 없거나 `null`이면 모든 작업을 허용하고, 배열이면 `POST /responses`처럼 HTTP 메서드와 API 상대 경로가 정확히 일치해야 합니다.

- **`user`(기본값):** 로그인할 때는 `openid profile offline_access`만 요청하고, API 호출 시 사용자 세션으로 위임 토큰을 얻습니다. [위임 권한과 필요한 동의](registry-app-api-registration-guide.md#8-새-api의-entra-위임-권한과-동의)가 없으면 `403 CONSENT_REQUIRED`입니다.
- **`managed-identity`:** [Azure OpenAI 샘플](../apps/starter-openai/README.md)처럼 게이트웨이 관리 ID의 권한으로 호출합니다. 백엔드는 사용자 대신 게이트웨이를 호출 주체로 봅니다. 토큰 취득 실패 시 `502 UPSTREAM_AUTH_UNAVAILABLE`입니다. 관리자가 허용 작업을 명시하고 `allowDevAttach: true`로 설정한 경우에만 개발자가 이 API를 새로 연결할 수 있습니다.

## 3. 레지스트리와 앱 공개 범위

레지스트리는 컨테이너를 만들거나 이미지를 올리는 배포 도구가 아닙니다. **이미 배포된 곳으로 연결하는 주소록이자 접근 설정**입니다. 반대로 컨테이너만 배포해도 레지스트리 주소를 채우기 전에는 앱 매니저에서 정적 화면을 열 수 없습니다.

| 항목 | 어떤 정보를 담는가 |
| --- | --- |
| 앱 레코드(`apps`) | 앱 ID·표시 이름, 활성화 여부, `dev`/`live` 단계, 접근 대상과 멤버, 내부 정적 앱 주소(`staticUpstream`), 연결 가능한 API 이름(`apis`) |
| API 레코드(`apis`) | API 이름, 실제 주소(`upstream`), 개발용 주소(`devUpstream`, 선택), 인증 방식(`auth`)과 권한 범위(`scopes`), 허용 작업(`operations`), 개발자 연결 허용 여부(`allowDevAttach`) |
| 멤버 디렉터리(Azure에서는 `apps`의 별도 파티션) | 앱 멤버를 추가할 때 사용하는 사용자명(UPN)과 개체 ID(OID)의 대응 관계. 관리자가 직접 등록하거나 선택적으로 Microsoft Graph에서 OID를 조회합니다. |

[멤버 디렉터리](registry-member-migration.md#신규-멤버-디렉터리-관리)를 수정하거나 항목을 삭제해도 기존 앱 멤버십은 바뀌지 않습니다. 기존 UPN만으로 웹 접근이 가능한 사용자도 개발자 자격으로 CLI를 사용하려면 앱에 OID가 등록되어야 합니다.

- **사용자:** 홈(`/`)에서 접근 가능한 활성 `live` 앱만 봅니다. `live`라도 `access: members`이면 멤버와 관리자만 접근할 수 있습니다.
- **개발자:** `Gateway.Developer`는 `/gw/dev`에서 자신이 멤버인 개발 앱을 관리합니다. 새 개발 앱은 `dev`, 활성화, 멤버 전용으로 저장되며 만든 사람이 멤버에 추가됩니다. 개발 앱은 홈에 표시되지 않습니다.
- **관리자:** `Gateway.Admin`은 `/gw/admin`에서 전체 앱·API를 관리합니다. 검토한 개발 앱을 `live`로 승격하고 접근 범위를 정합니다. 기존 멤버를 유지하면 운영 승격 뒤에도 이 멤버는 로컬 페어링을 할 수 있습니다.

관리 화면에서 성공한 변경은 같은 앱 매니저의 메모리 캐시에 바로 반영됩니다. 저장소를 직접 바꾸면 기본 30초 캐시가 지난 뒤 들어온 요청이 백그라운드 갱신을 시작하므로 첫 요청에서 이전 설정이 보일 수 있습니다. 저장소가 잠시 응답하지 않으면 마지막으로 읽은 설정을 사용하지만, 한 번도 읽지 못한 상태에서 앱·API 설정이 필요한 요청은 `503 REGISTRY_UNAVAILABLE`로 실패합니다.

기존 레코드를 수정·삭제하거나 앱을 승격할 때는 **편집한 버전 표시(ETag)**를 `If-Match`와 함께 보내 다른 사람의 변경을 덮어쓰지 않게 합니다. 필드와 세부 권한은 [레지스트리 API·앱 등록 가이드](registry-app-api-registration-guide.md)를 참고하세요.

> **신뢰 경계:** 내부 컨테이너가 분리되어 있어도, 사용자의 브라우저에는 앱 화면과 관리 화면이 같은 게이트웨이 주소에서 제공됩니다. `dev`는 공개 범위를 제한할 뿐 코드 실행을 격리하지 않습니다. 관리자 세션으로 검토하지 않은 앱을 열지 말고, `Gateway.Developer`는 신뢰할 수 있는 개발자에게만 부여하세요. [게이트웨이 신뢰 경계](../gateway/README.md#신뢰-경계)

## 4. Azure 배포 아키텍처

브라우저 요청은 앱 매니저에서 내부 앱이나 API로 전달됩니다. **점선은 선택 사항인 개발 앱 클라우드 배포 경로**입니다. Queue와 ACA Job은 웹 요청을 처리하지 않습니다.

```mermaid
flowchart LR
    Browser["브라우저"]
    CLI["개발자 gwctl"]
    Entra["Microsoft Entra ID<br/>사용자 로그인과 API 토큰"]
    Api["업무 API<br/>카탈로그 주소 사용"]

    subgraph Azure["Azure 구독"]
        subgraph ACA["기존 Azure Container Apps 환경"]
            Ext["외부 HTTPS 진입점"]
            GW["앱 매니저 컨테이너<br/>포트 3000, 실행 복제본 1개"]
            In["앱별 내부 HTTPS 진입점"]
            Apps["클라이언트 앱별 컨테이너<br/>nginx 포트 8080, 복제본 1~2개"]
            Worker["이벤트 기반 ACA Job<br/>gateway-worker"]
            Managed["앱 ID로 고정한 내부 ACA<br/>STAGE·PROD 리비전"]
            Ext --> GW
            GW -->|"정적 파일 요청"| In
            In --> Apps
            In -.->|"관리 앱"| Managed
            Worker -.->|"리비전 갱신·HTTPS 검증"| Managed
        end
        Vault["Key Vault<br/>Entra 클라이언트 시크릿"]
        subgraph Storage["Azure Storage"]
            Table["Table: apps, apis<br/>레지스트리"]
            State["Table: deployments<br/>상태·잠금·빌드 요청"]
            Queue["Storage Queue: deployments<br/>배포 ID만 전달"]
            Blob["비공개 Blob 컨테이너<br/>커밋 아카이브"]
        end
        subgraph ACR["Azure Container Registry"]
            Task["고정 ACR Task"]
            Images["이미지 저장소"]
            Task -.->|"이미지 게시"| Images
        end
        GW -->|"시크릿 읽기"| Vault
        GW <-->|"앱·API·멤버 관리"| Table
        GW -->|"이미지 pull"| Images
        Apps -->|"이미지 pull"| Images
        GW -.->|"중계 업로드·속성 확인"| Blob
        GW -.->|"접수·빌드 요청 확인"| State
        GW -.->|"배포 ID 전송"| Queue
        Queue -.->|"실행 트리거·ID 전달"| Worker
        Worker -.->|"상태·빌드 요청 기록"| State
        GW -.->|"빌드 제출"| Task
        Task -.->|"소스 읽기"| Blob
        Worker -.->|"빌드 결과 확인"| Task
        Worker -.->|"digest 대조"| Images
        Managed -.->|"이미지 pull"| Images
        Worker -.->|"apps 연결 갱신"| Table
    end

    Browser -->|"HTTPS"| Ext
    CLI -.->|"배포 요청·상태 조회"| Ext
    CLI -.->|"SAS 직접 업로드"| Blob
    Browser <-->|"로그인 화면과 콜백"| Entra
    GW <-->|"코드 교환과 API 토큰 취득"| Entra
    GW -->|"사용자 위임 또는 관리 ID 토큰"| Api
```

- **진입점(ingress)**은 네트워크에서 요청을 받는 입구입니다. 앱 매니저가 외부 HTTPS 요청을 받고, 클라이언트 앱의 내부 진입점은 브라우저에 직접 공개하지 않습니다. `staticUpstream`에는 앱의 내부 주소(기본 `https://<app>.internal.<defaultDomain>`)를 사용합니다. 백엔드 API는 같은 ACA 환경에 있을 필요는 없지만 앱 매니저에서 그 주소에 도달할 수 있어야 합니다.
- **관리 ID**는 Azure 리소스에 접근하기 위한 서비스 신원입니다. 앱 매니저 ID에는 자기 이미지 당겨오기, Key Vault 시크릿 읽기, Table 레지스트리 읽기·쓰기 권한을 부여합니다. `managed-identity` API를 사용하면 해당 API 호출 권한도 필요합니다. 클라이언트 앱용 ID는 이미지 당겨오기 용도로 분리합니다.
- **Key Vault와 Table Storage**는 정책에 따라 사설 연결(private endpoint)과 사설 DNS를 구성할 수 있습니다. 사설 연결 추가만으로 공용 접근이 꺼지는 것은 아닙니다. 현행 Bicep의 기본값과 조직 정책을 비교한 뒤 적용합니다. [Bicep 모듈과 네트워크 참고](../infra/README.md#bicep과-릴리스-도구)
- **장애와 재시작:** Table의 앱·API 설정은 남지만 로그인 세션, 토큰 캐시, 개발 세션은 앱 매니저 메모리에만 있습니다. 현재 앱 매니저의 실행 복제본은 1개이며, 재시작이나 새 리비전 전환 후 다시 로그인·페어링해야 합니다. 공유 세션 저장소 없이 복제본을 늘리거나 앱 매니저 트래픽을 여러 리비전에 나누지 않습니다.

### 선택 경로: 개발 앱 클라우드 배포

`deployment.bicep`으로 배포용 Blob·Queue·Table, 고정 ACR Task와 Worker Job을 준비합니다. [신규 설치](app-deployment-guide.md#471-기본-개발-앱-배포-플랫폼)는 태그 왕복과 단일 작성자 운영 조건을 확인한 뒤 Gateway와 Worker에 같은 검증 결과와 예약 이름을 전달합니다. 기본 정책은 Registry의 `deploymentPolicy`입니다. Worker는 신규 앱의 [첫 배포](gateway-worker-guide.md#자동-준비-전환과-중단)에서 전용 그룹에 ACA를 준비합니다. 앱 그룹의 평상시 쓰기는 Worker만 수행합니다. ACA 세대·변경 태그와 실제 ingress는 변경 감지용이지 잠금이 아닙니다. 기존 설치는 [작업 배출·명시적 이관](gateway-worker-guide.md#기존-설치-이관)을 먼저 진행합니다. `gwctl`은 기존 Web 앱 대상 `Gateway.Management.ReadWrite` 위임 토큰을 Gateway에만 보냅니다. 관리자도 STAGE 배포에는 해당 앱의 OID 멤버여야 합니다.

`deployments`라는 이름을 **Queue와 Table이 각각 사용**합니다. Queue는 작업을 알리고 Table은 상태를 보존합니다. [배포 플랫폼 Bicep](../infra/deployment-platform.bicep)의 이벤트 규칙은 30초마다 큐를 확인하며 동시 실행은 최대 1개입니다. Job은 한 번 실행할 때 배포 ID 하나를 읽습니다.

```mermaid
sequenceDiagram
    actor C as 개발자 gwctl
    participant G as Gateway
    participant S as 비공개 Blob
    participant R as Azure Table
    participant Q as Storage Queue
    participant W as ACA Job gateway-worker
    participant A as ACR Task와 이미지 저장소
    participant P as 고정 내부 ACA

    C->>G: 배포 티켓 요청
    alt SAS 직접 업로드
        G-->>C: 배포 ID와 쓰기 전용 SAS
        C->>S: 커밋 아카이브 업로드
    else Gateway 중계
        G-->>C: SAS 없는 중계 티켓
        C->>G: 커밋 아카이브 전송
        G->>S: 전용 관리 ID로 Blob 쓰기
    end
    C->>G: 업로드 완료 요청
    G->>S: Blob ETag와 크기 확인
    G->>R: active 잠금과 queued 상태를 함께 저장
    G->>Q: 배포 ID 전송
    G-->>C: HTTP 202 접수
    W->>Q: 배포 ID 읽기
    W->>R: 현재 앱·멤버 확인, 빌드 요청 기록
    G->>R: 요청과 현재 앱·멤버·잠금 재확인
    G->>A: 고정 Task 제출
    A->>S: ETag가 일치하는 소스 읽기
    W->>A: 실행 결과와 게시 이미지 digest 대조
    W->>P: PROD 유지, 새 리비전과 STAGE 검증
    W->>R: 앱 ETag 조건으로 STAGE 기록
    C->>G: 배포 상태 조회
```

- **권한 분리:** Gateway만 고정 ACR Task에 빌드를 제출합니다. Task는 별도 관리 ID로 소스를 읽고 이미지를 게시합니다. Worker 관리 ID는 큐·Table·빌드 결과와 고정 ACA를 다루지만 Blob을 읽지 않습니다. 앱에는 이미지 pull 전용 ID만 연결합니다. 공용 그룹과 공유 ACR은 앱별 Azure 권한 격리를 제공하지 않습니다.
- **대상과 전환:** 같은 구독의 `APPS_RESOURCE_GROUP`(기본 `RESOURCE_GROUP`)에 앱 ID와 이름이 같은 내부 ACA가 있어야 합니다. Worker는 `DEPLOYMENT_APPS_RESOURCE_GROUP_ID`로 그룹을 지정합니다. 새 배포는 STAGE `/app/<앱 ID>-stage/`만 갱신합니다. 첫 관리자 승인 후 PROD `/app/<앱 ID>/`가 열리며 개발 목록은 유지됩니다. 다음 승인은 두 버전을 교환합니다. 관리자 롤백은 새 STAGE가 아닌 직전 운영본을 대상으로 합니다.
- **상태:** 앱별 `active` 잠금과 작업 체크포인트는 `deployments` Table에 남습니다. 큐에는 작업 ID만 들어갑니다. 결과가 불명확하면 `needsOperator`와 잠금을 남깁니다.
- **복구:** Gateway는 시작 시와 이후 5분마다 배포 상태를 확인합니다. `queued`부터 `linking`까지 5분 이상 정체되고 유효한 작업 임대가 없는 배포는 ID를 큐에 다시 보냅니다. Worker는 Table의 체크포인트에서 작업을 재개합니다.
- **확인 범위:** HTTP 202는 접수입니다. 배포 `succeeded` 뒤 로그인한 브라우저에서 STAGE를 확인합니다. 운영 승인은 별도입니다. [개발자 CLI 절차](gateway-management-cli.md#선택-기능-클라우드-배포) · [Worker 개발·운영](gateway-worker-guide.md)

## 5. 앱 매니저를 새로 배포하기

이 절차는 공용 진입점을 제공하는 **앱 매니저 자체**를 새로 설치하는 경우입니다. 이미 앱 매니저가 있고 클라이언트 앱만 추가한다면 이 작업을 반복하지 않습니다.

```mermaid
flowchart TD
    Target["기존 ACA 환경, ACR, 대상 구독과 권한 확인"]
    Entra["Entra Web 앱 등록<br/>공개 주소, 콜백, 관리자 역할"]
    Vault["Key Vault와 필요한 네트워크 연결 준비"]
    GID["앱 매니저 관리 ID 준비<br/>이미지 pull과 시크릿 읽기 권한"]
    Secret["Entra 시크릿을 Key Vault에 저장<br/>시크릿 URI 확인"]
    Table["Table Storage 레지스트리 준비<br/>앱 매니저 ID에 데이터 권한 부여"]
    Image["커밋된 gateway 코드로 이미지 빌드<br/>ACR에 게시하고 digest 확인"]
    AID["클라이언트 앱용<br/>이미지 pull 관리 ID 준비"]
    Deploy["Bicep what-if 확인 후 gateway.bicep 적용"]
    Verify["healthz, 로그인, 역할과 관리자 화면 확인"]
    Register["필요한 앱 또는 API만 레지스트리에 등록"]

    Target --> Entra --> Vault --> GID --> Secret --> Table --> Deploy
    Target --> Image --> Deploy
    Target --> AID --> Deploy
    Deploy --> Verify --> Register
```

1. **대상과 주소를 정합니다.** 기존 ACA 환경과 ACR, 새 앱 매니저 이름, 공개 HTTPS 주소를 정합니다. Entra의 운영 콜백(`https://<gateway-fqdn>/auth/callback`)과 앱 매니저 공개 주소(`publicOrigin`)가 일치해야 합니다. `Gateway.Admin`을 운영자에게 할당하고, 셀프서비스가 필요하면 `Gateway.Developer`도 준비합니다.
2. **이미지·권한·저장소를 준비합니다.** 게이트웨이 이미지는 커밋된 `gateway/` 트리로 빌드합니다. 이미지 태그는 구분용 이름이고 **digest**는 게시된 이미지 내용을 고정하는 값입니다. Bicep에는 digest, 앱 매니저 관리 ID, Key Vault 시크릿 URI, Table 주소, 앱 이미지 pull ID를 넘깁니다. 시크릿 값 자체를 소스나 운영 문서에 넣지 않습니다.
3. **배포와 실제 동작을 각각 확인합니다.** 운영자가 직접 Bicep을 적용하기 전에 `what-if`로 예상 변경을 확인합니다. 게이트웨이 `/healthz`는 저장소에 문제가 있어도 HTTP 200이므로 `registry: ok`와 의도한 `release`까지 봅니다. 스모크는 미로그인 경로 등을 확인하고, 실제 로그인과 관리자 화면·앱 접근은 브라우저에서도 확인합니다.

처음부터 실행하는 명령은 [Azure 배포 가이드의 최초 플랫폼 구성](app-deployment-guide.md#4-최초-플랫폼-구성)에 있습니다. 기존 앱 매니저의 이미지 업데이트는 [GitHub Actions와 Azure OIDC](app-deployment-guide.md#8-github-actions로-릴리스)로 실행할 수 있습니다.

### 새 리비전으로 전환하고 되돌리기

**리비전**은 특정 이미지와 실행 설정으로 만든 배포 버전입니다. 이미 운영 중인 인스턴스는 현재 트래픽 대상을 명시해 두고 새 리비전 준비 상태를 확인한 뒤 전환할 수 있습니다.

```mermaid
flowchart LR
    Record["현재 리비전과 트래픽 비율 기록"]
    Candidate["새 digest로 리비전 생성<br/>기존 트래픽 비율 유지"]
    Ready{"새 리비전이 준비됐는가?"}
    Keep["기존 리비전 유지"]
    Switch["새 리비전으로 트래픽 전환"]
    Check{"스모크와 브라우저 검증 성공?"}
    Done["새 버전 유지<br/>로컬 배포 기록 갱신"]
    Rollback["이전 트래픽 비율 복구 후 재확인"]

    Record --> Candidate --> Ready
    Ready -->|"아니요"| Keep
    Ready -->|"예"| Switch --> Check
    Check -->|"예"| Done
    Check -->|"아니요"| Rollback
```

`pinnedTraffic`을 비우면 준비된 최신 리비전으로 트래픽이 자동 전환됩니다. 이미 리비전을 고정한 앱에는 기존 비율 전체를 전달해야 합니다. 자세한 절차는 [앱 매니저 업데이트](app-deployment-guide.md#6-게이트웨이-업데이트)와 [리비전 고정과 롤백](../infra/README.md#리비전-고정과-롤백)을 참고하세요. 변경 이력은 Git에 포함하지 않는 로컬 [환경별 `deployments.md`](../infra/environments/README.md)에 기록합니다.

## 6. 클라이언트 앱을 개발하고 배포하기

```mermaid
flowchart TD
    Start["클라이언트 앱 준비"]
    Create["gwctl apps create<br/>새 프로젝트와 개발 앱 등록"]
    Starter["스타터 복사 또는 기존 프로젝트<br/>앱 ID, 포트, 게이트웨이 설정"]
    Register{"개발 앱을 직접 만들 권한이 있는가?"}
    Dev["/gw/dev 또는 gwctl apps add<br/>개발 앱 등록과 설정 받기"]
    Request["관리자에게 /gw/admin에서 앱 등록 요청"]
    Local["로컬 Vite에서 페어링하고 개발"]
    Verify["npm run verify로 검사, 테스트, 빌드"]
    Cloud{"고정 ACA 관리 앱인가?"}
    Job["커밋 후 gwctl apps deploy<br/>Worker가 STAGE 검증"]
    Ship["운영자가 deploy.ps1로 직접 배포<br/>ACR 빌드와 ACA 내부 앱 배포"]
    Link["배포된 내부 주소를 레지스트리 staticUpstream에 반영"]
    Open["게이트웨이 주소에서 앱 열기<br/>프로필과 필요한 API 확인"]
    Promote["관리자 검토 후 PROD 승인 또는 직접 배포 앱 승격"]

    Start -->|"프로젝트와 등록을 한 번에"| Create --> Local
    Start -->|"직접 준비"| Starter --> Register
    Register -->|"예"| Dev --> Local
    Register -->|"아니요"| Request --> Local
    Local --> Verify --> Cloud
    Cloud -->|"예"| Job --> Open
    Cloud -->|"아니요"| Ship --> Link --> Open
    Open --> Promote
```

1. **앱을 준비하고 등록합니다.** [`gwctl apps create`](gateway-management-cli.md#스타터로-새-앱-프로젝트-만들기)로 새 프로젝트와 개발 앱을 한 번에 만들 수 있습니다. 직접 준비하려면 [스타터](../apps/starter-template/README.md)를 복사하거나 기존 프로젝트를 사용하고 `gwctl apps add` 또는 `/gw/dev`에서 등록합니다. 셀프서비스 권한이 없다면 관리자에게 요청합니다. `app.config.json`의 `app`은 레지스트리 ID와 `/app/<app>/`의 기준입니다. 백엔드를 사용할 때만 카탈로그와 앱의 허용 API 목록을 설정합니다.
2. **로컬에서 개발합니다.** `npm ci`로 의존성을 설치하고 `node scripts/app-config.mjs validate`로 설정을 검증한 뒤 `npm run dev`를 실행합니다. 예를 들어 `http://localhost:5175/app/starter/`를 열어 연결을 승인합니다. 화면은 로컬 Vite에서 보되 로그인 사용자 정보와 API 요청은 게이트웨이를 거칩니다. 앱 코드에 토큰이나 시크릿을 넣지 않습니다.
3. **두 배포 경로 중 하나를 사용합니다.** `npm run verify` 후 [클라우드 배포](#선택-경로-개발-앱-클라우드-배포)에서는 앱 소스를 커밋하고 `gwctl apps deploy`를 실행합니다. 대상과 권한은 서버에서 정하고 Worker가 STAGE를 갱신합니다. [직접 배포](app-deployment-guide.md#7-새-앱-배포)에서는 Azure 권한이 있는 운영자가 `scripts/deploy.ps1`로 배포하고 `deploy.fqdn`을 확인해 `staticUpstream`을 갱신합니다.
4. **연결을 확인합니다.** 관리 앱은 `/app/<app>-stage/`, 직접 배포 앱은 `/app/<app>/`에서 정적 자산과 API를 확인한 뒤 관리자가 운영 전환을 결정합니다.

### 로컬 페어링에서 일어나는 일

```mermaid
sequenceDiagram
    actor B as 개발자 브라우저
    participant V as 로컬 Vite와 개발 플러그인
    participant G as 앱 매니저
    participant E as Entra ID
    participant A as 연결한 업무 API

    B->>V: localhost의 /app/starter/ 열기
    V-->>B: 앱 ID, 포트와 확인값을 담은 페어링 주소
    B->>G: GET /dev/pair
    opt 게이트웨이 로그인 세션이 없음
        G-->>B: Entra 로그인으로 이동
        B->>E: 회사 계정으로 로그인
        E-->>B: 앱 매니저 콜백으로 이동
        B->>G: 로그인 완료 후 페어링 화면으로 복귀
    end
    G-->>B: 앱 멤버 또는 관리자 여부와 포트 확인 후 승인 화면
    B->>G: POST /dev/pair 연결 승인
    G-->>B: localhost 콜백으로 이동할 일회용 코드 (60초)
    B->>V: GET /__gw/callback
    V->>G: POST /dev/token 코드와 원래 요청의 검증값 제출
    G-->>V: 이 앱 전용 개발 자격증명
    V-->>B: 로컬 앱 화면으로 복귀
    B->>V: /auth/me 또는 현재 앱의 API 요청
    V->>G: 서버 간 요청에만 X-Gateway-Dev-Session 헤더 추가
    opt 등록된 API 요청
        G->>A: 사용자 위임 또는 관리 ID 토큰으로 호출 (개발용 주소 우선)
        A-->>G: API 응답
    end
    G-->>V: 사용자 정보 또는 API 응답
    V-->>B: 응답
```

앱 매니저가 개발자의 PC에 직접 접속하는 것이 아닙니다. **브라우저가** 앱 매니저에서 `localhost`로 돌아가고, **Vite 플러그인이** 일회용 코드를 개발 자격증명으로 교환해 메모리에 보관합니다. 자격증명은 브라우저 앱 코드에 전달되지 않으며 프로필과 해당 앱의 API에만 사용할 수 있습니다. 마지막 사용 후 2시간 또는 발급 후 12시간에 만료됩니다. `devUpstream`이 없으면 로컬에서도 운영 API에 연결되므로 쓰기 테스트 전에 대상을 꼭 확인하세요.

일반 개발에서는 이미 배포된 앱 매니저를 사용하고 Vite만 실행합니다. 페어링은 기본적으로 `5173`~`5179`의 포트를 허용하며, 스타터는 기본 `5175`가 사용 중이면 임의의 다른 포트로 옮기지 않고 실행을 중지합니다. 앱 매니저 코드까지 수정할 때는 [로컬 앱 매니저](client-app-development-guide.md#게이트웨이를-로컬에서-실행하기)를 `http://localhost:8080`과 파일 레지스트리로 띄우고 Vite를 그쪽에 연결할 수 있습니다. 페어링 플러그인은 Vite 개발 서버에서만 실행되므로 배포된 앱에 포함되지 않습니다.

실행 명령과 문제 해결은 [클라이언트 앱 개발 가이드](client-app-development-guide.md), ACA에 올리고 주소를 연결하는 명령은 [새 앱 배포](app-deployment-guide.md#7-새-앱-배포)를 참고하세요.

## 7. 구현을 따라 읽는 순서

| 확인할 내용 | 구현과 근거 |
| --- | --- |
| URL이 어디로 전달되는가 | [`server.mjs`](../gateway/src/server.mjs)에서 세션과 접근 권한을 확인하고 [`proxy.mjs`](../gateway/src/proxy.mjs)에서 요청을 전달합니다. |
| 로그인과 접근 설정은 어디에 있는가 | [`auth.mjs`](../gateway/src/auth.mjs), [`admin.mjs`](../gateway/src/admin.mjs), [`developer.mjs`](../gateway/src/developer.mjs), [개발 앱 설계](../docs/superpowers/specs/2026-12-08-gateway-developer-apps-design.md) |
| 앱이 로컬·배포 환경에서 어떻게 실행되는가 | [Vite 설정](../apps/starter-template/vite.config.ts), [개발 플러그인](../apps/starter-template/packages/gateway-dev/README.md), [Dockerfile](../apps/starter-template/Dockerfile), [nginx 설정](../apps/starter-template/nginx.conf.template), [스타터 설계](../docs/superpowers/specs/2026-12-08-app-template-harness-design.md) |
| CLI가 어느 API로 배포를 요청하는가 | [`gateway-cli/deployment.mjs`](../gateway-cli/deployment.mjs), [`deployment-api.mjs`](../gateway/src/deployment-api.mjs), [gwctl 매뉴얼](gateway-management-cli.md) |
| 배포 상태·리비전·연결을 누가 갱신하는가 | [`deployments.mjs`](../gateway/src/deployments.mjs), [`gateway-worker/job.mjs`](../gateway-worker/job.mjs), [`gateway-worker/worker.mjs`](../gateway-worker/worker.mjs), [`deployment-platform.bicep`](../infra/deployment-platform.bicep) |
| Azure에서 무엇을 생성하거나 재사용하는가 | [`gateway.bicep`](../infra/gateway.bicep), [`app.bicep`](../infra/app.bicep), [`registry.bicep`](../infra/registry.bicep), [인프라 README](../infra/README.md) |

현재 구조는 공통 셸 `iframe`이나 Redis 공유 세션을 사용하지 않습니다. CLI용 공개 앱 등록과 별개로 관리 API의 대상은 기존 Web 앱이며 별도의 관리 API 앱 등록은 필요하지 않습니다. 실제 구현과 검토만 한 대안을 구분하려면 [단일 게이트웨이 설계의 구현 현황](../docs/research/single-gateway-bff-local-dev-design.md#구현-현황)을 참고하세요.
