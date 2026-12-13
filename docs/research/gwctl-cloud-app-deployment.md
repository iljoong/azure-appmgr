# gwctl 기반 클라우드 앱 빌드·배포 검토

검토 기간: 2026-12-12~2026-12-13.

후속 구현은 [승인된 설계 명세](../superpowers/specs/2026-12-13-gwctl-cloud-app-deployment-design.md)와 [계획·인수 조건](../superpowers/plans/2026-12-13-gwctl-cloud-app-deployment.md)을 참고하세요. 아래의 “현재”는 이 리서치 시점을 가리킵니다.

**리서치 당시 상태: 부분 구현(인프라와 운영자 검증 도구).** [선택적 `upload` 컨테이너와 Gateway 관리 ID 권한](../../infra/README.md#소스-업로드-스토리지)을 Bicep으로 구성할 수 있습니다. 2026-12-13 [Bash 검증 절차](../../manual/app-deployment-guide.md#71-blob-소스-클라우드-배포-검증)로 커밋된 소스의 Blob 업로드, ACR Task 빌드, ACA 신규 배포, Gateway 연결과 브라우저 접근을 확인했습니다. 이 문서는 승인된 설계 명세나 구현 계획이 아니며, 배포 API·`gwctl apps deploy`·작업자는 미구현입니다.

**권고:** `gwctl`은 앱 폴더를 `tar.gz`로 묶어 Gateway가 발급한 업로드 전용 SAS로 Blob에 직접 전송합니다. 전용 작업자가 큐에서 요청을 받아 **사전 등록한 ACR Task**를 실행합니다. Task는 SAS가 아니라 자체 관리 ID로 소스를 읽어 빌드하며, 작업자는 결과 이미지 digest로 ACA를 배포합니다. 이 방식은 Azure 권한이 없는 개발자에게 적합하지만, 개발자 PC의 Blob 업로드 네트워크 경로가 먼저 검증되어야 합니다. 게이트웨이 컨테이너에는 Azure CLI를 추가하지 않습니다.

## 1. 목표와 현재 동작

사용자가 제시한 목표:

- 앱의 컨테이너 빌드와 ACA 배포를 요청하는 REST API를 제공합니다.
- `gwctl apps deploy` 같은 명령을 배포 API에 연결합니다.
- 기존 `azure-deploy` 스킬의 로컬 배포 제어를 클라우드 실행으로 전환합니다.
- 앱 개발자에게 Azure 구독이나 Azure RBAC 권한을 요구하지 않습니다.

현재 동작과의 차이:

| 구분 | 현재 | 검토 방향 |
| --- | --- | --- |
| 개발자 인증 | gwctl의 Entra 사용자 로그인과 Gateway 역할·멤버십 | 기존 인증 재사용, 서버에서 배포 권한 추가 확인 |
| 빌드 | 로컬 스크립트가 `az acr build`를 호출해 ACR에서 원격 빌드 | `gwctl`이 Blob에 `tar.gz`를 올리고 플랫폼이 ACR Task 실행 |
| 배포 제어 | 개발자 PC의 Azure CLI·스크립트 | 클라우드의 전용 배포 worker |
| Azure 권한 | 로컬 배포 실행자에게 필요 | 플랫폼의 관리 ID가 보유 |
| Gateway 연결 | 배포 후 gwctl로 `staticUpstream` 수정 | 서버가 배포 검증 후 연결 반영 |

**현재도 빌드 자체는 클라우드에서 실행됩니다.** 핵심 변경은 빌드의 원격화가 아니라 소스 전송과 빌드·배포 제어를 개발자 PC에서 플랫폼으로 이전하는 것입니다.

개발자가 Azure 구독·RBAC 권한을 갖지 않아도 된다는 뜻이지, 인증 없이 배포한다는 뜻은 아닙니다. Gateway 로그인과 앱 단위 배포 인가는 필요하고, 플랫폼 운영자는 Azure 리소스·권한·비용을 관리해야 합니다.

### Blob 소스 빌드 PoC의 검증 범위

별도 검증 기록 `acr-build-blob-source-context.md`(2026-12-12)의 PoC와 2026-12-13 운영자 Bash 검증 결과를 구분합니다.

| 구간 | 검증 결과 |
| --- | --- |
| 소스 업로드 | 운영자 Bash로 Git `HEAD`를 패키징해 Azure CLI의 Entra 로그인으로 업로드 확인. 별도 수동 SAS `PUT` 보고와 달리 Gateway의 SAS 발급과 `gwctl` 연동은 미검증 |
| SAS URL을 `az acr build`에 직접 전달 | CLI의 사전 검사와 ACR 에이전트의 소스 다운로드는 별개. SAS로 사전 검사를 통과해도 검증 환경의 네트워크 정책에서 에이전트 다운로드 실패 |
| 사전 등록한 다단계 ACR Task | Task 관리 ID의 OAuth Blob 다운로드, 파라미터 전달, 압축 해제·Docker 빌드·push, 실행 상태·로그 조회 성공 |
| ACA 배포·Gateway 연결 | Bash에서 실행별 이미지 digest로 신규 내부 ACA 앱을 배포하고, 개발 앱을 Gateway에 연결한 뒤 인증된 브라우저에서 앱 화면과 JS·CSS 응답 확인 |

직접 URL 빌드 실패는 해당 환경의 결과이지 모든 원격 tarball 빌드에 대한 결론은 아닙니다. 레지스트리 자체에 관리 ID를 연결한다고 직접 URL 다운로더가 그 ID를 쓰지는 않습니다. Task 단계가 명시적으로 관리 ID를 사용해 Blob을 다운로드하는 검증된 경로를 채택하고, OAuth를 허용한 정확한 NSP 규칙은 당시 진단 로그가 없어 단정하지 않습니다([ACR 빌드 컨텍스트][acr-context], [ACR Task 관리 ID][acr-task-mi]).

### 첫 번째 확인 사항: 개발자 PC의 Blob 접근

**SAS는 데이터 접근 권한이지 방화벽 통과 권한이 아닙니다.** NSP 내부의 공용 경로와 구독 기반 인바운드 규칙은 SAS 인증을 지원하지 않습니다. User delegation SAS도 SAS이므로, Task의 OAuth 다운로드가 성공한 규칙을 개발자 업로드에 그대로 적용할 수 없습니다([NSP 접근 규칙][nsp-rules]).

개발자 PC에서 승인된 IP 기반 인바운드 경로 또는 VPN·사내망과 Private Endpoint를 통한 경로를 실제로 검증합니다. Private Endpoint 트래픽은 NSP 규칙의 적용 대상이 아니지만 네트워크 연결과 DNS 구성이 필요합니다. 두 경로 모두 허용되지 않으면 Storage 정책을 느슨하게 바꾸기보다, 개발자의 Gateway 인증을 확인하고 사설 Blob에 관리 ID로 스트리밍하는 별도 업로드 서비스를 검토합니다([Storage NSP][storage-nsp]).

## 2. Azure 호출 방식: CLI와 SDK·REST 비교

`gwctl`이 호출하는 **Gateway 배포 REST API**와 작업자가 호출하는 **Azure 관리 API**는 다른 인터페이스입니다. 앞쪽은 사용자 위임 인증을 사용하고, 뒤쪽은 전용 관리 ID로 Azure SDK나 REST를 사용합니다.

| 항목 | 컨테이너에서 Azure CLI 실행 | Azure Identity + SDK·REST |
| --- | --- | --- |
| 인증 | `az login --identity`와 CLI 설정 경로 관리 | 프로세스에서 관리 ID 자격 증명을 사용하므로 별도 `az login` 불필요 |
| 운영 | CLI·확장 버전, 별도 프로세스, 종료 코드·출력·시간 제한 관리 | 필요한 SDK 패키지만 추가하고 구조화된 응답과 오류 처리 |
| Azure 장기 작업 | 명령이 일부 API 세부 동작을 대신 처리 | SDK가 지원하는 작업은 폴링 기능 사용, 직접 REST는 호출자가 처리 |
| 적합한 위치 | 운영자 명령, 기존 CI/CD, 격리된 일회성 작업 | 서비스의 반복적인 Azure 호출과 배포 작업자의 상태 추적 |

현재 [`gateway/index.mjs`](../../gateway/index.mjs#L36-L40)는 `DefaultAzureCredential`을 Table과 관리 ID API에 공유하고, [`auth.mjs`](../../gateway/src/auth.mjs#L107-L116)는 `credential.getToken(scopes)`로 토큰을 얻습니다. 이 경로는 유지합니다. [`Dockerfile`](../../gateway/Dockerfile)은 `node:24-bookworm-slim`과 비루트 `node` 사용자를 쓰며 CLI를 설치하지 않습니다. 반면 [GitHub 배포 워크플로](../../.github/workflows/deploy.yml)와 [릴리스 스크립트](../../infra/release.mjs#L107-L116)는 배포 계층에서 GitHub OIDC와 Azure CLI를 사용합니다.

### SDK·REST 구현 시 유의점

- 운영에서 인증 경로를 확정하려면 명시적 `ManagedIdentityCredential`을 고려합니다. 기존 Gateway 자격 증명을 변경한다는 뜻은 아닙니다([JavaScript 인증 모범 사례][identity-practices]).
- ARM 호출의 SDK scope는 `https://management.azure.com/.default`입니다. ACA 로컬 토큰 엔드포인트를 직접 호출한다면 `resource=https://management.azure.com/`을 사용합니다. Table·OpenAI 등은 해당 서비스의 토큰 대상을 사용하며, 로컬 엔드포인트 직접 구현보다 Azure Identity 사용을 권고합니다([ACA 관리 ID][aca-mi], [Azure Identity][identity-reference]).
- 자격 증명과 서비스 클라이언트를 재사용하고 토큰을 영구 저장하지 않습니다. 지원하는 서비스 SDK에는 인증 정책·재시도·장기 작업 폴러가 있습니다. 직접 REST를 쓰면 인증 헤더, API 버전, 시간 제한, 페이지 처리, `Retry-After`, 재시도와 멱등성, 비동기 작업의 최종 상태 확인을 호출 코드에서 처리합니다([인증 모범 사례][identity-practices], [SDK 폴러][sdk-poller], [ARM 비동기 작업][arm-async]).

### Azure CLI를 예외적으로 사용한다면

[CLI 공식 문서][cli-login]에서 시스템 할당 관리 ID는 `az login --identity`, 사용자 할당 관리 ID는 `az login --identity --client-id <client-id>`로 선택합니다. 현재 [Gateway 템플릿](../../infra/gateway.bicep)은 사용자 할당 ID만 연결하고 SDK용 `AZURE_CLIENT_ID`를 주입합니다. CLI가 이 값을 자동 사용한다고 가정하지 말고 ID를 명시해야 합니다.

ACA는 VM의 IMDS 주소가 아니라 `IDENTITY_ENDPOINT`와 `IDENTITY_HEADER`를 사용하는 로컬 토큰 서비스를 제공합니다([ACA 관리 ID][aca-mi]). 검토한 [Azure CLI][cli-source]와 [MSAL][msal-source]의 개발 소스에는 이 환경변수를 사용하는 App Service형 경로가 있지만, 특정 CLI 버전이 ACA에서 동작한다는 공식 보장이나 실행 결과는 확인하지 않았습니다.

CLI가 꼭 필요한 경우 빌드 시 CLI와 확장 버전을 고정하고, 비루트 사용자가 쓸 수 있는 설정 경로를 준비한 뒤 같은 ACA 환경에서 관리 ID 로그인과 대상 명령을 검증합니다. 사용자 입력으로 셸 명령을 조합하지 않으며 실행 인자와 시간·출력을 제한합니다([Linux 설치][cli-install], [확장 관리][cli-extensions], [CLI 설정][cli-config]). 비교는 운영 부담을 기준으로 하며 이미지 크기·지연·메모리 차이는 측정하지 않았습니다.

PoC에서 사용한 `az login --identity`는 **ACR Task 다운로드 단계 안에서** 실행한 것으로, `gwctl`이나 Gateway ACA 컨테이너에 Azure CLI가 필요하다는 뜻은 아닙니다.

## 3. 요청 접수와 배포 실행 분리

권고 흐름:

```text
gwctl: 앱 폴더 검증·tar.gz 생성
  -> Gateway 배포 API: 인증·인가, 배포 ID와 Blob 업로드 SAS 발급
  -> gwctl이 Blob으로 직접 업로드
  -> Gateway: 업로드 완료 확인, 소스 고정, 작업 접수
  -> 외부 영속 큐 -> 전용 배포 worker -> 사전 등록한 ACR Task 실행
  -> ACR Task: 자체 관리 ID로 소스 다운로드, 빌드·push
  -> worker: 이미지 digest 확인, ACA 배포·검증, Gateway 연결 반영
```

| 구성 | 책임 |
| --- | --- |
| gwctl | 로컬 앱 폴더 패키징, Blob 직접 업로드, 완료 요청, 배포 상태 조회 |
| ikgateway | 사용자 인증, 앱 멤버십·배포 권한 확인, 업로드 SAS 발급, 완료 검증과 접수, 상태·로그 조회 |
| 외부 큐 | Gateway·worker 재시작과 독립적인 작업 전달 |
| 전용 배포 worker | 제한된 관리 ID로 ACR Task 실행·상태 조회, ACA 배포·복구 |
| ACR Task | 자체 관리 ID로 승인된 소스를 읽고 고정된 빌드 정의로 이미지 생성·push |
| 영속 저장소 | 배포 ID, 앱·요청자, 확정 소스 식별자, 단계·결과, 원격 작업 ID, 로그 위치 등 |

**초기 후보는 Azure Storage Queue + [이벤트 기반 ACA Job][aca-jobs]입니다.** 기존 Gateway와 같은 ACA 환경에 배치하되, 앱과 Job 실행 환경 및 관리 ID를 분리하는 것을 권고합니다. 별도 구독이나 별도 ACA 환경까지 반드시 필요한 것은 아닙니다. 지속 실행 worker나 Service Bus는 처리량·순서·실패 관리 요구에 따라 검토합니다. 구체적인 권한과 큐 연동은 구현 전 검증이 필요합니다.

현재 Gateway 템플릿은 CPU 0.25, 메모리 0.5Gi, replica 1이고 세션은 프로세스 메모리에 있습니다. 같은 프로세스의 백그라운드 함수나 sidecar에 배포를 맡기면 장애·자원 경합·재시작이 웹 로그인과 API 중계에 영향을 줄 수 있습니다. 배포용 Azure 관리 권한도 Gateway에 집중됩니다.

따라서 Gateway에는 짧은 제어 API만 두고, 오래 걸리는 빌드·배포 실행은 분리합니다. worker도 직접 컨테이너 빌드 환경을 호스팅하기보다 ACR 원격 빌드와 ACA 배포를 조율하는 역할을 우선 검토합니다.

### 업로드 세션 생성과 배포 접수를 분리

1. **업로드 발급.** 앱 ID와 로컬 `app.config.json`이 일치하는지 확인하고 `tar.gz`를 생성합니다. Gateway는 개발 앱의 배포 권한을 확인한 뒤, 서버가 정한 배포 ID의 단일 Blob에 짧은 HTTPS user delegation SAS를 발급합니다. 발급 ID에는 계정 범위의 위임 키 생성 권한과 대상 컨테이너의 필요한 데이터 권한을 부여합니다. SAS는 CLI의 업로드에만 사용하고 상태·로그·큐·ACR에 남기지 않습니다([위임 SAS][delegation-sas]).
2. **완료 접수.** 업로드 자체로 빌드를 시작하지 않습니다. 완료 API에서 앱 권한을 다시 확인하고, 서버가 미리 지정한 Blob의 존재·크기·ETag를 확인합니다. MVP는 크기를 제한한 단일 `Put Blob`과 생성 전용(`c`) SAS로 시작합니다. `w`가 필요한 업로드 방식을 도입하면, 검증한 버전 ID를 고정하거나 Task의 다운로드에 검증된 ETag의 `If-Match`를 적용해 업로드 완료 후 바뀐 바이트를 빌드하지 않습니다. 사용자가 보낸 임의 Blob URL을 신뢰하지 않습니다([Put Blob 권한][put-blob], [Blob 버전 관리][blob-versions], [조건부 헤더][blob-conditions]).
3. **빌드 인계.** 큐에는 배포 ID만 전달하고 작업자가 저장소에서 확정 소스를 조회합니다. Task에 넘기는 소스 경로와 이미지 저장소 이름은 서버가 생성하며, 다운로드는 Task의 관리 ID로 수행합니다. 결과 이미지는 `latest`가 아니라 ACR 실행별 태그와 digest를 기록합니다.

Archive 정책은 `.dockerignore`와 별개입니다. 로컬 비밀 파일·`.git`·캐시·빌드 결과는 업로드 전에 제외하고, 미커밋 파일 포함 여부를 명확히 합니다. 서버 측 압축 해제에서도 안전한 경로·파일 유형과 압축 전후 크기·파일 수 제한을 검사합니다. `git archive HEAD`는 재현 가능한 선택지이지만 작업 트리 변경을 포함하지 않으며, 추적 중인 비밀 파일을 자동 제외하지는 않습니다.

### ACR Task 실행과 결과 판정

작업자는 사전 생성한 Task의 이름과 서버가 정한 파라미터만 `scheduleRun`에 전달합니다. 예를 들어 안정 버전 `2019-04-01`의 `TaskRunRequest`는 `taskName`과 `values`로 호출합니다. API 버전에 따라 요청 형식이 다르므로 선택한 버전으로 PoC와 같은 Task 실행을 확인합니다. 등록과 빌드 성공은 별개이며, 반환된 `runId`를 저장하고 Run의 `properties.status == Succeeded` 및 해당 실행의 출력 이미지 digest를 확인한 뒤 ACA 배포로 넘어갑니다([Schedule Run][acr-schedule], [Run 조회][acr-run]).

`scheduleRun`은 레지스트리 수준의 실행 API이고 다른 실행 유형도 받습니다. 이 권한을 Gateway나 개발자에게 부여하지 않고 작업자 코드에서 Task·입력·출력을 제한합니다. 이미지 push·pull 권한은 레지스트리의 RBAC/ABAC 모드에 맞게 별도 부여하고, ABAC 모드에서는 Task의 저장소 접근 권한을 명시적으로 확인합니다([ACR 역할][acr-roles], [ACR ABAC][acr-abac]).

## 4. 장시간 작업과 gwctl 계약

**CLI가 완료까지 기다리는 것은 적절하지만, HTTP 연결이나 CLI 프로세스가 살아 있어야 배포가 유지되는 구조는 부적절합니다.**

제안 명령:

```text
gwctl apps deploy <app>              # 접수 후 완료까지 진행 표시
gwctl apps deploy <app> --no-wait    # 접수 후 deploymentId 반환
gwctl deployments status <id>        # 현재 상태 조회
gwctl deployments logs <id>          # 로그 조회
gwctl deployments wait <id>          # 재접속해 완료까지 대기
```

- 소스 업로드·완료 확인 후 배포 접수는 짧은 요청으로 처리하고 `202 Accepted`와 `deploymentId`를 반환합니다. `--no-wait`도 아카이브 생성·업로드·접수까지는 수행하며, 이후 빌드·배포만 기다리지 않습니다. API 경로는 미정입니다.
- 앞의 두 명령은 같은 배포를 생성하며, 접수 후 기다리는지만 다릅니다.
- 접수되면 대기 중에도 배포 ID를 즉시 출력합니다. 후속 명령으로 다른 CLI 프로세스에서도 상태를 확인할 수 있어야 합니다.
- `Ctrl+C`, CLI 종료, 네트워크 단절은 대기만 끝냅니다. 취소는 별도의 명시적 서버 동작으로 설계합니다.
- CLI 대기 timeout이나 재인증 필요를 서버 배포 실패로 표시하지 않습니다. 서버 작업의 실행 제한과 CLI 대기 제한은 구분합니다.
- 사람이 사용하는 터미널은 기본 대기, 실행 시간 제한이 있는 AI 도구·자동화는 `--no-wait` 사용을 권고합니다. 최종 기본값은 미확정입니다.
- JSON 결과와 사람이 읽는 진행 출력을 구분하고, 접수 성공과 최종 배포 성공의 의미를 구분해야 합니다. 종료 코드 규약은 미정입니다.

현재 [gwctl HTTP 클라이언트](../../gateway-cli/client.mjs)는 요청별 30초 timeout을 사용합니다. 이를 배포 전체 시간만큼 늘리는 대신, 짧은 접수·조회 요청과 CLI 대기 루프를 추가하는 방향입니다. 현재 gwctl에는 위 배포 명령이 없습니다.

현재 [gwctl 인증](../../gateway-cli/auth.mjs)은 요청별 `acquireTokenSilent`를 사용하고, 재인증이 필요하면 사용자에게 로그인을 안내합니다. 이 흐름을 활용하되, 재인증 중에도 서버 배포는 계속되고 이후 같은 ID로 조회할 수 있어야 합니다. 기존 쓰기 전 동일 계정 조회 규칙도 새 배포 흐름에 맞춰 유지해야 합니다.

## 5. 폴링과 작업 복구

| 구간 | 권고 |
| --- | --- |
| worker -> ACR·ACA | 원격 작업 상태를 확인하고 영속 상태에 기록 |
| gwctl -> Gateway | 저장된 배포 상태 조회. 조회마다 Azure API를 호출하지 않음 |
| 로그 조회 | 커서로 추가분만 조회 |

CLI 관찰자 수와 Azure 상태 조회 횟수를 분리합니다. 초기에는 수 초~수십 초 간격의 폴링을 후보로 하고 서버가 권장 간격을 안내하도록 검토합니다. 실제 간격은 측정·운영 요구에 따라 정하며, SSE·WebSocket은 초기 필수가 아닙니다.

필요한 작업 수명주기와 실패 처리:

- 업로드 대기 -> 빌드 대기 -> 빌드 -> 배포 -> 검증 -> 연결 반영 -> 성공처럼 단계를 구분합니다. 빌드 완료나 ARM의 요청 접수만으로 성공 처리하지 않습니다.
- 완료 API는 동일 배포 ID의 반복 요청을 같은 작업으로 처리합니다. 작업 기록과 큐 등록 사이에 실패해도 접수된 요청이 유실되지 않도록 재등록할 수 있어야 합니다.
- 앱별 동시 배포를 제한하고, 중복 전달·worker 재시작에도 안전하게 처리합니다.
- 원격 빌드·배포 ID를 저장하고 재시작 시 기존 원격 작업을 확인합니다. 접수 응답이 유실되어 외부 실행 여부가 불명확하면 기존 실행을 대조하기 전 새 작업을 만들지 않습니다.
- 큐 메시지의 잠금·가시성 유지, 재전달, 실패 재처리 정책을 설계합니다.
- 단계별 실행 제한·최종 실패를 영속 기록하고, 비용·동시 실행 한도를 둡니다.
- 이미지 digest를 고정하고 새 리비전의 준비 상태와 앱 동작을 확인한 뒤 필요한 경우 `staticUpstream`을 반영합니다. 현재 [스타터 Bicep](../../apps/starter-template/.github/skills/azure-deploy/assets/app.bicep)은 `pinnedTraffic`이 비어 있으면 준비된 최신 리비전으로 자동 전환하므로, 기존 앱은 이전 트래픽을 명시적으로 고정하고 후보를 확인한 후 전환합니다. FQDN이 그대로면 연결을 다시 쓰지 않으며, 레지스트리 ETag 충돌과 리비전 트래픽·Gateway 연결 복구를 함께 설계합니다([ACA 리비전][aca-revisions]).

## 6. 권한과 실행 경계

**사용자 위임과 관리 ID 권한을 분리합니다.** Gateway 역할은 Azure RBAC로 변환되지 않으며, 같은 관리 ID라면 CLI와 REST의 권한은 같습니다. 현재 ACR pull·Key Vault secret 읽기·Table 데이터 권한과 [`registry-upload.bicep`](../../infra/registry-upload.bicep)의 선택적 Blob 데이터 권한은 ACA 리소스 변경 권한이 아닙니다. Azure 관리 작업과 서비스 데이터 접근에 필요한 역할을 각각 최소 범위로 부여해야 합니다([ACA 관리 ID][aca-mi], [Table 데이터 역할][table-rbac]).

**소스를 빌드하는 것은 제출된 코드를 실행하는 일입니다.** 단순히 배포 스크립트의 실행 위치만 서버로 바꾸는 것으로는 충분하지 않습니다.

- 빌드 환경에 Gateway·배포 worker의 관리 ID나 비밀을 노출하지 않습니다. Task 다운로드 자격 증명과 CLI 캐시도 빌드 컨텍스트에 넣지 않습니다. 고정 Dockerfile을 써도 제출된 `package.json`의 스크립트와 의존성이 실행되므로, 빌드 계정의 권한·네트워크와 작업 간 격리를 별도로 검증해야 합니다.
- ACR Task의 Blob 읽기 ID와 ACA 이미지 pull ID를 분리합니다. PoC는 Blob Data Contributor를 썼지만 Task에는 승인된 빌드 입력에 대한 읽기 권한만 부여하는 것을 권고합니다. 작업자는 사전 등록 Task 실행·조회와 지정된 ACA 대상 배포에 필요한 권한만 가집니다. 정적 앱의 pull ID는 컨테이너 코드에서 사용할 필요가 없으므로 `identitySettings.lifecycle: None` 적용을 검토합니다([ACA 관리 ID 가용성][aca-mi-availability]).
- 개발자가 임의 Bicep이나 관리 명령을 실행하도록 하지 않고, 서버가 관리하는 배포 템플릿을 사용합니다.
- 앱 소속·배포 권한을 서버에서 확인하고, 구독·리소스 그룹·Container App·관리 ID·upstream을 클라이언트 입력만으로 결정하지 않습니다.
- Gateway는 요청 접수·조회에 필요한 권한, worker는 승인된 범위의 빌드·배포 권한을 갖도록 분리합니다. 작업자가 실행하는 앱에 worker의 ID를 그대로 부여하지 않습니다.
- Job 실행 권한도 해당 Job의 ID와 비밀 사용으로 이어질 수 있습니다. 호출 권한과 실행 인자를 제한하고, 호출자가 Job의 명령·ID·인프라 설정을 임의로 바꾸지 못하게 해야 합니다([ACA Jobs][aca-jobs]).
- 소스 업로드에서 비밀 파일 제외, 크기 제한, 보관·삭제와 빌드 로그의 비밀 노출 방지를 설계해야 합니다.
- 개발 앱 배포와 운영 승격은 별개로 유지합니다. 작업 접수 후 앱이 승격·삭제되거나 배포 매핑이 바뀌면 기존 요청으로 대상을 덮어쓰지 않도록 배포 직전에 다시 확인합니다.

## 7. MVP 권고와 미결정 사항

MVP 권고 범위는 **현재 스타터 형태의 정적 SPA + 소스 업로드 + 서버 관리 빌드·배포 템플릿 + 개발 앱만 배포**입니다. 임의 Dockerfile, 백엔드 서비스, 사용자 지정 인프라, 운영 자동 승격은 뒤로 미루는 방향을 권고합니다.

기존 `azure-deploy` 스킬은 로컬 Azure 로그인·배포 스크립트 실행 대신 프로젝트 검증 후 `gwctl apps deploy`를 호출하고 결과를 안내하는 역할로 단순화합니다. 개발자가 실행한 검증을 서버의 신뢰·인가 경계로 간주해서는 안 됩니다.

첫 검증은 실제 개발자 네트워크에서 Azure 권한 없는 사용자로 SAS 업로드를 확인하는 것입니다. 그다음 테스트 앱 하나로 업로드 완료 → Task 실행 → digest 배포 → Gateway 접속을 잇고, 실패한 후보 리비전이 기존 정상 트래픽을 바꾸지 않는지 확인합니다. 운영 확대 전에는 중복 완료 요청, 업로드 후 덮어쓰기 방지, 작업 재시작 후 이어받기, 다른 앱의 배포·로그 접근 차단을 확인합니다.

후속 설계에서 결정할 사항:

- 개발자 SAS 네트워크 경로, 크기·보존 한도와 허용 프로젝트 계약.
- 큐·Job의 최종 선택, worker 복구와 재처리 방식.
- 배포 API 경로, 배포 권한과 기존 위임 scope의 관계.
- 상태·로그 저장소, 보관 기간, 조회 인가와 비용 한도.
- CLI 기본 대기 여부, 출력·종료 코드, timeout·취소 의미.
- 이미지·revision 검증, 앱별 동시성, 레지스트리 ETag와 롤백 정책.

## 8. 관련 문서와 출처

- [Gateway README](../../gateway/README.md): 인증, 관리 ID API, 단일 replica와 메모리 세션 제약.
- [gwctl 매뉴얼](../../manual/gateway-management-cli.md): 사용자 위임 인증, 역할·멤버십, 현재 명령 범위.
- [현재 배포 스킬](../../apps/starter-template/.github/skills/azure-deploy/SKILL.md): 로컬 제어와 ACR 원격 빌드, 배포 후 연결·검증.

이 문서는 후속 설계의 입력 자료입니다. 구현 시에는 당시 코드와 공식 서비스 제약을 다시 확인하고, 확정 설계·구현 상태를 문서 인덱스에 반영해야 합니다.

[aca-mi]: https://learn.microsoft.com/en-us/azure/container-apps/managed-identity
[cli-login]: https://learn.microsoft.com/en-us/cli/azure/authenticate-azure-cli-managed-identity
[cli-source]: https://github.com/Azure/azure-cli/blob/dev/src/azure-cli-core/azure/cli/core/_profile.py
[msal-source]: https://github.com/AzureAD/microsoft-authentication-library-for-python/blob/dev/msal/managed_identity.py
[identity-practices]: https://learn.microsoft.com/en-us/azure/developer/javascript/sdk/authentication/best-practices
[identity-reference]: https://learn.microsoft.com/en-us/javascript/api/overview/azure/identity-readme
[sdk-poller]: https://learn.microsoft.com/en-us/javascript/api/@azure/arm-resources/simplepollerlike
[arm-async]: https://learn.microsoft.com/en-us/azure/azure-resource-manager/management/async-operations
[cli-install]: https://learn.microsoft.com/en-us/cli/azure/install-azure-cli-linux
[cli-extensions]: https://learn.microsoft.com/en-us/cli/azure/azure-cli-extensions-overview
[cli-config]: https://learn.microsoft.com/en-us/cli/azure/azure-cli-configuration
[table-rbac]: https://learn.microsoft.com/en-us/azure/storage/tables/assign-azure-role-data-access
[aca-jobs]: https://learn.microsoft.com/en-us/azure/container-apps/jobs
[aca-mi-availability]: https://learn.microsoft.com/en-us/azure/container-apps/managed-identity#control-managed-identity-availability
[aca-revisions]: https://learn.microsoft.com/en-us/azure/container-apps/revisions
[acr-context]: https://learn.microsoft.com/en-us/azure/container-registry/container-registry-tasks-overview#context-locations
[acr-task-mi]: https://learn.microsoft.com/en-us/azure/container-registry/container-registry-tasks-authentication-managed-identity
[nsp-rules]: https://learn.microsoft.com/en-us/azure/private-link/network-security-perimeter-concepts#supported-access-rule-types
[storage-nsp]: https://learn.microsoft.com/en-us/azure/storage/common/storage-network-security-perimeter
[delegation-sas]: https://learn.microsoft.com/en-us/rest/api/storageservices/create-user-delegation-sas
[put-blob]: https://learn.microsoft.com/en-us/rest/api/storageservices/put-blob#authorization
[blob-versions]: https://learn.microsoft.com/en-us/azure/storage/blobs/versioning-overview
[blob-conditions]: https://learn.microsoft.com/en-us/rest/api/storageservices/specifying-conditional-headers-for-blob-service-operations
[acr-schedule]: https://learn.microsoft.com/en-us/rest/api/container-registry-tasks/registries/schedule-run?view=rest-container-registry-tasks-2019-04-01
[acr-run]: https://learn.microsoft.com/en-us/rest/api/container-registry-tasks/runs/get?view=rest-container-registry-tasks-2019-04-01
[acr-roles]: https://learn.microsoft.com/en-us/azure/container-registry/container-registry-rbac-built-in-roles-overview
[acr-abac]: https://learn.microsoft.com/en-us/azure/container-registry/container-registry-rbac-abac-repository-permissions
