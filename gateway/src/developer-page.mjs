import { appIconFields, icon, uiPage } from './ui.mjs'

export const STARTER_TEMPLATE_URL = 'https://github.com/iljoong/azure-appmgr/releases/latest/download/starter-template.zip'

export function developerPage(user) {
  return uiPage({ title: '개발 중인 앱', user, page: 'developer', body: `
<main class="shell admin-page">
<div class="admin-heading">
  <div><h1>개발 중인 앱</h1><p>개발 중인 앱을 추가하고 관리합니다. 관리자가 등록하면 운영 앱으로 전환됩니다. 새 앱은 스타터 ZIP을 받은 뒤 앱의 설정 다운로드로 받은 app.config.json을 넣어 시작합니다.</p></div>
  <div class="heading-actions">
    <a class="button" href="${STARTER_TEMPLATE_URL}" rel="noopener noreferrer">스타터 ZIP 다운로드</a>
    <button class="button primary" type="button" id="add-record" aria-controls="editor-panel" aria-expanded="false" disabled>앱 추가</button>
  </div>
</div>
<p id="message" role="status" class="notice" hidden></p>
<div class="registry-list">
  <div class="table-panel" id="apps-list">
    <table id="apps">
      <thead><tr><th scope="col">표시 이름</th><th scope="col">설명</th><th scope="col">상태</th><th scope="col" class="wide-column">접근</th><th scope="col" class="wide-column">API</th><th scope="col" class="wide-column">앱 주소</th><th scope="col">편집</th></tr></thead>
      <tbody><tr><td colspan="7">앱 목록을 불러오는 중입니다.</td></tr></tbody>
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
        <fieldset id="app-fields" disabled>
          <section class="form-group">
            <label class="field"><span>표시 이름</span><input name="displayName" required></label>
            <label class="field"><span>앱 설명</span><textarea name="description" rows="2"></textarea></label>
          </section>
          <section class="form-group">
            <h3>개발 멤버</h3>
            <label class="field"><span>앱 멤버</span><textarea name="members" rows="2"></textarea><small>UPN을 한 줄에 하나씩 입력하세요. 본인은 항상 포함되며, 다른 사용자를 추가하려면 운영자가 해당 UPN을 멤버 디렉터리에 등록해야 합니다. UPN 없는 멤버는 표시되지 않으며 저장해도 유지됩니다. 해당 멤버를 변경하려면 운영자에게 요청하세요.</small></label>
          </section>
          <section class="form-group">
            <h3>연결 설정</h3>
            <label class="field"><span>앱 주소 (static upstream)</span><input type="url" name="staticUpstream" placeholder="https://app.internal.example.com"><small>앱 배포 전에는 비워둘 수 있습니다.</small></label>
            <fieldset><legend>연결할 API</legend><div class="api-options" id="api-options"></div></fieldset>
          </section>
        </fieldset>
      </fieldset>
      <p class="notice error" id="editor-error" role="alert" hidden></p>
      <div class="editor-actions"><button class="button danger" type="button" id="delete-record" hidden>삭제</button><button class="button primary" type="submit" id="save-record">변경 저장</button></div>
    </form>
    <details class="session-panel" id="dev-sessions" hidden>
      <summary>개발 세션</summary>
      <p id="session-message" role="status"></p>
      <div class="table-panel"><table id="sessions"><thead><tr><th scope="col">사용자</th><th scope="col">생성</th><th scope="col">만료</th></tr></thead><tbody></tbody></table></div>
      <button class="button danger compact" type="button" id="revoke" disabled>전체 취소</button>
    </details>
  </section>
</div>
</main>` })
}
