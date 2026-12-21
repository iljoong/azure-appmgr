export const usage = `gwctl — Gateway 개발 앱 관리 CLI

사용법: gwctl <그룹> <명령> [인수 및 옵션]

명령:
  gwctl profile list                       등록된 환경과 기본 프로필(*) 확인
  gwctl profile show [이름]                 기본 또는 지정 프로필의 설정 조회
  gwctl profile set <이름>                  기본 프로필 변경 및 저장
  gwctl auth login                         브라우저에서 Entra 계정 선택
  gwctl auth status [--all]                현재 또는 모든 프로필의 인증 상태 확인
  gwctl auth logout                        현재 프로필의 로컬 인증 정보 삭제
  gwctl apps list                          접근 가능한 개발 앱 조회
  gwctl apps show <앱 ID>                   개발 앱 등록 정보 조회
  gwctl apps config <앱 ID>                 앱 프로젝트용 설정 JSON 출력
  gwctl apps sync <앱 ID> [옵션]             웹 설정을 로컬 app.config.json에 반영
  gwctl apps add <앱 ID> [옵션]               새 개발 앱 추가
  gwctl apps set <앱 ID> [옵션]               기존 개발 앱 부분 수정
  gwctl apps create <앱 ID> [옵션]            스타터 ZIP으로 새 앱 프로젝트를 만들고 등록
  gwctl apps deploy <앱 ID> [옵션]            커밋된 개발 앱을 클라우드에 배포
  gwctl deployments status|logs|wait <배포 ID>  상태·로그 조회 또는 완료까지 대기

  -h, --help  전체, 그룹 또는 개별 명령의 도움말을 출력합니다.

설정: ~/.gwctl/config.json에 Gateway HTTPS 주소와 Entra 앱 정보를 지정합니다.
auth, apps, deployments 명령 끝에 --profile <이름>을 붙이면 기본값 대신 이번 명령에만 사용합니다.
Gateway의 위임 관리 API가 활성화되어 있어야 하며, 앱 명령 전에는 로그인하세요.

예제:
  gwctl profile --help
  gwctl profile set demo
  gwctl auth login
  gwctl apps list --profile test
  gwctl auth --help
  gwctl apps --help
  gwctl apps set --help`

const groupUsage = {
  profile: `~/.gwctl/config.json 하나에서 여러 Gateway 환경을 관리합니다.

사용법: gwctl profile <list|show|set> [이름]
  gwctl profile list         전체 환경과 기본값(*)을 표시합니다.
  gwctl profile show [이름]   이름을 생략하면 기본 프로필을 표시합니다.
  gwctl profile set <이름>    기본값을 저장합니다. 로그인이나 로그아웃은 하지 않습니다.

설정 예시(주소와 GUID는 실제 값으로 교체):
{
  "defaultProfile": "demo",
  "profiles": {
    "demo": {
      "gatewayOrigin": "https://demo.example.com",
      "tenantId": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      "apiClientId": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      "cliClientId": "cccccccc-cccc-cccc-cccc-cccccccccccc",
      "allowApply": false
    }
  }
}
profiles에 환경마다 같은 형식의 항목을 추가합니다. 이름은 대소문자를 구분하며
영문·숫자로 시작하고 영문·숫자·점·하이픈·밑줄만 허용합니다.
apiClientId는 Web 앱, cliClientId는 공개 CLI 앱 ID입니다. 토큰과 비밀은 저장하지 마세요.
기존 단일 설정은 default로 읽습니다. 여러 환경으로 전환하려면 파일을 백업하고
각 환경의 기존 설정 객체를 profiles 아래에 넣으세요. 별도 환경 파일은 읽지 않습니다.

예제:
  gwctl profile list
  gwctl profile set demo
  gwctl auth login
  gwctl apps list
  gwctl apps list --profile test`,
  deployments: `개발 앱 배포의 현재 상태와 이벤트를 조회하거나 완료까지 기다립니다.

사용법: gwctl deployments <status|logs|wait> <배포 ID> [옵션]

명령:
  gwctl deployments status <배포 ID>  현재 배포 상태를 한 번 조회합니다.
  gwctl deployments logs <배포 ID>    Gateway가 기록한 상태 이벤트를 한 페이지 조회합니다.
                                      Azure 원본 로그는 포함되지 않습니다.
  gwctl deployments wait <배포 ID>    최종 상태까지 기다립니다. succeeded일 때만 종료 코드가 0입니다.

인수:
  <배포 ID>           필수. gwctl apps deploy가 출력한 전체 배포 ID를 사용합니다.

옵션:
  --cursor <커서>    logs 전용. 생략하면 첫 페이지부터 읽습니다.
                      이어서 읽으려면 이전 응답의 nextCursor를 사용합니다.
  --json             결과는 JSON으로 stdout에 출력합니다(옵션 생략 시에도 동일).
                      wait의 진행 상태는 stderr로 출력합니다.
  -h, --help         그룹 또는 개별 명령의 도움말을 출력합니다.

재로그인 후에도 같은 Gateway 프로필에서 배포 ID로 조회할 수 있습니다.
Ctrl+C 또는 로컬 대기 시간 초과는 서버 배포를 취소하지 않습니다.

예제:
  gwctl deployments status <배포 ID>
  gwctl deployments logs <배포 ID>
  gwctl deployments logs <배포 ID> --cursor 3
  gwctl deployments wait <배포 ID>`,
  auth: `Entra 계정과 gwctl의 로컬 인증 캐시를 관리합니다.

사용법: gwctl auth <login|logout|status> [옵션]

명령:
  gwctl auth login   브라우저에서 로그인하거나 계정을 바꿉니다.
  gwctl auth logout  현재 Gateway 프로필의 로컬 계정과 토큰을 지웁니다.
  gwctl auth status  브라우저 없이 토큰을 받을 수 있는지 확인합니다. --all은 전체 환경을 확인합니다.

예제:
  gwctl auth login
  gwctl auth login --profile demo
  gwctl auth status --all
  gwctl auth logout`,
  apps: `Gateway.Admin은 모든 개발 앱, Gateway.Developer는 자신이 멤버인 개발 앱을 관리합니다.
운영(live) 앱은 대상이 아닙니다.
먼저 gwctl auth login을 실행하세요.

사용법: gwctl apps <명령> [인수 및 옵션]

명령:
  gwctl apps list                         개발 앱 목록을 출력합니다.
  gwctl apps show <앱 ID>                   개발 앱의 등록 정보를 출력합니다.
  gwctl apps config <앱 ID>                 프로젝트용 app.config.json을 출력합니다.
  gwctl apps sync <앱 ID> [옵션]             웹 설정을 현재 폴더의 app.config.json에 반영합니다.
  gwctl apps add <앱 ID> [옵션]               새 개발 앱을 추가합니다.
  gwctl apps set <앱 ID> [옵션]               기존 개발 앱에서 지정한 필드만 수정합니다.
  gwctl apps create <앱 ID> [옵션]            스타터 ZIP으로 새 앱 프로젝트를 만들고 등록합니다.
  gwctl apps deploy <앱 ID> [옵션]            현재 앱 폴더의 커밋을 배포합니다.

add, set, create는 --dry-run으로 먼저 미리 볼 수 있습니다.
--no-confirm을 지정하면 앱 ID 입력 없이 적용합니다(allowApply: true 필요).
앱 삭제와 승격은 Gateway의 Web 화면에서 진행하세요.

예제:
  gwctl apps list
  gwctl apps show todo-x
  gwctl apps add --help`,
}

const changeOptions = `인수:
  <앱 ID>                   필수. 소문자·숫자로 시작하고 소문자·숫자·하이픈만 사용합니다(2~31자).

옵션:
  --display-name <이름>     비어 있지 않은 앱 표시명.
  --description <설명>      앱 설명. 빈 문자열로 설명을 지울 수 있습니다.
  --api <API 이름>          등록된 API 이름. 반복 지정할 수 있으며, API 목록 전체를 교체합니다.
                            개발자는 관리자가 개발 앱 연결을 허용한 관리 ID API만 새로 연결할 수 있습니다.
  --static-upstream <URL>   정적 앱의 origin. 경로·쿼리·프래그먼트·인증 정보는 넣지 않습니다.
                            Gateway 환경에서 허용된 호스트와 프로토콜만 사용할 수 있습니다.
  --json <JSON|@파일>       JSON 객체 또는 UTF-8 파일(예: @changes.json).
                            displayName, description, icon, iconColor, members, apis, staticUpstream을 지원합니다.
                            members는 서버가 확인할 수 있는 UPN 목록이며, 보이는 멤버 목록을 교체합니다.
                            같은 필드를 플래그와 JSON에 함께 지정할 수 없습니다.
  --dry-run                 변경 미리 보기를 JSON으로 출력합니다. 쓰기 요청을 보내지 않으며
                            서버의 쓰기 검증도 수행하지 않습니다.
  --no-confirm              앱 ID 입력과 대화형 터미널 요구를 생략하고 바로 적용합니다.
                            allowApply: true는 필요하며, --dry-run과 함께 쓰면 미리 보기만 합니다.

실제 변경: ~/.gwctl/config.json의 allowApply: true가 필요합니다.
기본적으로 대화형 터미널에서 미리 보기를 확인하고 앱 ID를 입력해 승인합니다.
--no-confirm을 지정하면 확인 없이 조회에 사용한 계정으로 반영합니다.`

const commandUsage = {
  'profile list': `사용법: gwctl profile list
설정 파일의 이름, 테넌트 ID, Gateway 주소, 쓰기 허용 여부를 표시합니다.
*는 기본 프로필이며 로그인 여부와 무관합니다. 인증은 gwctl auth status --all로 확인하세요.
예제: gwctl profile list`,
  'profile show': `사용법: gwctl profile show [이름]
기본 또는 지정한 프로필의 Gateway 주소, 테넌트와 두 앱 ID, allowApply를 JSON으로 출력합니다.
allowApply를 생략하면 false입니다. 프로필을 변경하거나 로그인하지 않습니다.
예제:
  gwctl profile show
  gwctl profile show demo`,
  'profile set': `사용법: gwctl profile set <이름>
등록된 이름을 ~/.gwctl/config.json의 defaultProfile에 저장합니다. 다른 터미널의 다음 명령에도 적용됩니다.
로그인 상태는 바뀌지 않습니다. 한 번만 다른 환경을 쓰려면 해당 명령 끝에 --profile <이름>을 붙이세요.
예제:
  gwctl profile set demo
  gwctl auth status
  gwctl apps list --profile test`,
  'auth status': `사용법: gwctl auth status [--all | --profile <이름>]
기본 프로필 또는 지정한 환경의 보호된 캐시에서 토큰을 가져오고 필요하면 자동 갱신합니다.
--all은 모든 프로필을 확인하며 --profile과 함께 사용할 수 없습니다. *는 기본 프로필입니다.
로그인됨: 토큰을 사용할 수 있습니다. Gateway 접근 권한은 apps list로 별도 확인하세요.
로그인 필요 / 재로그인 필요: 해당 프로필로 auth login을 실행하세요.
확인 실패: OS 인증 저장소와 네트워크를 확인하세요. 브라우저를 열거나 토큰을 출력하지 않습니다.
예제:
  gwctl auth status
  gwctl auth status --profile demo
  gwctl auth status --all`,
  'apps sync': `개발 앱의 웹 설정을 현재 폴더의 app.config.json에 반영합니다. 배포하거나 레지스트리를 수정하지 않습니다.

사용법: gwctl apps sync <앱 ID> [--dry-run] [--no-confirm]

app과 Gateway 프로필 주소를 확인한 뒤 빈 gatewayUrl을 채우고 displayName, description, apis를 덮어씁니다.
빈 apis는 연결 해제입니다. port, deploy 등 다른 로컬 설정은 유지합니다.
--dry-run은 대상과 차이만 표시합니다. 실제 변경에는 allowApply: true와 앱 ID 입력이 필요합니다.
--no-confirm은 앱 ID 입력과 대화형 터미널 요구를 생략합니다.`,
  'apps deploy': `현재 앱 폴더의 Git HEAD 커밋을 등록된 Gateway 개발 앱에 배포합니다.

사용법: gwctl apps deploy <앱 ID> [옵션]

처리 순서:
  1. 앱 폴더의 app.config.json과 Git HEAD를 확인합니다. 웹 관리 필드와 빈 주소 보완 외 미커밋 변경은 차단합니다.
  2. Gateway의 개발 앱과 로그인 계정을 확인하고 대상·계정·커밋을 미리 보여 줍니다.
  3. 승인 후 apps sync와 동일하게 로컬 설정을 갱신하고 해당 설정을 포함한 커밋 소스를 업로드합니다.
  4. 기본적으로 배포 완료까지 기다립니다. --no-wait를 지정하면 접수 후 바로 반환합니다.

Gateway의 클라우드 배포 기능은 기본 비활성입니다. 기능이 활성화된 환경에서 먼저 gwctl auth login을 실행하세요.
app.config.json의 app은 <앱 ID>와 일치해야 합니다. gatewayUrl이 비어 있지 않으면 프로필의 HTTPS 주소와 일치해야 합니다.
gatewayUrl이 비어 있으면 Gateway에서 앱 설정을 읽어 ID와 주소를 확인하고, 미리 보기에 verifiedProfile을 표시합니다.
배포해도 개발 앱이 운영(live)으로 승격되지는 않습니다.
Git 커밋과 스테이징은 하지 않습니다. 배포 실패 시에도 동기화한 로컬 설정은 유지합니다.

인수:
  <앱 ID>                      필수. app.config.json에 지정된 개발 앱 ID입니다.

옵션:
  --upload-mode <sas|gateway>  기본값 sas는 Blob에 직접 업로드합니다.
                               Blob에 직접 접근할 수 없으면 gateway로 중계합니다.
  --dry-run                    대상·계정·커밋 등 미리 보기만 JSON으로 출력합니다.
                               소스를 업로드하거나 배포를 접수하지 않습니다.
  --no-confirm                 앱 ID 입력과 대화형 터미널 요구를 생략합니다.
                               실제 배포에는 allowApply: true가 필요합니다.
  --no-wait                    업로드와 접수 후 배포 ID와 현재 상태를 반환합니다.
                               배포 성공을 뜻하지 않습니다.
  --json                       결과는 JSON으로 stdout에 출력합니다(옵션 생략 시에도 동일).
                               진행 상태와 배포 ID 안내는 stderr로 출력합니다.

실제 배포: ~/.gwctl/config.json의 allowApply: true가 필요합니다.
기본적으로 대화형 터미널에서 미리 보기를 확인하고 앱 ID를 입력해 승인합니다.
접수한 배포는 gwctl deployments status <배포 ID>로 다시 조회할 수 있습니다.

예제:
  gwctl apps deploy todo-x --dry-run
  gwctl apps deploy todo-x
  gwctl apps deploy todo-x --upload-mode gateway --no-wait`,
  'deployments status': `사용법: gwctl deployments status <배포 ID> [--json]
현재 단계를 JSON으로 조회합니다.
예제: gwctl deployments status <배포 ID>`,
  'deployments logs': `사용법: gwctl deployments logs <배포 ID> [--cursor <커서>] [--json]
정제된 이벤트 한 페이지와 다음 커서를 출력합니다.
예제: gwctl deployments logs <배포 ID> --cursor 3`,
  'deployments wait': `사용법: gwctl deployments wait <배포 ID> [--json]
최종 성공만 종료 코드 0입니다. Ctrl+C·재인증·로컬 시간 초과는 서버 배포를 취소하지 않습니다.
예제: gwctl deployments wait <배포 ID>`,
  'auth login': `기본 브라우저에서 Entra 계정을 선택하고 Gateway.Management.ReadWrite를 요청합니다.

사용법: gwctl auth login [--profile <이름>] [--help]

선택한 프로필의 테넌트와 앱 ID를 사용합니다. 성공하면 계정 OID를 출력하고
이후 조회·변경에 쓸 인증 정보를 OS의 보호된 캐시에 저장합니다. 실제 권한은 Gateway 역할이 결정합니다.
계정을 바꾸거나 다시 인증하려면 이 명령을 다시 실행하세요.

예제:
  gwctl auth login
  gwctl auth login --profile test
  gwctl apps list --profile test`,
  'auth logout': `현재 Gateway 프로필의 계정과 토큰을 로컬 인증 캐시에서 제거합니다.

사용법: gwctl auth logout [--profile <이름>] [--help]

테넌트·두 앱 ID·Gateway 주소가 모두 같은 프로필은 캐시를 공유합니다.
다른 환경이나 브라우저의 Entra 로그인 세션에는 영향을 주지 않으며 권한 동의도 철회하지 않습니다.
이 프로필에서 앱 명령을 다시 사용하려면 gwctl auth login을 실행하세요.

예제:
  gwctl auth logout`,
  'apps list': `접근 가능한 개발 앱을 JSON 배열로 stdout에 출력합니다.

사용법: gwctl apps list [--help]

관리자는 모든 개발 앱, 개발자는 자신이 멤버인 개발 앱을 볼 수 있습니다. 없으면 빈 배열([])을 출력합니다.
각 항목의 app 값을 show 또는 config의 앱 ID로 사용하세요.

예제:
  gwctl apps list`,
  'apps show': `개발 앱 한 개의 등록 정보를 JSON으로 stdout에 출력합니다.

사용법: gwctl apps show <앱 ID> [--help]

인수: <앱 ID>는 apps list에서 확인한 app 값입니다.
출력에는 표시명, API 연결, 정적 업스트림, 버전(ETag) 등의 등록 정보가 포함됩니다.
앱이 없거나 접근할 수 없으면 Gateway의 404 오류를 표시합니다. 프로젝트용 파일은 apps config를 사용하세요.

예제:
  gwctl apps show todo-x`,
  'apps config': `개발 앱의 프로젝트용 app.config.json을 Gateway에서 가져옵니다.

사용법: gwctl apps config <앱 ID> [--help]

인수: <앱 ID>는 apps list에서 확인한 app 값입니다.
Gateway 주소, 개발 포트, API 목록, 배포 설정 등이 담긴 JSON을 stdout에 출력합니다.
명령 자체는 파일에 쓰지 않습니다. 저장하려면 임시 파일에 출력하고 성공할 때만 기존 파일을 교체하세요.

예제:
  gwctl apps config todo-x
  gwctl apps config todo-x > app.config.tmp.json`,
  'apps add': `새 개발 앱을 추가합니다. 앱을 추가한 계정은 앱 멤버로 등록됩니다.

사용법: gwctl apps add <앱 ID> [옵션]

앱 ID만으로 추가할 수 있습니다. 기본값은 표시명 = 앱 ID, 설명 = 빈 문자열,
API 목록 = [], 정적 업스트림 = null(미배포)입니다.
같은 ID가 이미 있으면 409이며 기존 앱을 수정하지 않습니다.

${changeOptions}

예제:
  gwctl apps add todo-x --display-name "할 일" --dry-run
  gwctl apps add todo-x`,
  'apps set': `기존 개발 앱에서 지정한 필드만 변경합니다. 생략한 필드는 유지됩니다.

사용법: gwctl apps set <앱 ID> [옵션]

변경할 필드가 하나 이상 필요합니다. 실제로 달라진 값이 없으면 쓰기 요청을 하지 않습니다.
대상 앱이 없거나 접근할 수 없으면 404이며 새 앱을 만들지 않습니다.
조회 이후 앱 버전이 바뀌어 412가 나오면 최신 상태를 다시 확인하세요. 자동 재시도하지 않습니다.
--if-match <ETag>를 지정하면 현재 앱 버전이 이전 미리 보기의 etag와 같을 때만 변경을 계속합니다.

${changeOptions}

예제:
  gwctl apps set todo-x --description "팀 할 일" --dry-run
  gwctl apps set todo-x --json "@changes.json" --dry-run
  gwctl apps set todo-x --description "팀 할 일" --no-confirm

모든 API 연결과 정적 배포 연결을 해제하는 changes.json 예:
  {"apis":[],"staticUpstream":null}`,
  'apps create': `스타터 ZIP으로 새 앱 프로젝트를 만들고 Gateway 개발 앱으로 등록합니다.

사용법: gwctl apps create <앱 ID> [옵션]

처리 순서:
  1. 현재 디렉터리 아래 <앱 ID> 폴더와 같은 ID의 Gateway 앱이 없는지 확인합니다.
  2. GitHub 최신 릴리즈의 스타터 ZIP을 인증 없이 받아 checksum과 내용을 검증하고 임시 폴더에 풉니다.
  3. 템플릿 버전과 생성 경로를 보여 준 뒤 승인을 받아 개발 앱을 등록합니다.
  4. Gateway의 app.config.json을 반영해 <앱 ID> 폴더에 프로젝트를 만듭니다.

생성 경로는 현재 디렉터리 아래 앱 ID 폴더이며 바꿀 수 없습니다.
같은 ID의 앱이나 폴더가 이미 있으면 아무것도 만들지 않고 중단합니다.
앱이 이미 있으면 설정만 받는 gwctl apps config <앱 ID>를 사용하세요.
등록 뒤에 설정 조회나 프로젝트 생성이 실패하면 앱은 Gateway에 남습니다.
설정 조회 실패는 템플릿 기본값으로 만들고 gwctl apps config <앱 ID>로 다시 받도록 안내하며,
프로젝트를 만들지 못하면 Web에서 앱을 삭제한 뒤 다시 실행하세요. 두 경우 모두 종료 코드는 1입니다.
npm ci는 자동으로 실행하지 않습니다. 생성 후 cd <앱 ID>, npm ci, npm run dev를 직접 실행하세요.

${changeOptions}

예제:
  gwctl apps create todo-x --display-name "할 일" --dry-run
  gwctl apps create todo-x --display-name "할 일"`,
}

const isHelp = arg => arg === '--help' || arg === '-h'
const profileOption = `

환경 선택: 명령 끝에 --profile <이름>을 한 번만 붙이세요. 생략하면 defaultProfile을 사용합니다.
일회성 선택은 기본값을 바꾸지 않습니다. 저장하려면 gwctl profile set <이름>을 실행하세요.`

export function getHelp(args) {
  const [group, action, ...rest] = args
  if (!args.length || (args.length === 1 && isHelp(group))) return usage
  if (!Object.hasOwn(groupUsage, group)) return
  const suffix = group === 'profile' ? '' : profileOption
  if (args.length === 2 && isHelp(action)) return groupUsage[group] + suffix
  const command = `${group} ${action}`
  if (Object.hasOwn(commandUsage, command) && isHelp(rest.find(arg => arg === '--' || isHelp(arg)))) {
    return commandUsage[command] + suffix
  }
}
