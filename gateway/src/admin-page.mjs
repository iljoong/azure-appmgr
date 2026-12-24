import { appIconFields, appMemberFields, icon, uiPage } from './ui.mjs'

export function adminPage(user) {
  return uiPage({ title: '게이트웨이 관리', user, page: 'admin', body: `
<main class="shell admin-page">
<div class="admin-heading">
  <div><h1>게이트웨이 관리</h1><p>앱의 정보와 접근 권한, 연결할 API를 관리합니다.</p></div>
  <button class="button primary" type="button" id="add-record" aria-controls="editor-panel" aria-expanded="false" hidden disabled>API 추가</button>
</div>
<div class="section-tabs" aria-label="관리 항목">
  <button type="button" id="apps-tab" aria-controls="apps-list" aria-pressed="true">앱</button>
  <button type="button" id="apis-tab" aria-controls="apis-list" aria-pressed="false">API 카탈로그</button>
  <button type="button" id="members-tab" aria-controls="members-list" aria-pressed="false">멤버 디렉터리</button>
</div>
<fieldset id="app-filters" aria-label="앱 필터" disabled>
  <button type="button" class="button compact" data-stage="all" aria-pressed="true">전체</button>
  <button type="button" class="button compact" data-stage="live" aria-pressed="false">운영</button>
  <button type="button" class="button compact" data-stage="dev" aria-pressed="false">개발</button>
  <input type="search" id="app-search" aria-label="앱 검색" placeholder="표시 이름, 앱 ID, 설명 검색">
  <select id="app-type" aria-label="배포 방식"><option value="">모든 배포 방식</option><option value="managed">자동 배포</option><option value="direct">직접 배포</option></select>
  <select id="app-enabled" aria-label="활성 상태"><option value="">모든 활성 상태</option><option value="true">활성</option><option value="false">비활성</option></select>
</fieldset>
<p id="message" role="status" class="notice" hidden></p>
<div class="registry-list">
  <div class="table-panel" id="apps-list">
    <label class="toggle"><input type="checkbox" id="measure-transition"><span>승인·롤백 중 응답 측정 <small>게시된 앱의 PROD·STAGE 페이지를 1초 간격으로 조회합니다.</small></span></label>
    <p id="transition-result" role="status" class="notice" hidden></p>
    <table id="apps">
      <thead><tr><th scope="col">표시 이름</th><th scope="col" class="wide-column">설명</th><th scope="col">단계</th><th scope="col">배포 방식</th><th scope="col">사용 상태</th><th scope="col">배포 상태</th><th scope="col">작업</th></tr></thead>
      <tbody><tr><td colspan="7">앱 목록을 불러오는 중입니다.</td></tr></tbody>
    </table>
  </div>
  <div class="table-panel" id="apis-list" hidden>
    <table id="apis">
      <thead><tr><th scope="col">API 이름</th><th scope="col">API 주소</th><th scope="col" class="wide-column">인증 범위</th><th scope="col" class="wide-column">인증 방식</th><th scope="col">편집</th></tr></thead>
      <tbody><tr><td colspan="4">API 목록을 불러오는 중입니다.</td></tr></tbody>
    </table>
  </div>
  <section class="editor-panel" id="editor-panel" aria-labelledby="editor-title" hidden>
    <div class="panel-heading"><h2 id="editor-title" tabindex="-1">편집</h2><button class="button compact icon-button" type="button" id="cancel-edit" aria-label="닫기" title="닫기">${icon('close')}</button></div>
    <form method="post" id="editor">
      <fieldset id="record-fields">
        ${appIconFields()}
        <section class="form-group">
          <h3>기본 정보</h3>
          <label class="field"><span id="record-name-label">앱 ID</span><input id="record-name" name="name" required pattern="[a-z0-9][a-z0-9\\-]{1,30}" aria-describedby="record-name-hint"></label>
          <p class="field-hint" id="record-name-hint">소문자, 숫자, 하이픈으로 입력하세요.</p>
        </section>
        <fieldset id="app-fields" hidden disabled>
          <section class="form-group">
            <label class="field"><span>표시 이름</span><input name="displayName" required></label>
            <label class="field"><span>앱 설명</span><textarea name="description" rows="2"></textarea></label>
          </section>
          <section class="form-group">
            <h3>접근 권한</h3>
            <label class="toggle"><input type="checkbox" name="enabled"><span>앱 활성화 <small>비활성 앱은 홈에서 숨겨집니다.</small></span></label>
            <label class="field"><span>볼 수 있는 사용자</span><select name="access"><option value="all">모든 로그인 사용자</option><option value="members">지정 멤버만</option></select></label>
            ${appMemberFields(user)}
          </section>
          <section class="form-group">
            <h3>연결 설정</h3>
            <label class="field"><span>앱 주소 (static upstream)</span><input type="url" name="staticUpstream" placeholder="https://app.internal.example.com"><small>앱 배포 전에는 비워둘 수 있습니다.</small></label>
            <label class="toggle" id="cleanup-option" hidden><input type="checkbox" name="autoCleanup" disabled><span>이전 리비전 자동 정리 <small id="cleanup-hint"></small></span></label>
            <fieldset><legend>연결할 API</legend><div class="api-options" id="api-options"></div></fieldset>
          </section>
        </fieldset>
        <fieldset id="api-fields" hidden disabled>
          <section class="form-group">
            <h3>연결 설정</h3>
            <label class="field"><span>API 주소</span><input type="url" name="upstream" required placeholder="https://api.example.com"></label>
            <label class="field"><span>개발용 API 주소</span><input type="url" name="devUpstream"><small>비워두면 개발 세션도 API 주소를 사용합니다.</small></label>
            <label class="field"><span>인증 범위 (scope)</span><textarea name="scopes" rows="3" required></textarea><small>한 줄에 하나씩 입력하세요.</small></label>
            <label class="field"><span>인증 방식</span><select name="auth"><option value="user">로그인 사용자 위임</option><option value="managed-identity">게이트웨이 관리 ID</option></select><small>관리 ID는 사용자 대신 게이트웨이 ID의 권한으로 API를 호출합니다.</small></label>
            <label class="field"><span>허용 작업</span><textarea name="operations" rows="2" placeholder="POST /responses"></textarea><small>"메서드 /경로"를 한 줄에 하나씩 입력하세요. 비워두면 모든 작업을 허용합니다.</small></label>
            <label class="toggle"><input type="checkbox" name="allowDevAttach"><span>개발 앱 연결 허용 <small>허용 작업을 명시한 관리 ID API에만 적용됩니다. 개발자가 자신이 멤버인 개발 앱에 이 API를 연결할 수 있습니다.</small></span></label>
          </section>
        </fieldset>
      </fieldset>
      <p class="notice error" id="editor-error" role="alert" hidden></p>
      <div class="editor-actions"><button class="button danger" type="button" id="delete-record" hidden>삭제</button><button class="button primary" type="submit" id="save-record">변경 저장</button></div>
    </form>
  </section>
</div>
<section id="members-list" class="directory-panel" hidden aria-label="멤버 디렉터리">
  <div class="panel-heading"><h2>멤버 디렉터리</h2><button class="button primary" type="button" id="directory-add">멤버 추가</button></div>
  <p>동일한 Entra 테넌트의 사용자 UPN과 Object ID를 등록합니다. 디렉터리 등록 자체로 앱 접근 권한을 부여하지는 않습니다.</p>
  <p id="directory-message" class="notice" role="status" hidden></p>
  <div class="table-panel"><table id="members"><thead><tr><th scope="col">UPN</th><th scope="col">Object ID</th><th scope="col">편집</th></tr></thead><tbody></tbody></table></div>
  <form id="directory-editor" class="editor-panel" hidden>
    <div class="panel-heading"><h3 id="directory-title">멤버 추가</h3><button class="button compact icon-button" type="button" id="directory-cancel" aria-label="멤버 편집 닫기" title="닫기">${icon('close')}</button></div>
    <fieldset id="directory-fields">
      <label class="field"><span>UPN</span><input name="upn" required autocomplete="off" placeholder="user@example.org"></label>
      <label class="field"><span>Object ID</span><input name="oid" autocomplete="off" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"></label>
      <p class="field-hint" id="directory-lookup-hint">OID를 비우면 Graph 조회가 필요합니다. 직접 입력할 때는 Entra 관리 센터에서 같은 테넌트의 UPN과 Object ID를 확인하세요.</p>
    </fieldset>
    <p id="directory-error" class="notice error" role="alert" hidden></p>
    <div class="editor-actions"><button class="button danger" type="button" id="directory-delete" hidden>삭제</button><button class="button primary" type="submit" id="directory-save">변경 저장</button></div>
  </form>
</section>
<dialog id="promote-dialog" aria-labelledby="promote-title">
  <form method="dialog" id="promote-form">
    <h2 id="promote-title">앱 등록</h2>
    <p>등록하면 운영 앱으로 전환되어 선택한 사용자가 접근할 수 있습니다.</p>
    <label class="field"><span>볼 수 있는 사용자</span><select name="access" id="promote-access"><option value="all">모든 로그인 사용자</option><option value="members">지정 멤버만</option></select></label>
    <div id="promote-policy" hidden>
      <label class="field" id="promote-member-field" hidden><span>운영 멤버 (복수 선택)</span><select id="promote-members" multiple></select></label>
      <label><input type="checkbox" id="promote-enabled" checked> 운영 앱 활성화</label>
    </div>
    <p class="notice error" id="promote-error" role="alert" hidden></p>
    <div class="editor-actions"><button class="button" type="button" id="promote-cancel">취소</button><button class="button primary icon-button" type="submit" id="promote-submit" aria-label="등록" title="등록">${icon('register')}</button></div>
  </form>
</dialog>
</main>` })
}
