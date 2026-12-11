# gwctl 로그인과 토큰 캐시

**결론:** `gwctl auth login`으로 선택한 계정을 다음 명령에서 재사용할 수 있다. [인증 코드](../../gateway-cli/auth.mjs)와 [사용 절차](../../manual/gateway-management-cli.md)를 참고한다.

## 적용 방식

1. `@azure/msal-node-extensions`의 `PersistenceCachePlugin`을 MSAL에 연결한다. Windows에서는 DPAPI `CurrentUser`로 캐시를 보호하고 평문 저장으로 폴백하지 않는다. 이는 다른 OS 사용자로부터의 보호이며, 같은 사용자로 실행되는 코드와의 격리 수단은 아니다. [Microsoft: MSAL Node Extensions](https://learn.microsoft.com/en-us/entra/msal/javascript/node/extensions)
2. 캐시에서 사용자가 선택한 계정을 찾아 `acquireTokenSilent()`로 필요한 scope를 요청한다. 계정이 없거나 로그인·MFA·동의가 필요하면 명령을 중단하고 `gwctl auth login`을 안내한다. 계정이 여럿이면 배열의 첫 계정을 사용하지 않는다. [MSAL 계정 관리](https://learn.microsoft.com/en-us/entra/msal/javascript/node/accounts) · [Node CLI 로그인·로그아웃 예제](https://learn.microsoft.com/en-us/entra/identity-platform/tutorial-cli-app-node-sign-in-sign-out)
3. 조회와 변경 모두 기존 Web 앱 대상의 `Gateway.Management.ReadWrite`를 요청한다. 실제 작업 권한은 서버가 Web 앱 역할과 개발 앱 멤버십으로 판정한다. `create/set`의 실제 쓰기는 변경 미리 보기와 사용자 승인을 거치며 읽기·쓰기 계정 일치 검사를 유지한다. 최초 제안의 `DevApps.Read`·`DevApps.Write`와 `diff/apply`는 사용하지 않는다. [Microsoft: 동의 유형](https://learn.microsoft.com/en-us/entra/identity-platform/consent-types-developer)

**빈 목록은 별개의 문제다.** [Gateway의 위임 정책](../../gateway/src/management-policy.mjs)은 개발자에게 `stage === 'dev'`이고 `members`에 현재 사용자의 Object ID가 포함된 앱만 표시한다. `Gateway.Admin`은 모든 개발 앱을 볼 수 있다. 캐시를 추가해도 개발자에게 UPN만 등록된 앱이나 다른 계정의 앱이 보이게 되지는 않는다.
