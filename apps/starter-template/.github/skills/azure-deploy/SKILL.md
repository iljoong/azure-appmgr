---
name: azure-deploy
description: 앱을 Azure Container Apps에 배포하고 게이트웨이에 연결할 때 사용합니다. Use when deploying to Azure, running deploy.ps1, 배포, Azure 배포, staticUpstream 갱신.
---

# azure-deploy

`scripts/deploy.ps1`이 `az acr build` → 이미지 digest → 이 스킬의 [assets/app.bicep](assets/app.bicep) 배포 → FQDN을 `app.config.json`의 `deploy.fqdn`에 기록합니다. ACR 저장소 이름 = 앱 이름 = Container App 이름입니다. Bicep은 로컬 배포 도구가 읽으므로 이미지 빌드 컨텍스트에 포함할 필요가 없습니다.

## 절차

1. `node scripts/app-config.mjs get deploy.<key>`로 `app.config.json`의 `deploy` 값을 확인하고, **비어 있는 값만** 한국어로 묻습니다. 이미 값이 있으면 묻지 않고 "`app.config.json`의 `deploy`를 직접 수정해도 됩니다."라고 안내합니다.
   - `resourceGroup`: "배포할 리소스 그룹 이름은?"
   - `environmentName`: "Container Apps 환경 이름은?"
   - `registryName`: "ACR(레지스트리) 이름은?"
   - `pullIdentityId`: "이미지 pull용 관리 ID 이름(또는 리소스 ID)은?"
   - `pullIdentityResourceGroup`(선택, 비우면 `resourceGroup`), `workloadProfileName`(선택, 비워도 됨)
   - 입력받은 값을 `node scripts/app-config.mjs set deploy.<key> <value>`로 저장합니다. 리소스 이름은 secret이 아니므로 저장해도 됩니다. `deploy.fqdn`은 스크립트가 쓰므로 묻지 않습니다.
2. `az account show`로 로그인과 구독을 확인합니다. 실패하면 "`az login`으로 로그인해 주세요."라고 안내하고 중단합니다. 구독이 맞는지 사용자에게 확인합니다.
3. `npm run verify`가 통과하는지 확인합니다.
4. 배포합니다.
   ```powershell
   pwsh scripts/deploy.ps1
   ```
   선택 인자: `-Tag <tag>`(이미지 태그), `-Force`. 끝에 `Deployed: https://<fqdn>`이 출력되고 `deploy.fqdn`이 저장됩니다.
5. 출력된 `gwctl apps set --app-id <app> --static-upstream https://<fqdn> --dry-run`으로 변경을 확인합니다. 사용자가 같은 명령에서 `--dry-run`을 빼고 직접 승인하도록 안내합니다. CLI가 없으면 `/gw/dev`에서, 운영 앱이면 관리자가 `/gw/admin`에서 주소를 갱신합니다.
6. 반영 후 브라우저에서 `<gatewayUrl>/app/<app>/`를 열고, 필요한 경우 로그인한 뒤 기본 Vite + React 화면과 카운터가 동작하는지 확인합니다. 사용자 표시·API 기능을 추가한 앱에서만 해당 응답을 추가 확인합니다.

## 확인 항목

- `deploy.fqdn`이 채워짐, 앱 레코드의 `staticUpstream`이 `https://<fqdn>`.
- 반영 전 `/app/<app>/`의 503 `APP_NOT_DEPLOYED`는 정상, 반영 후 기본 화면 표시와 카운터 동작.

## 실패 시

- `Missing deploy settings ...`: 빈 `deploy` 값을 채웁니다.
- `Container App '<app>' already exists and was not deployed from this project.` 또는 `... already exists with FQDN '<x>' which does not match deploy.fqdn '<y>'.`: 같은 이름의 다른 앱을 덮어쓰는 것을 막는 오류입니다(앞의 것은 `deploy.fqdn`이 비어 있을 때, 뒤의 것은 기존 앱의 FQDN이 `deploy.fqdn`과 다를 때). 사용자에게 "같은 이름의 기존 Container App이 내 앱이 맞나요? 덮어써도 되면 `-Force`로 다시 실행합니다."라고 확인하고, 동의한 경우에만 `pwsh scripts/deploy.ps1 -Force`를 실행합니다. 아니면 [README의 앱 정보 설정](../../../README.md#앱-정보-설정)에 따라 앱 ID를 바꿉니다.
- `ACR build failed.`, `Container App deployment failed.`, 조회 실패: [문제 해결](../../references/troubleshooting.md)의 "Azure 배포" 표를 읽고 따릅니다.
