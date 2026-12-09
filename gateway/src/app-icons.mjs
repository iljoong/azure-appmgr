export const appIcons = {
  grid: ['격자', '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'],
  dashboard: ['차트', '<path d="M4 20V4m0 16h16M8 16v-4m4 4V8m4 8v-6m4 6V6"/>'],
  todos: ['체크리스트', '<rect x="5" y="4" width="14" height="16" rx="2"/><path d="m8 10 1.5 1.5L12 9m2 2h2m-8 5h8"/>'],
  sample: ['플라스크', '<path d="M9 3h6m-5 0v7l-4.9 8a2 2 0 0 0 1.7 3h10.4a2 2 0 0 0 1.7-3L14 10V3M8 15h8"/>'],
  folder: ['폴더', '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'],
  document: ['문서', '<path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6"/>'],
  database: ['데이터베이스', '<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0"/>'],
  calendar: ['일정', '<rect x="4" y="5" width="16" height="16" rx="2"/><path d="M8 3v4m8-4v4M4 10h16m-12 5h2m4 0h2m-8 3h2"/>'],
  people: ['사용자', '<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2m1-15a3 3 0 0 1 0 6m2 3a5 5 0 0 1 3 4v2"/>'],
  chat: ['대화', '<path d="M4 5h16v12H9l-5 4zM8 9h8m-8 4h6"/>'],
  monitor: ['모니터링', '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4M6 11h3l2-3 2 5 2-2h3"/>'],
  shield: ['보안', '<path d="m12 3 7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6zM9 12l2 2 4-4"/>'],
  globe: ['웹', '<circle cx="12" cy="12" r="8"/><ellipse cx="12" cy="12" rx="3" ry="8"/><path d="M4 12h16"/>'],
  spark: ['별빛', '<path d="m12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4z"/>'],
  box: ['패키지', '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9m-4-15.75 8 4.5"/>'],
}

export const appIconColors = {
  purple: '보라', blue: '파랑', green: '초록', amber: '황갈색', rose: '장미', slate: '회색',
}

const defaultColors = new Map([['dashboard', 'blue'], ['todos', 'green'], ['sample', 'amber']])

export function resolveAppIcon(app) {
  const defaultColor = defaultColors.get(app.app)
  return {
    shape: Object.hasOwn(appIcons, app.icon) ? app.icon : defaultColor ? app.app : 'grid',
    color: Object.hasOwn(appIconColors, app.iconColor) ? app.iconColor : defaultColor ?? 'purple',
  }
}
