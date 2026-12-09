const htmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const escapeHtml = value => String(value).replace(/[&<>"']/g, char => htmlEntities[char])

const icons = {
  brand: '<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16"/>',
  laptop: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4M7 8h4"/>',
  shield: '<path d="m12 3 8 4v5c0 5-8 9-8 9s-8-4-8-9V7l8-4Z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  alert: '<path d="M12 3 2.5 20h19L12 3Z"/><path d="M12 10v4m0 3h.01"/>',
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
}
const icon = name => `<svg aria-hidden="true" viewBox="0 0 24 24">${icons[name]}</svg>`

const styles = `
:root { color-scheme: light; font-family: "Segoe UI", "Malgun Gothic", sans-serif; color: #182743; background: #eef3f8; font-synthesis: none; --muted: #5d6b80; --accent: #2447d8; --line: #dce4ef; --danger: #b43c35; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100svh; padding: 48px 24px 24px; }
.shell { max-width: 1040px; margin: 0 auto; }
.brand { display: flex; align-items: center; gap: 12px; font-size: 15px; font-weight: 650; }
.brand-icon { display: grid; place-items: center; width: 36px; height: 36px; background: var(--accent); color: white; border-radius: 11px; }
svg { display: block; width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
main { margin-top: 56px; overflow: hidden; border: 1px solid var(--line); border-radius: 24px; background: white; box-shadow: 0 16px 48px #18274308; }
.intro { padding: 40px 44px 30px; border-bottom: 1px solid var(--line); }
.status { display: inline-flex; align-items: center; gap: 8px; padding: 6px 11px; border: 1px solid var(--line); border-radius: 20px; font-size: 12px; font-weight: 600; color: var(--muted); }
.dot { width: 7px; height: 7px; background: #d08a12; border-radius: 50%; }
.failed .status { border-color: #f0cfcb; color: #96332c; background: #fff7f6; }
.failed .dot { background: var(--danger); }
h1 { margin: 20px 0 12px; font-size: clamp(26px, 4vw, 36px); letter-spacing: -1.3px; line-height: 1.3; font-weight: 700; }
p { margin: 0; line-height: 1.8; font-size: 14px; color: var(--muted); word-break: keep-all; overflow-wrap: anywhere; }
strong { color: #182743; }
.content { display: grid; grid-template-columns: 1fr 1fr; }
.connection { margin: 0; padding: 36px 44px; background: #f8faff; border-right: 1px solid var(--line); }
.endpoint { display: flex; align-items: center; gap: 14px; }
.endpoint-icon { display: grid; place-items: center; width: 44px; height: 44px; flex-shrink: 0; border: 1px solid var(--line); border-radius: 12px; background: white; color: var(--accent); }
.endpoint-label { font-size: 12px; color: var(--muted); }
.endpoint-name { margin: 5px 0 0; font-size: 17px; font-weight: 650; overflow-wrap: anywhere; }
.route { margin: 12px 0 12px 21px; padding: 13px 0 13px 35px; border-left: 2px dashed #b6c6e7; color: var(--muted); font-size: 12px; }
.details { margin: 26px 0 0; padding-top: 20px; border-top: 1px solid var(--line); }
.details div + div { margin-top: 14px; }
dt { font-size: 12px; color: var(--muted); }
dd { margin: 5px 0 0; font-size: 13px; overflow-wrap: anywhere; line-height: 1.6; }
code { font-family: Consolas, "Cascadia Mono", monospace; font-size: 12.5px; padding: 2px 6px; border-radius: 6px; background: #eef2f8; }
.steps { padding: 36px 36px 32px; }
h2 { margin: 0 0 22px; font-size: 15px; font-weight: 650; }
ol { list-style: none; padding: 0; margin: 0; display: grid; gap: 22px; counter-reset: step; }
li { counter-increment: step; position: relative; padding-left: 40px; }
li::before { content: counter(step); position: absolute; left: 0; top: 0; display: grid; place-items: center; width: 26px; height: 26px; border: 1px solid var(--line); border-radius: 50%; font-size: 12px; color: var(--accent); font-weight: 650; }
li strong { display: block; margin: 2px 0 5px; font-size: 14px; font-weight: 650; }
li p { font-size: 13px; line-height: 1.65; }
.problem { padding: 32px 44px; }
.problem .details { margin: 0; padding: 0; border: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 18px; }
.problem .details div + div { margin-top: 0; }
.hint { display: flex; gap: 12px; margin-top: 24px; padding: 16px 18px; border-left: 3px solid var(--danger); border-radius: 0 10px 10px 0; background: #fff3f1; }
.hint svg { width: 20px; height: 20px; flex-shrink: 0; color: var(--danger); margin-top: 3px; }
.hint p { color: #873e37; font-size: 13px; }
.actions { display: flex; align-items: center; justify-content: space-between; gap: 24px; padding: 26px 44px; border-top: 1px solid var(--line); }
.notice { display: flex; align-items: flex-start; gap: 9px; max-width: 420px; }
.notice svg { width: 17px; height: 20px; flex-shrink: 0; color: #18775b; margin-top: 1px; }
.notice p { font-size: 12px; line-height: 1.7; }
.buttons { display: flex; gap: 10px; flex-shrink: 0; }
form { margin: 0; }
.button { display: inline-flex; align-items: center; justify-content: center; gap: 12px; min-height: 48px; padding: 12px 22px; border: 1px solid var(--line); border-radius: 10px; background: white; color: #182743; font: inherit; font-size: 14px; font-weight: 650; text-decoration: none; cursor: pointer; }
.button:hover { background: #f4f7fc; }
.button.primary { border-color: var(--accent); background: var(--accent); color: white; }
.button.primary:hover { background: #1b37ae; border-color: #1b37ae; }
.button svg { width: 18px; height: 18px; }
:focus-visible { outline: 3px solid #2447d8; outline-offset: 4px; }
footer { display: flex; justify-content: space-between; gap: 24px; margin-top: 22px; font-size: 12px; color: var(--muted); line-height: 1.7; }
footer span:last-child { text-align: right; }
@media (max-width: 720px) {
  body { padding: 24px 16px; }
  main { margin-top: 28px; border-radius: 18px; }
  .intro, .problem { padding: 28px 24px 24px; }
  .content { grid-template-columns: 1fr; }
  .connection { padding: 28px 24px; border-right: 0; border-bottom: 1px solid var(--line); }
  .steps { padding: 28px 24px; }
  .actions { padding: 24px; flex-direction: column-reverse; align-items: stretch; gap: 18px; }
  .buttons { flex-direction: column-reverse; }
  .button { width: 100%; }
  footer { flex-direction: column; gap: 6px; }
  footer span:last-child { text-align: left; }
}
@media (forced-colors: active) {
  .dot { background: CanvasText; }
  .button { border: 2px solid ButtonText; }
}`

function layout({ title, status, failed = false, heading, lead, body }) {
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · 게이트웨이</title>
<style>${styles}</style>
</head>
<body>
<div class="shell">
  <header class="brand"><span class="brand-icon">${icon('brand')}</span><span>게이트웨이 개발 연결</span></header>
  <main class="${failed ? 'failed' : 'pending'}">
    <section class="intro" aria-labelledby="page-title">
      <span class="status"><span class="dot" aria-hidden="true"></span>${escapeHtml(status)}</span>
      <h1 id="page-title">${escapeHtml(heading)}</h1>
      <p>${lead}</p>
    </section>
${body}
  </main>
  <footer><span>이 화면은 게이트웨이에서 표시됩니다.</span><span>로컬 개발 연결은 본인이 시작한 경우에만 승인하세요.</span></footer>
</div>
</body>
</html>`
}

export function pairConsentPage({ app, port, username, hidden }) {
  const name = escapeHtml(app.displayName)
  const local = `localhost:${escapeHtml(port)}`
  const description = app.description ? `\n          <div><dt>앱 설명</dt><dd>${escapeHtml(app.description)}</dd></div>` : ''
  const fields = Object.entries(hidden).map(([key, value]) => `<input type="hidden" name="${key}" value="${escapeHtml(value)}">`).join('')
  return layout({
    title: '로컬 개발 연결',
    status: '승인 대기 중',
    heading: '로컬 개발 서버 연결을 승인할까요?',
    lead: `<strong>${name}</strong> 앱을 <strong>${local}</strong>의 개발 서버와 연결합니다.<br>승인하면 개발 서버가 <strong>${escapeHtml(username)}</strong> 계정으로 API를 호출할 수 있어요.`,
    body: `    <div class="content">
      <section class="connection" aria-label="연결 정보">
        <div class="endpoint"><span class="endpoint-icon">${icon('laptop')}</span><div><div class="endpoint-label">로컬 개발 서버</div><div class="endpoint-name">${local}</div></div></div>
        <div class="route">승인하면 연결</div>
        <div class="endpoint"><span class="endpoint-icon">${icon('shield')}</span><div><div class="endpoint-label">게이트웨이 앱</div><div class="endpoint-name">${name}</div></div></div>
        <dl class="details">
          <div><dt>앱 ID</dt><dd><code>${escapeHtml(app.app)}</code></dd></div>${description}
          <div><dt>계정</dt><dd>${escapeHtml(username)}</dd></div>
        </dl>
      </section>
      <section class="steps" aria-labelledby="steps-title">
        <h2 id="steps-title">승인하면 이렇게 돼요</h2>
        <ol>
          <li><strong>개발 서버로 돌아가기</strong><p>승인하면 ${local}로 자동으로 돌아가 연결을 마칩니다.</p></li>
          <li><strong>내 계정으로 API 호출</strong><p>개발 서버의 API 요청이 게이트웨이를 거쳐 실제 API로 전달됩니다.</p></li>
          <li><strong>일정 시간 후 자동 만료</strong><p>2시간 동안 사용하지 않거나 12시간이 지나면 연결이 끝납니다. 로그아웃하면 바로 끊어집니다.</p></li>
        </ol>
      </section>
    </div>
    <div class="actions">
      <div class="notice">${icon('lock')}<p>본인이 시작하지 않은 연결 요청이라면 승인하지 말고 취소하세요.</p></div>
      <div class="buttons">
        <a class="button" href="/">취소</a>
        <form method="post" action="/dev/pair">${fields}<button class="button primary" type="submit">연결 승인${icon('arrow')}</button></form>
      </div>
    </div>`,
  })
}

export function pairErrorPage({ heading, message, hint, code, details = [] }) {
  const rows = [['오류 코드', `<code>${escapeHtml(code)}</code>`], ...details.map(([label, value]) => [label, escapeHtml(value)])]
  return layout({
    title: heading,
    status: '연결할 수 없음',
    failed: true,
    heading,
    lead: escapeHtml(message),
    body: `    <section class="problem" aria-label="오류 정보">
      <dl class="details">${rows.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join('')}</dl>
      <div class="hint">${icon('alert')}<p>${escapeHtml(hint)}</p></div>
    </section>
    <div class="actions">
      <div class="notice">${icon('lock')}<p>문제가 계속되면 게이트웨이 관리자에게 오류 코드를 알려 주세요.</p></div>
      <div class="buttons"><a class="button primary" href="/">게이트웨이 홈으로</a></div>
    </div>`,
  })
}
