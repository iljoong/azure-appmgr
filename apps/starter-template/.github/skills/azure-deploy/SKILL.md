---
name: azure-deploy
description: 앱을 Azure Container Apps에 배포하고 게이트웨이에 연결할 때 사용합니다. Use when deploying to Azure, running deploy.ps1, 배포, Azure 배포, staticUpstream 갱신.
---

# azure-deploy

`.github\skills\azure-deploy\scripts\deploy.ps1`이 `az acr build` → 이미지 digest → 이 스킬의 [assets/app.bicep](assets/app.bicep) 배포 → FQDN을 `app.config.json`의 `deploy.fqdn`에 기록합니다. ACR 저장소 이름 = 앱 이름 = Container App 이름입니다. 배포 스크립트와 Bicep은 로컬 배포 도구가 읽으므로 이미지 빌드 컨텍스트에 포함할 필요가 없습니다. 공통 설정 도구 `scripts\app-config.mjs`는 저장소 루트 기준 경로를 유지합니다. 아래 명령은 저장소 루트에서 실행합니다.

## 플랫폼 배포가 활성화된 개발 앱

운영자가 Gateway의 클라우드 배포 기능을 활성화한 경우 이 경로를 우선합니다. Azure 구독·`az login`·`deploy.ps1`은 필요하지 않습니다. 앱 폴더에서 `npm run verify` 후 배포할 변경을 커밋하고 `gwctl apps deploy <app>`으로 접수합니다. 자동화에서는 `gwctl apps deploy <app> --no-wait`로 받은 ID를 보관하고 `gwctl deployments wait <id>`로 최종 결과를 확인합니다. 접수 성공은 배포 성공이 아닙니다. Gateway가 연결을 관리하므로 아래의 수동 `staticUpstream` 변경을 이어서 실행하지 않습니다. 기능 미활성·권한 오류를 로컬 Azure 배포로 자동 우회하지 않습니다.

## 운영자 로컬 배포 절차

게이트웨이 연결만 갱신하는 요청이면 1~2번에서 앱·주소 및 로그인·구독·gwctl 접근에 필요한 항목만 확인합니다. 기존 Container App이 정상 실행 중이고 `deploy.fqdn`이 실제 FQDN과 일치하면 3~4번을 건너뛰고 5번부터 진행합니다. 이미지 빌드와 Azure 재배포를 반복하지 않습니다. 스킬 수정·검토 요청만으로 실제 배포나 레지스트리 변경을 실행하지 않습니다.

1. `node scripts/app-config.mjs get deploy`로 배포 설정을 한 번에 확인하고, **비어 있는 필수 값만** 한국어로 묻습니다. 이미 값이 있으면 묻지 않고 "`app.config.json`의 `deploy`를 직접 수정해도 됩니다."라고 안내합니다.
   - `resourceGroup`: "배포할 리소스 그룹 이름은?"
   - `environmentName`: "Container Apps 환경 이름은?"
   - `registryName`: "ACR(레지스트리) 이름은?"
   - `pullIdentityId`: "이미지 pull용 관리 ID 이름(또는 리소스 ID)은?"
   - `pullIdentityResourceGroup`(선택, 비우면 `resourceGroup`), `workloadProfileName`(선택, 비워도 됨)
   - 입력받은 값을 `node scripts/app-config.mjs set deploy.<key> <value>`로 저장합니다. 리소스 이름은 secret이 아니므로 저장해도 됩니다. `deploy.fqdn`은 스크립트가 쓰므로 묻지 않습니다.
2. `az account show --query "{name:name,id:id,state:state}" -o json`으로 로그인과 구독을 확인합니다. 실패하면 "`az login`으로 로그인해 주세요."라고 안내하고 중단합니다. 구독이 맞는지 사용자에게 확인하되, 현재 작업에서 이미 확인받은 구독이 그대로라면 다시 묻지 않습니다.
   - 빌드 전에 `gwctl apps set --help`로 CLI 설치와 `--no-confirm` 지원 여부를 확인합니다. `gwctl apps show <app>`으로 대상 개발 앱에 접근할 수 있는지도 확인하되, 출력은 앱 ID와 `staticUpstream` 등 필요한 필드로 제한합니다.
   - 실제 연결 변경에는 gwctl 설정의 `allowApply: true`가 필요합니다. 설정 파일 전체나 인증 정보를 출력하거나, 이 제한을 임의로 해제하지 않습니다. CLI 미설치·옵션 미지원이면 5번의 대체 절차를 안내합니다.
3. `npm run verify`가 통과하는지 확인합니다. 현재 작업에서 같은 소스·의존성·빌드 설정으로 이미 통과했다면 변경이 없는 한 반복하지 않습니다. 실패하면 배포를 중단하고 원인을 확인합니다.
4. 배포합니다.
   ```powershell
   pwsh .github\skills\azure-deploy\scripts\deploy.ps1
   ```
   선택 인자: `-Tag <tag>`(이미지 태그), `-Force`. 끝에 `Deployed: https://<fqdn>`이 출력되고 `deploy.fqdn`이 저장됩니다. 게이트웨이에 연결하기 전에 Azure의 `provisioningState`가 `Succeeded`, `runningStatus`가 `Running`이고 최신 revision이 준비됐는지 확인합니다.
5. 개발 앱의 게이트웨이 연결을 미리 확인한 뒤, 승인 입력 없이 직접 반영합니다. `<app>`은 `app.config.json`의 `app`, `<fqdn>`은 저장된 `deploy.fqdn`을 사용합니다.
   ```powershell
   gwctl apps set <app> --static-upstream https://<fqdn> --dry-run
   gwctl apps set <app> --static-upstream https://<fqdn> --no-confirm
   ```
   - 미리보기가 성공하고 대상 앱·주소가 맞을 때만 두 번째 명령을 실행합니다. `--dry-run`은 쓰기 권한이나 서버 검증의 성공을 보장하지 않습니다.
   - 실제 반영 명령에는 `--dry-run`을 함께 넣지 않습니다. 함께 쓰면 `--no-confirm`이 있어도 미리보기만 합니다. 별도 채팅 승인이나 사용자 터미널의 앱 ID 입력을 요구하지 않습니다.
   - `staticUpstream`만 지정하여 다른 필드는 유지합니다. 이미 같은 주소라면 변경하지 않습니다.
   - `allowApply` 제한·인증·권한 오류는 원인을 안내하고 연결 단계를 중단합니다. CLI 미설치·옵션 미지원이면 설치·업데이트를 안내하거나 `/gw/dev`에서 갱신하도록 안내합니다. 운영 앱은 관리자가 `/gw/admin`에서 갱신합니다.
   - 동시 수정으로 412가 발생하면 최신 레코드와 차이를 다시 확인하고 충돌을 보고합니다. 무조건 재시도하거나 앱을 새로 만들지 않습니다.
6. `gwctl apps show <app>`으로 저장된 `staticUpstream`을 다시 읽어 실제 반영 여부를 확인합니다.
7. 브라우저에서 `<gatewayUrl>/app/<app>/`를 열고, 필요한 경우 로그인한 뒤 실제 앱 화면과 상호작용을 확인합니다. 기본 스타터는 Vite + React 화면과 카운터를 확인하고, 기능을 추가한 앱은 해당 동작을 확인합니다. 브라우저를 사용할 수 없거나 로그인할 수 없으면 확인한 범위와 사용자 확인이 필요한 항목을 구분해 안내합니다.

## 확인 항목

- `deploy.fqdn`이 채워지고 실제 Container App의 FQDN과 일치합니다.
- 앱 레코드의 `staticUpstream`이 `https://<fqdn>`과 같은 origin입니다. 루트 경로의 끝 `/` 유무는 같은 주소로 취급하되, scheme·host·유효 포트가 같고 경로가 루트이며 사용자 정보·쿼리·프래그먼트가 없어야 합니다.
- 반영 전 `/app/<app>/`의 503 `APP_NOT_DEPLOYED`는 정상입니다. 비로그인 요청의 401이나 로그인 리다이렉트만으로 화면 정상 동작을 판정하지 않습니다. 배포·연결 반영·로그인 후 화면 확인 결과를 구분합니다.

## 실패 시

- `Missing deploy settings ...`: 빈 `deploy` 값을 채웁니다.
- `Container App '<app>' already exists and was not deployed from this project.` 또는 `... already exists with FQDN '<x>' which does not match deploy.fqdn '<y>'.`: 같은 이름의 다른 앱을 덮어쓰는 것을 막는 오류입니다(앞의 것은 `deploy.fqdn`이 비어 있을 때, 뒤의 것은 기존 앱의 FQDN이 `deploy.fqdn`과 다를 때). 사용자에게 "같은 이름의 기존 Container App이 내 앱이 맞나요? 덮어써도 되면 `-Force`로 다시 실행합니다."라고 확인하고, 동의한 경우에만 `pwsh .github\skills\azure-deploy\scripts\deploy.ps1 -Force`를 실행합니다. 아니면 [README의 앱 정보 설정](../../../README.md#앱-정보-설정)에 따라 앱 ID를 바꿉니다.
- `ACR build failed.`, `Container App deployment failed.`, 조회 실패: [문제 해결](../../references/troubleshooting.md)의 "Azure 배포" 표를 읽고 따릅니다. 로그 출력 오류일 수 있으므로 원격 빌드 상태를 확인하기 전에 전체 배포를 다시 실행하지 않습니다.
