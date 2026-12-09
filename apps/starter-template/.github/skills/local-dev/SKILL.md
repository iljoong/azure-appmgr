---
name: local-dev
description: 로컬 개발 서버를 게이트웨이와 페어링해 실행·검증할 때 사용합니다. Use when running the dev server, pairing with the gateway, 로컬 개발, 페어링, npm run dev, 개발 서버가 안 뜰 때.
---

# local-dev

로컬 Vite 개발 서버를 배포된 게이트웨이와 페어링합니다. 스타터에서는 기본 화면과 카운터를 확인하고, API 기능을 추가한 경우에만 실제 API 호출도 확인합니다.

## 사전 조건

- `node scripts/app-config.mjs validate` 통과, 게이트웨이에 앱 등록 완료([게이트웨이 등록 요청](../../../README.md#게이트웨이-등록-요청)).
- 게이트웨이 주소: `app.config.json`의 `gatewayUrl` 또는 `.env`의 `GATEWAY_URL`(우선). 둘 다 없으면 "게이트웨이 주소를 알려주세요(`https://<gateway-fqdn>`)."라고 묻고 [README의 앱 정보 설정](../../../README.md#앱-정보-설정)에 따라 입력합니다.
- 내 계정이 앱 `members`에 있거나 `Gateway.Admin` 역할이 있음.

## 절차

1. 게이트웨이 상태를 확인합니다(`<gatewayUrl>`은 실제 주소로 치환).
   ```powershell
   Invoke-RestMethod <gatewayUrl>/healthz
   ```
   `status: ok`, `registry: ok`여야 합니다. 아니면 게이트웨이 운영자에게 알립니다.
2. 포트가 비어 있는지 확인합니다(`<port>`는 `node scripts/app-config.mjs get port`).
   ```powershell
   Get-NetTCPConnection -LocalPort <port> -ErrorAction SilentlyContinue
   ```
   결과가 비어 있으면 포트는 비어 있는 것입니다. 결과가 있으면 사용 중입니다. 해당 프로세스(`OwningProcess`)가 내 이전 개발 서버인지 확인하고, 맞으면 `Stop-Process -Id <PID>`로 종료합니다. 포트를 임의로 바꾸지 않습니다(`strictPort`).
3. 의존성이 없으면 `npm install` 후 `npm run dev`를 비동기(백그라운드)로 실행합니다. 출력에 `http://localhost:<port>/app/<app>/`가 나와야 합니다.
4. 브라우저에서 `http://localhost:<port>/app/<app>/`를 엽니다. 로컬 안내 화면 없이 게이트웨이 `/dev/pair`로 바로 이동하며 Vite 콘솔에 `[gateway-dev] pairing started for <app>`가 나옵니다.
5. 필요하면 Entra 로그인 후 게이트웨이의 앱·포트를 확인하고 **연결**을 눌러 주세요.
6. 앱으로 돌아오고 Vite 콘솔에 `[gateway-dev] pairing completed for <app>`가 나오는지 확인합니다. 기본 Vite + React 화면과 카운터가 동작해야 하며, 스타터 화면은 API나 `/auth/me`를 호출하지 않습니다. 사용자 표시·API 기능을 추가했다면 해당 기능과 앱 base 아래의 상대 API 요청도 확인합니다.
7. 소스를 고치면 HMR로 즉시 반영됩니다(재페어링 불필요). 끝낼 때는 개발 서버를 종료합니다. 로그아웃 기능을 추가한 앱은 해당 기능으로도 연결을 해제할 수 있습니다. 세션 수명은 [게이트웨이 계약](../../references/gateway-contract.md)의 "개발 세션 수명"을 따릅니다.

## 확인 항목

- `/healthz` ok, 페어링 완료 문구, 기본 화면 표시와 카운터 동작.
- 사용자 표시·API 응답은 해당 기능을 추가한 경우에만 확인.
- 코드 변경 후 `npm run verify` 통과.

## 실패 시

[문제 해결](../../references/troubleshooting.md)의 "로컬 개발(페어링)" 표를 읽고 따릅니다.

토큰, 쿠키, 콜백 URL을 출력·공유하지 않습니다.
