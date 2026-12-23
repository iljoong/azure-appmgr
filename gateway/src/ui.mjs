import { isAdmin, isDeveloper } from './registry/registry.mjs'
import { appIconColors, appIcons, resolveAppIcon } from './app-icons.mjs'

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => entities[char])

const icons = {
  search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/>',
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
  settings: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2" fill="currentColor"/><circle cx="15" cy="17" r="2" fill="currentColor"/>',
  code: '<path d="m8 8-4 4 4 4m8-8 4 4-4 4m-2.5-11-3 14"/>',
  edit: '<path d="m14 6 4 4M4 20l5-.9L20 8l-4-4L5 15z"/>',
  collapse: '<path d="m6 15 6-6 6 6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  promote: '<path d="m5 12 4 4L19 6"/>',
  register: '<path d="M12 16V3m-6 6 6-6 6 6M4 15v5h16v-5"/>',
  rollback: '<path d="M9 4 3 10l6 6M3 10h11a6 6 0 0 1 6 6v4"/>',
  revisions: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M6 7v10M18 7v1c0 6-12 2-12 9"/>',
  play: '<path d="m7 4 13 8-13 8Z"/>',
  download: '<path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
}
export const icon = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${appIcons[name]?.[1] ?? icons[name]}</svg>`
const productName = 'ACA 앱 매니저'
const displayName = user => user.name?.trim() || user.username || '사용자'
const roleBadges = [['Gateway.Admin', 'Admin'], ['Gateway.Developer', 'Dev'], ['Gateway.User', 'User']]

function roles(user) {
  const assigned = Array.isArray(user.roles) ? user.roles : []
  const badges = roleBadges.filter(([role]) => assigned.includes(role))
    .map(([role, label]) => `<span class="badge role" title="${role}">${label}</span>`)
  return badges.length ? `<span class="profile-roles" aria-label="역할">${badges.join('')}</span>` : ''
}

function initials(user) {
  const words = (user.name?.trim() || user.username?.split('@')[0] || '').split(/\s+/)
  const letters = words.length > 1 ? words.slice(0, 2).map(word => [...word][0]) : [...words[0]].slice(0, 2)
  return letters.join('').toUpperCase() || 'U'
}

function header(user, page) {
  const alias = user ? escapeHtml(initials(user)) : ''
  return `<header class="topbar">
<a class="brand" href="/">${icon('grid')}<span>${productName}</span></a>
${user ? `<div class="top-actions">
${isDeveloper(user) ? `<a class="admin-link" href="/gw/dev"${page === 'developer' ? ' aria-current="page"' : ''}>${icon('code')} 개발자</a>` : ''}
${isAdmin(user) ? `<a class="admin-link" href="/gw/admin"${page === 'admin' ? ' aria-current="page"' : ''}>${icon('settings')} 관리자</a>` : ''}
<details class="account">
<summary aria-label="${escapeHtml(displayName(user))} 프로필">${alias}</summary>
<section class="profile" aria-label="프로필 메뉴">
<div class="profile-heading"><strong>프로필</strong><form method="post" action="/auth/logout"><button class="button compact" type="submit">로그아웃</button></form></div>
<div class="profile-identity"><span class="avatar" aria-hidden="true">${alias}</span><div><p class="profile-name"><strong>${escapeHtml(displayName(user))}</strong>${roles(user)}</p><p>${escapeHtml(user.username)}</p></div></div>
</section>
</details>
</div>` : ''}
</header>`
}

export function uiPage({ title, user, page, body }) {
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/gateway.css">
<script src="/gateway.js" defer></script>
${page ? '<script src="/member-picker.js" defer></script>' : ''}
${page === 'admin' ? '<script src="/member-directory.js" defer></script>' : ''}
${page ? `<script src="/gw/${page === 'admin' ? 'admin' : 'dev'}.js" defer></script>\n` : ''}</head>
<body${page ? ` data-mode="${page}"` : ''}>${header(user, page)}
${page ? ['edit', 'collapse', 'revisions', ...(page === 'admin' ? ['register', 'promote', 'rollback'] : ['play', 'download'])].map(name => `<template id="icon-${name}">${icon(name)}</template>`).join('') : ''}
${body}
</body></html>`
}

export function appIconFields() {
  const options = entries => entries.map(([value, label]) => `<option value="${value}">${label}</option>`).join('')
  const { shape, color } = resolveAppIcon({})
  const templates = Object.keys(appIcons).map(name => {
    const defaults = resolveAppIcon({ app: name })
    const defaultColor = defaults.shape === name ? defaults.color : ''
    return `<template id="app-icon-shape-${name}" data-default-color="${defaultColor}">${icon(name)}</template>`
  }).join('')
  return `<fieldset id="app-icon-fields" class="app-icon-fields" aria-label="아이콘" hidden disabled>
          <span id="app-icon-preview" class="app-icon icon-color-${color}" role="img" aria-label="아이콘 미리보기">${icon(shape)}</span>
          <select name="icon" aria-label="아이콘 모양"><option value="auto">모양: 자동</option>${options(Object.entries(appIcons).map(([name, [label]]) => [name, label]))}</select>
          <select name="iconColor" aria-label="아이콘 색상"><option value="auto">색상: 자동</option>${options(Object.entries(appIconColors))}</select>
          ${templates}
        </fieldset>`
}

export function appMemberFields(user, developer = false) {
  return `<div class="member-picker" id="app-members" data-self-upn="${escapeHtml(user.username)}" data-lock-self="${developer}">
    <div class="member-heading"><span>앱 멤버</span><button class="button compact icon-button" type="button" id="member-add" aria-label="앱 멤버 추가" title="앱 멤버 추가" aria-controls="member-selection" aria-expanded="false">${icon('plus')}</button></div>
    <ul class="member-lines" id="member-lines" aria-label="선택한 앱 멤버"></ul>
    <div class="member-selection" id="member-selection" hidden>
      <label class="field"><span>디렉터리 사용자 검색</span><input type="search" id="member-search" placeholder="UPN 검색" autocomplete="off"></label>
      <div class="member-options" id="member-options" aria-label="추가할 사용자"></div>
      <p id="member-status" role="status"></p><button class="button compact" type="button" id="member-retry" hidden>다시 불러오기</button>
    </div>
    <small>${developer ? '본인은 제거할 수 없습니다. ' : ''}+ 버튼으로 멤버 디렉터리의 사용자를 선택하세요. 디렉터리에 없는 사용자는 관리자에게 등록을 요청하세요. UPN 없는 기존 멤버는 표시되지 않으며 저장해도 유지됩니다.</small>
  </div>`
}

export function homePage(session, apps, listError) {
  const user = session?.user
  const body = user
    ? `<main class="shell home"><section class="greeting"><h1>${escapeHtml(displayName(user))} 님, 안녕하세요.</h1><p>업무에 필요한 앱을 한 곳에서 찾아보세요.</p></section>
<section aria-labelledby="apps-title"><div class="catalog-header"><h2 id="apps-title">내 앱</h2>
${apps.length ? `<label class="search" hidden>${icon('search')}<input type="search" aria-label="앱 이름 또는 설명 검색" placeholder="앱 이름 또는 설명 검색"></label>` : ''}</div>
${listError ? '<p class="empty" role="status">앱 목록을 불러올 수 없습니다. 잠시 후 새로고침하세요.</p>' : ''}
${!listError && !apps.length ? '<p class="empty">사용할 수 있는 앱이 없습니다.</p>' : ''}
${apps.length ? `<ul class="app-grid">${apps.map(app => {
    const { shape, color } = resolveAppIcon(app)
    return `<li data-app-card><a href="/app/${encodeURIComponent(app.app)}/" class="app-card">
<span class="app-icon icon-${shape} icon-color-${color}">${icon(shape)}</span>
<span class="app-card-copy"><strong>${escapeHtml(app.displayName)}</strong>${app.description ? `<span>${escapeHtml(app.description)}</span>` : ''}</span>${icon('arrow')}
</a></li>`
  }).join('')}</ul><p class="empty" id="no-app-results" role="status" hidden>검색에 맞는 앱이 없습니다.</p>` : ''}
</section></main>`
    : `<main class="shell greeting"><h1>${productName}</h1><p>Azure Container Apps에 호스팅된 앱을 한 곳에서 이용하고 관리하세요.</p><a class="button primary login-link" href="/auth/login">로그인</a></main>`
  return uiPage({ title: productName, user, body })
}
