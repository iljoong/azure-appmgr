const $ = id => document.getElementById(id)
const developer = document.body.dataset.mode === 'developer'
const groups = developer ? ['apps'] : ['apps', 'apis', 'members']
const filters = $('app-filters')
const filterValues = { 'app-search': '', 'app-type': '', 'app-enabled': '' }
let stage = 'all'
const editorPanel = $('editor-panel')
const editorHome = editorPanel.parentElement
const editorRow = document.createElement('tr')
editorRow.className = 'editor-row'
const editorCell = editorRow.insertCell()
const form = $('editor')
const appFields = $('app-fields')
const appIconFields = $('app-icon-fields')
const appIconPreview = $('app-icon-preview')
const apiFields = $('api-fields')
const sessionPanel = $('dev-sessions')
const promoteDialog = $('promote-dialog')
const nameInput = $('record-name')
const field = name => form.elements.namedItem(name)
const conflictText = '다른 사용자가 먼저 변경했습니다. 최신 내용을 불러왔습니다.'
let records
let kind = 'apps'
let editing
let promoting
let dirty = false
let busy = false
const directoryManager = developer ? undefined : window.createMemberDirectory({ call, message, failureText, isBusy: () => busy })
const memberPicker = window.createMemberPicker({
  root: $('app-members'),
  loadOptions: () => call('GET', 'member-directory/options'),
  onChange: () => { dirty = true },
  isBusy: () => busy || Boolean(directoryManager?.isBusy()),
})

const isApp = group => group === 'apps'
const recordKey = (group, record) => isApp(group) ? record.app : record.name
const recordTitle = (group, record) => isApp(group) ? record.displayName : record.name
const apiPath = (group, key) => `${developer ? 'dev/apps' : group === 'apis' ? 'apis' : 'apps'}/${encodeURIComponent(key)}`
const lines = value => value.split(/\r?\n/).map(line => line.trim()).filter(Boolean)

async function call(method, path, body, etag) {
  const headers = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (etag) headers['If-Match'] = etag
  const response = await fetch(`/gw/api/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}))
    const error = new Error(`${response.status} ${detail.code ?? ''}${detail.field ? ` (${detail.field})` : ''}`.trim())
    error.status = response.status
    error.code = detail.code
    error.activity = detail.activity
    error.field = detail.field
    throw error
  }
  return response.status === 204 ? undefined : response.json()
}

function message(id, text, error = false) {
  const target = $(id)
  target.textContent = text
  target.hidden = !text
  target.classList.toggle('error', error)
}

function activityText(activity) {
  if (activity.kind === 'failed') return `최근 작업 실패 · ${new Date(activity.failedAt).toLocaleString('ko-KR')}`
  const names = { routing: '라우팅 전환 검증 · 운영자 확정 필요', maintenance: '유지보수 중', deploy: '배포 중',
    promote: '승인 중', rollback: '롤백 중', delete: '삭제 중', settings: '설정 저장 중', refresh: '리비전 조회 중',
    cleanup: '자동 정리 중', deactivate: '비활성화 중', needsOperator: '운영자 확인 필요', unavailable: '작업 상태 조회 실패' }
  const start = activity.startedAt ? ` · ${new Date(activity.startedAt).toLocaleString('ko-KR')} 시작` : ''
  return `${names[activity.kind] ?? '변경 작업 중'}${activity.longRunning ? ' · 30분 이상 경과' : ''}${start}`
}

function failureText(error) {
  if (error.code === 'DEPLOYMENT_ACTIVE' && error.activity) return `${activityText(error.activity)} (DEPLOYMENT_ACTIVE)`
  if (error.code === 'APP_MIGRATION_REQUIRED') return '운영자가 이 앱의 배포 정책을 이관한 뒤 다시 저장하세요.'
  if (error.code === 'DEPLOYMENT_DISABLED') return '플랫폼 배포 정책에서 허용하지 않는 작업입니다. 운영자에게 확인하세요.'
  if (error.code === 'DEPLOYMENT_ACTIVE') return '이 앱의 다른 변경 작업이 진행 중이거나 운영자 확인이 필요합니다. 작업 상태를 확인한 뒤 다시 시도하세요. (DEPLOYMENT_ACTIVE)'
  if (error.code === 'REVISION_MISMATCH') return '등록 정보와 실제 트래픽이 다릅니다. 리비전을 새로고침하고 운영자에게 확인하세요. (REVISION_MISMATCH)'
  if (error.status === 409 && error.code === 'APP_EXISTS') return '이미 사용 중인 앱 ID입니다.'
  if (error.code === 'MEMBER_REQUIRED') return '본인 계정을 앱 멤버에 포함하세요.'
  if (error.code === 'MEMBER_MIGRATION_REQUIRED') return '숨겨진 멤버가 있어 기존 UPN만 삭제하면 권한이 남을 수 있습니다. 운영자가 멤버를 이관한 뒤 다시 삭제하세요.'
  if (error.code === 'INVALID_APP' && error.field === 'members') return '멤버 디렉터리에 등록된 사용자를 선택하세요. 관리자가 디렉터리를 변경했다면 다시 선택해 주세요.'
  const directoryErrors = {
    INVALID_MEMBER_DIRECTORY: '같은 Entra 테넌트의 올바른 UPN과 Object ID를 확인하세요.',
    MEMBER_DIRECTORY_CONFLICT: '이미 등록된 UPN 또는 Object ID입니다.',
    MEMBER_OID_REQUIRED: 'Graph 조회가 비활성입니다. Entra 관리 센터에서 확인한 Object ID를 입력하세요.',
    MEMBER_NOT_FOUND: 'Entra 테넌트에서 해당 UPN을 찾지 못했습니다. 게스트는 이 테넌트의 게스트 UPN을 입력하세요.',
    MEMBER_LOOKUP_FORBIDDEN: 'Graph 조회 권한이 없습니다. 운영자가 게이트웨이 관리 ID에 User.Read.All 애플리케이션 역할을 부여해야 합니다.',
    MEMBER_LOOKUP_UNAVAILABLE: 'Graph에서 신원을 확인하지 못했습니다. 잠시 후 다시 조회하거나 확인한 Object ID를 직접 입력하세요.',
    MEMBER_DIRECTORY_TOO_LARGE: '멤버 디렉터리 저장 용량을 초과했습니다.',
    REGISTRY_UNAVAILABLE: '저장소를 사용할 수 없습니다. 잠시 후 다시 불러오세요.',
  }
  if (directoryErrors[error.code]) return directoryErrors[error.code]
  if (error.code === 'API_REQUIRES_ADMIN') return '관리자에게 API 카탈로그에서 이 관리 ID API의 개발 앱 연결을 허용해 달라고 요청하세요.'
  if (error.code === 'INVALID_API' && error.field === 'allowDevAttach') return '개발 앱 연결을 허용하려면 관리 ID API의 허용 작업을 하나 이상 입력하세요.'
  return error.message
}

function cell(row, text, className = '') {
  const td = row.insertCell()
  td.textContent = text
  if (className) td.className = className
  return td
}

function emptyRow(cols, text) {
  const row = document.createElement('tr')
  const td = cell(row, text)
  td.colSpan = cols
  return row
}

function emptyText(group) {
  if (group === 'apis') return '등록된 API가 없습니다.'
  if (developer) return '개발 중인 앱이 없습니다.'
  return records.apps.length ? '조건에 맞는 앱이 없습니다.' : '등록된 앱이 없습니다.'
}

function setActionIcon(control, name, action, title) {
  control.classList.add('button', 'compact', 'icon-button')
  control.replaceChildren($(`icon-${name}`).content.cloneNode(true))
  control.title = action
  control.setAttribute('aria-label', `${title} ${action}`)
}

function revisionTable(items, cleanup) {
  const table = document.createElement('table')
  const header = table.createTHead().insertRow()
  for (const title of ['리비전', '역할', '보호 사유', '자동 정리 가능 시각 (UTC)', '트래픽', '활성', '복제본', '프로비저닝', '실행', '건강', '생성 (UTC)', 'Digest']) {
    const th = document.createElement('th')
    th.textContent = title
    header.append(th)
  }
  const body = table.createTBody()
  for (const item of items) {
    const line = body.insertRow()
    const roles = item.previous ? [...item.roles, '직전 PROD'] : item.roles
    const name = cell(line, item.name)
    if (cleanup?.targets.has(item.name)) name.append(cleanup.button([item.name], '비활성화'))
    for (const value of [roles.join(', ') || '—', item.protectedReason || '—', item.eligibleAt || '—',
      `${item.weight}%`, item.active == null ? null : item.active ? '예' : '아니요',
      item.replicas, item.provisioningState, item.runningState, item.healthState, item.createdAt, item.digest])
      cell(line, value ?? '미상')
  }
  return table
}

function revisionPanel(record, actions, group) {
  const key = record.app
  const toggle = document.createElement('button')
  toggle.type = 'button'
  setActionIcon(toggle, 'revisions', '리비전', record.displayName)
  toggle.setAttribute('aria-expanded', 'false')
  actions.append(toggle)
  const row = document.createElement('tr')
  row.hidden = true
  const panel = cell(row, '')
  panel.colSpan = 7
  const refresh = document.createElement('button')
  refresh.type = 'button'
  refresh.textContent = '새로고침'
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  const inventory = document.createElement('div')
  panel.append(refresh, status, inventory)
  const path = `dev/apps/${encodeURIComponent(key)}/revisions`
  const labels = { ready: '조회 완료', empty: '배포 기록 없음', refreshing: '갱신 중', stale: '갱신 실패 · 이전 목록',
    error: '조회 실패', mismatch: '실제 트래픽과 등록된 역할 불일치', blocked: '운영자 확인 필요' }
  let sequence = 0
  function cleanupActions(snapshot, current) {
    if (developer || !record.etag || snapshot.status !== 'ready' || snapshot.cleanupEnabled !== true) return
    const targets = new Set(snapshot.items.filter(item => item.active === true && item.canDeactivate === true && !item.protectedReason)
      .map(item => item.name))
    if (!targets.size) return
    function button(revisions, text) {
      const action = document.createElement('button')
      action.type = 'button'
      action.className = 'button compact danger'
      action.dataset.operation = 'deactivate'
      action.textContent = text
      action.addEventListener('click', () => {
        if (busy || !current() || !allowDiscard()) return
        if (!confirm(`${key}: 다음 리비전을 24시간 대기 없이 비활성화할까요?\n${revisions.join('\n')}`)) return
        mutate(async () => {
          const appPath = apiPath('apps', key)
          try {
            const { deploymentId } = await call('POST', `${appPath}/deactivate`, { revisions }, record.etag)
            if (await waitOperation(appPath, deploymentId))
              message('message', `${key} 리비전 비활성화 완료: ${revisions.join(', ')}`)
          } catch (error) {
            if (error.status !== 412) throw error
            await reload(group, key, false)
          } finally {
            if (current()) load(false)
          }
        }, 'message')
      })
      return action
    }
    return { targets, button }
  }
  async function load(requestRefresh) {
    const token = ++sequence
    const current = () => token === sequence && row.isConnected && !row.hidden
    refresh.disabled = true
    inventory.replaceChildren()
    status.textContent = requestRefresh ? labels.refreshing : '목록 조회 중'
    try {
      if (requestRefresh) await call('POST', `${path}/refresh`)
      for (let i = 0; i < 60 && current(); i++) {
        const snapshot = await call('GET', path)
        if (!current()) return
        status.textContent = `${labels[snapshot.status]} · 마지막 관측: ${snapshot.observedAt ?? '없음'}`
        const inactive = snapshot.items.filter(item => item.active === false)
        const cleanup = cleanupActions(snapshot, current)
        inventory.replaceChildren(revisionTable(snapshot.items.filter(item => item.active !== false), cleanup))
        if (cleanup) {
          const batch = [...cleanup.targets].slice(0, 50)
          const count = cleanup.targets.size > batch.length ? `전체 ${cleanup.targets.size}개 중 첫 ${batch.length}개` : batch.length
          inventory.prepend(cleanup.button(batch, `일괄 비활성화 (${count})`))
        }
        if (inactive.length) {
          const details = document.createElement('details')
          const summary = document.createElement('summary')
          summary.textContent = `비활성 리비전 (${inactive.length})`
          details.append(summary, revisionTable(inactive))
          inventory.append(details)
        }
        if (snapshot.status !== 'refreshing') return
        await new Promise(resolve => setTimeout(resolve, 2000))
      }
      if (current()) status.textContent = '갱신 대기 시간이 지났습니다. 다시 조회하세요.'
    } catch (error) {
      if (current()) status.textContent = failureText(error)
    } finally {
      if (current()) refresh.disabled = false
    }
  }
  refresh.addEventListener('click', () => load(true))
  toggle.addEventListener('click', () => {
    row.hidden = !row.hidden
    toggle.setAttribute('aria-expanded', String(!row.hidden))
    if (row.hidden) sequence++
    else load(false)
  })
  return row
}

function filteredApps() {
  const search = filterValues['app-search'].trim().toLowerCase()
  const type = filterValues['app-type']
  const enabled = filterValues['app-enabled']
  const matches = records.apps.filter(app =>
    (!type || (app.managed ? 'managed' : 'direct') === type) &&
    (!enabled || String(app.enabled) === enabled) &&
    [app.app, app.displayName, app.description].some(value => value?.toLowerCase().includes(search)))
  const dev = matches.filter(app => app.stage === 'dev').length
  const labels = { all: `전체 ${matches.length}`, live: `운영 ${matches.length - dev}`, dev: `개발 ${dev}` }
  for (const button of filters.querySelectorAll('[data-stage]')) {
    button.textContent = labels[button.dataset.stage]
    button.setAttribute('aria-pressed', String(stage === button.dataset.stage))
  }
  return matches.filter(app => stage === 'all' || (app.stage ?? 'live') === stage)
}

function deploymentStatus(record) {
  if (!record.managed) return '—'
  const { prodRevision, stageRevision, previousRevision } = record.revisions
  if (!prodRevision) return stageRevision ? '최초 승인 대기' : '미배포'
  if (!stageRevision || stageRevision === prodRevision) return '운영 중'
  return stageRevision === previousRevision ? '운영 중 · STAGE 이전 버전' : '운영 중 · STAGE 변경 있음'
}

function badgeCell(row, text, positive) {
  const badge = document.createElement('span')
  badge.className = positive ? 'badge positive' : 'badge'
  badge.textContent = text
  cell(row, '').append(badge)
}

function displayTable(group) {
  if (group === 'members') return
  const app = isApp(group)
  const visible = app && !developer ? filteredApps() : records[group]
  const rows = visible.flatMap(record => {
    const key = recordKey(group, record)
    const title = recordTitle(group, record)
    const row = document.createElement('tr')
    const label = cell(row, title, 'record-name')
    if (app) {
      const code = document.createElement('small')
      code.textContent = key
      label.append(code)
      cell(row, record.description || '—', developer ? '' : 'wide-column')
      if (developer) {
        badgeCell(row, record.enabled ? '활성' : '비활성', record.enabled)
        cell(row, record.access === 'members' ? '지정 멤버' : '모든 사용자', 'wide-column')
        cell(row, record.apis.join(', ') || '—', 'wide-column')
      } else badgeCell(row, record.stage === 'dev' ? '개발' : '운영', record.stage !== 'dev')
      badgeCell(row, record.managed ? '자동 배포' : '직접 배포', record.managed)
      if (!developer) {
        badgeCell(row, record.enabled ? '활성' : '비활성', record.enabled)
        const status = cell(row, deploymentStatus(record))
        if (record.routingMode) {
          const mode = document.createElement('small')
          mode.textContent = record.routingMode === 'revision' ? '리비전 직접 연결' : '기본 주소 연결'
          status.append(document.createElement('br'), mode)
        }
        if (record.activity) {
          const notice = document.createElement('strong')
          notice.textContent = activityText(record.activity)
          status.append(document.createElement('br'), notice)
        }
      }
    } else {
      cell(row, record.upstream)
      cell(row, record.scopes.join(' '), 'wide-column')
      cell(row, `${record.auth === 'managed-identity' ? '관리 ID' : '사용자 위임'} · ${record.operations ? record.operations.join(', ') : '전체 허용'}`, 'wide-column')
    }
    const actions = cell(row, '', 'row-actions')
    const edit = document.createElement('button')
    edit.type = 'button'
    edit.dataset.key = key
    setActionIcon(edit, 'edit', '편집', title)
    edit.setAttribute('aria-controls', 'editor-panel')
    edit.setAttribute('aria-expanded', 'false')
    edit.addEventListener('click', () => openEditor(record, edit))
    actions.append(edit)
    if (developer) {
      const preview = document.createElement('a')
      if (record.previewPath) preview.href = record.previewPath
      else if (!record.managed) preview.href = `/app/${encodeURIComponent(key)}/`
      else preview.setAttribute('aria-disabled', 'true')
      preview.target = '_blank'
      preview.rel = 'noopener noreferrer'
      setActionIcon(preview, 'play', '미리보기', title)
      actions.append(preview)
      const download = document.createElement('a')
      download.href = `/gw/api/${apiPath(group, key)}/app.config.json`
      download.download = 'app.config.json'
      setActionIcon(download, 'download', '설정 다운로드', title)
      actions.append(download)
    }
    if (!developer && record.revisions) {
      const { stageRevision, prodRevision, previousRevision, allowed } = record.revisions
      for (const [operation, text, revision] of [['promote', '승인', stageRevision], ['rollback', '롤백', previousRevision]]) {
        const button = document.createElement('button')
        button.type = 'button'
        setActionIcon(button, operation, text, title)
        button.dataset.operation = operation
        button.disabled = !allowed || !revision || revision === prodRevision
        button.title = button.disabled ? `${text} 가능한 리비전이 없습니다.` : `${text}: ${prodRevision ?? '미게시'} → ${revision}`
        button.addEventListener('click', () => {
          if (busy || !allowDiscard()) return
          if (!prodRevision) return openPromote(record, button)
          const effect = revision === stageRevision ? '이전 PROD를 STAGE로 교환합니다.' : '현재 STAGE를 유지합니다.'
          if (!confirm(`${key} ${text}: ${prodRevision} → ${revision}\n${effect}`)) return
          closeEditor()
          mutate(() => transition(record, operation, revision), 'message')
        })
        actions.append(button)
      }
    } else if (!developer && app && !record.managed && record.stage === 'dev') {
      const promote = document.createElement('button')
      promote.type = 'button'
      setActionIcon(promote, 'register', '등록', title)
      promote.addEventListener('click', () => openPromote(record, promote))
      actions.append(promote)
    }
    return app && record.managed && record.revisions?.allowed !== false ? [row, revisionPanel(record, actions, group)] : [row]
  })
  $(group).tBodies[0].replaceChildren(...(rows.length ? rows : [emptyRow(app ? 7 : 5, emptyText(group))]))
}

function showKind(group) {
  kind = group
  for (const tab of groups) {
    $(`${tab}-tab`).setAttribute('aria-pressed', String(kind === tab))
    $(`${tab}-list`).hidden = kind !== tab
  }
  filters.hidden = kind !== 'apps'
  $('add-record').hidden = kind !== 'apis'
  if (kind === 'members') directoryManager.show()
}

function setOptions(names) {
  const known = records.apis.map(api => api.name)
  const labels = [...new Set([...known, ...names])].map(name => {
    const label = document.createElement('label')
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.name = 'apis'
    checkbox.value = name
    checkbox.checked = names.includes(name)
    label.append(checkbox, known.includes(name) ? ` ${name}` : ` ${name} (카탈로그에 없음)`)
    return label
  })
  $('api-options').replaceChildren(...(labels.length ? labels : ['등록된 API가 없습니다.']))
}

function allowDiscard() {
  return (!dirty && !directoryManager?.isDirty()) || confirm('저장하지 않은 변경이 있습니다. 변경을 버릴까요?')
}

function markEditorTrigger(selection, expanded) {
  if (!selection) return
  const { trigger, key, title } = selection
  trigger.setAttribute('aria-expanded', String(expanded))
  if (!key) return
  setActionIcon(trigger, expanded ? 'collapse' : 'edit', expanded ? '접기' : '편집', title)
  trigger.closest('tr').classList.toggle('editing-row', expanded)
}

function closeEditor(restoreFocus = false) {
  const trigger = editing?.trigger
  markEditorTrigger(editing, false)
  editing = undefined
  dirty = false
  memberPicker.close()
  editorPanel.hidden = true
  if (editorRow.isConnected) {
    editorHome.append(editorPanel)
    editorRow.remove()
  }
  if (sessionPanel) sessionPanel.open = false
  if (restoreFocus) (trigger?.isConnected ? trigger : listFocusTarget()).focus()
}

function showAppIconPreview() {
  const base = $(`app-icon-shape-${nameInput.value}`)
  const fallback = base?.dataset.defaultColor ? base : $('app-icon-shape-grid')
  const shape = $(`app-icon-shape-${field('icon').value}`) ?? fallback
  const color = field('iconColor').value
  appIconPreview.className = `app-icon icon-color-${color === 'auto' ? fallback.dataset.defaultColor : color}`
  appIconPreview.replaceChildren(shape.content.cloneNode(true))
}

function fillForm(group, key, record) {
  dirty = false
  form.reset()
  const app = isApp(group)
  $('record-name-label').textContent = app ? '앱 ID' : 'API 이름'
  $('record-name-hint').textContent = key ? '저장된 ID는 변경할 수 없습니다.' : '소문자, 숫자, 하이픈으로 입력하세요.'
  nameInput.value = key ?? ''
  nameInput.readOnly = Boolean(key)
  $('editor-title').textContent = record ? `${recordTitle(group, record)} 편집` : $('add-record').textContent
  appFields.hidden = appFields.disabled = !app
  appIconFields.hidden = appIconFields.disabled = !app
  if (apiFields) apiFields.hidden = apiFields.disabled = app
  if (app) {
    field('icon').value = record?.icon ?? 'auto'
    field('iconColor').value = record?.iconColor ?? 'auto'
    showAppIconPreview()
    field('displayName').value = record?.displayName ?? ''
    field('description').value = record?.description ?? ''
    if (developer) {
      const info = record?.deploymentInfo
      $('deployment-info').hidden = !info
      $('deployment-info').textContent = info
        ? `${info.provisioning === 'manual' ? '수동 준비' : '자동 준비'} · 자동 정리 ${info.autoCleanup ? '켜짐' : '꺼짐'} · ${info.routing === 'revision' ? '리비전 직접 연결' : '기본 주소 연결'}`
        : ''
    } else {
      field('enabled').checked = record?.enabled ?? true
      field('access').value = record?.access ?? 'all'
      const policy = record?.managed && record.deploymentPolicy
      $('cleanup-option').hidden = !policy
      field('autoCleanup').checked = policy?.autoCleanup === true
      field('autoCleanup').disabled = !policy || (!record.canEnableCleanup && !policy.autoCleanup)
      if (policy) {
        const mode = policy.provisioning === 'manual' ? '수동 준비' : '자동 준비'
        const routing = record.routingMode === 'revision' ? '리비전 직접 연결' : '기본 주소 연결'
        $('cleanup-hint').textContent = `${mode} · ${routing} · ${record.canEnableCleanup
          ? '보호 기간이 지난 미사용 리비전을 비활성화합니다.' : '플랫폼 정책으로 자동 정리가 중지되어 있습니다.'}`
      }
    }
    memberPicker.setMembers(record?.members ?? (developer ? [$('app-members').dataset.selfUpn].filter(Boolean) : []))
    field('staticUpstream').value = record?.staticUpstream ?? ''
    field('staticUpstream').readOnly = Boolean(record?.managed)
    setOptions(record?.apis ?? [])
  } else {
    field('upstream').value = record?.upstream ?? ''
    field('devUpstream').value = record?.devUpstream ?? ''
    field('scopes').value = (record?.scopes ?? []).join('\n')
    field('auth').value = record?.auth ?? 'user'
    field('operations').value = (record?.operations ?? []).join('\n')
    field('allowDevAttach').checked = record?.allowDevAttach === true
    field('allowDevAttach').disabled = field('auth').value !== 'managed-identity'
  }
  if (sessionPanel) {
    sessionPanel.open = false
    sessionPanel.hidden = !key
    $('sessions').tBodies[0].replaceChildren()
    $('revoke').disabled = true
  }
  $('delete-record').hidden = !key || Boolean(record?.managed && (developer || record.revisions?.deleteAllowed !== true))
  message('editor-error', '')
  message('message', '')
}

function openEditor(record, trigger) {
  if (busy || !records || (!record && !developer && kind !== 'apis')) return
  const key = record && recordKey(kind, record)
  if (!allowDiscard()) return
  if (editing?.group === kind && editing.key === key) return closeEditor(true)
  markEditorTrigger(editing, false)
  editing = { group: kind, key, trigger, title: record && recordTitle(kind, record) }
  markEditorTrigger(editing, true)
  fillForm(kind, key, record)
  const table = $(kind)
  editorCell.colSpan = table.tHead.rows[0].cells.length
  if (record) trigger.closest('tr').after(editorRow)
  else table.tBodies[0].prepend(editorRow)
  if (!editorCell.contains(editorPanel)) editorCell.append(editorPanel)
  editorPanel.hidden = false
  if (record) $('editor-title').focus()
  else nameInput.focus()
}

function formRecord(group, key) {
  if (group === 'apis') return {
    name: key, upstream: field('upstream').value.trim(), devUpstream: field('devUpstream').value.trim() || null,
    scopes: lines(field('scopes').value),
    auth: field('auth').value,
    operations: lines(field('operations').value).length ? lines(field('operations').value) : null,
    allowDevAttach: field('auth').value === 'managed-identity' && field('allowDevAttach').checked,
  }
  const record = {
    app: key, displayName: field('displayName').value, description: field('description').value,
    icon: field('icon').value, iconColor: field('iconColor').value,
    members: memberPicker.getMembers(),
    apis: [...$('api-options').querySelectorAll('input:checked')].map(input => input.value),
    staticUpstream: field('staticUpstream').value.trim() || null,
  }
  if (!developer) {
    record.enabled = field('enabled').checked
    record.access = field('access').value
  }
  return record
}

function replaceRecord(group, saved) {
  const key = recordKey(group, saved)
  const index = records[group].findIndex(record => recordKey(group, record) === key)
  if (developer && saved.managed && index >= 0 && !Object.hasOwn(saved, 'previewPath')) saved.previewPath = records[group][index].previewPath
  if (index >= 0) records[group][index] = saved
  else records[group].push(saved)
}

function removeRecord(group, key) {
  records[group] = records[group].filter(record => recordKey(group, record) !== key)
}

// After a 412, load the latest record, then reopen the editor on it with a fresh etag.
async function reload(group, key, reopen) {
  closeEditor()
  try {
    replaceRecord(group, await call('GET', apiPath(group, key)))
  } catch (error) {
    if (error.status !== 404) {
      message('message', error.message, true)
      return
    }
    removeRecord(group, key)
    displayTable(group)
    message('message', `${conflictText} 해당 레코드는 더 이상 존재하지 않습니다.`, true)
    return
  }
  displayTable(group)
  const record = records[group].find(item => recordKey(group, item) === key)
  const trigger = $(group).querySelector(`button[data-key="${CSS.escape(key)}"]`)
  if (reopen && record && trigger) {
    openEditor(record, trigger)
    message('editor-error', conflictText, true)
  } else {
    message('message', conflictText, true)
  }
}

async function mutate(action, errorTarget = 'editor-error', conflict) {
  if (busy) return
  busy = true
  for (const id of ['record-fields', 'save-record', 'delete-record', 'cancel-edit']) $(id).disabled = true
  message(errorTarget, '')
  let stale = false
  try {
    await action()
  } catch (error) {
    if (conflict && error.status === 412) stale = true
    else message(errorTarget, failureText(error), true)
  } finally {
    busy = false
    for (const id of ['record-fields', 'save-record', 'delete-record', 'cancel-edit']) $(id).disabled = false
  }
  if (stale) await reload(conflict.group, conflict.key, true)
}

function listFocusTarget() {
  return !developer && kind === 'apps' ? $('app-search') : $('add-record')
}

function finish(group, text) {
  closeEditor()
  displayTable(group)
  message('message', text)
  listFocusTarget().focus()
}

filters?.addEventListener('input', ({ target }) => {
  if (busy || !allowDiscard()) {
    target.value = filterValues[target.id]
    return
  }
  closeEditor()
  filterValues[target.id] = target.value
  displayTable('apps')
})
filters?.addEventListener('click', ({ target }) => {
  const next = target.dataset.stage
  if (!next || next === stage || busy || !allowDiscard()) return
  closeEditor()
  stage = next
  displayTable('apps')
})

for (const tab of groups) $(`${tab}-tab`)?.addEventListener('click', () => {
  if (tab === kind || busy || directoryManager?.isBusy() || !allowDiscard()) return
  closeEditor()
  directoryManager?.close()
  showKind(tab)
  if (records) message('message', '')
})
$('add-record').addEventListener('click', event => openEditor(undefined, event.currentTarget))
$('cancel-edit').addEventListener('click', () => { if (!busy && allowDiscard()) closeEditor(true) })
form.addEventListener('input', event => {
  dirty = true
  if (!appIconFields.hidden && (event.target === nameInput || appIconFields.contains(event.target))) showAppIconPreview()
  if (apiFields && event.target === field('auth')) field('allowDevAttach').disabled = event.target.value !== 'managed-identity'
})
window.addEventListener('beforeunload', event => {
  if (dirty || directoryManager?.isDirty()) event.preventDefault()
})

form.addEventListener('submit', event => {
  event.preventDefault()
  if (!editing || busy) return
  const { group, key: original } = editing
  const key = original ?? nameInput.value
  if (!original && groups.some(name => isApp(name) === isApp(group) && records[name]?.some(record => recordKey(name, record) === key))) {
    message('editor-error', '이미 등록된 이름입니다. 기존 행에서 편집하세요.', true)
    nameInput.focus()
    return
  }
  const body = formRecord(group, key)
  const current = original && records[group].find(record => recordKey(group, record) === original)
  if (!developer && isApp(group) && current?.managed && current.deploymentPolicy &&
      field('autoCleanup').checked !== current.deploymentPolicy.autoCleanup) {
    body.deploymentPolicy = { autoCleanup: field('autoCleanup').checked }
  }
  mutate(async () => {
    const saved = original || !developer
      ? await call('PUT', apiPath(group, key), body, current?.etag)
      : await call('POST', 'dev/apps', body)
    replaceRecord(group, saved)
    finish(group, `${recordTitle(group, saved)} 저장을 완료했습니다.`)
  }, 'editor-error', original && { group, key })
})

$('delete-record').addEventListener('click', () => {
  if (!editing?.key || busy) return
  const { group, key } = editing
  const references = group === 'apis' ? records.apps.filter(app => app.apis.includes(key)) : []
  const warning = references.length ? ` ${references.map(app => app.displayName).join(', ')} 앱에서 이 API를 사용합니다.` : ''
  const current = records[group].find(record => recordKey(group, record) === key)
  const managed = current?.managed
  if (managed && (developer || current.revisions?.deleteAllowed !== true)) return
  if (!confirm(managed ? `${key}의 PROD와 STAGE, ACA 및 전체 리비전을 영구 삭제할까요?` : `${key} 레코드를 삭제할까요?${warning}`)) return
  mutate(async () => {
    const path = apiPath(group, key)
    const result = await call('DELETE', path, managed ? { confirm: key } : undefined, current?.etag)
    if (result?.deploymentId && !await waitOperation(path, result.deploymentId)) return
    removeRecord(group, key)
    finish(group, `${key} 레코드를 삭제했습니다.`)
  }, 'editor-error', { group, key })
})

const operationHints = {
  REVISION_PROBE_FAILED: '대상 리비전의 기동 상태와 HTML·JS 응답을 확인하세요.',
  ROUTE_PROBE_FAILED: '전환 경로 응답과 실제 트래픽을 확인하세요.',
  DRAIN_TIMEOUT: '진행 중인 요청이나 장기 연결을 확인하세요.',
  DELETE_PENDING: 'ACA 삭제가 아직 확인되지 않았습니다. 삭제를 반복하지 마세요.',
  REVISION_UNAVAILABLE: '대상 리비전이 존재하고 활성화 가능한지 확인하세요.',
  IMAGE_MISMATCH: '리비전 이미지와 등록된 digest를 대조하세요.',
  SETTINGS_CHANGED: '변경된 게시 설정을 검토한 뒤 다시 승인하세요.',
}

async function waitOperation(path, deploymentId) {
  const controls = document.querySelectorAll('button[data-operation]:enabled')
  for (const button of controls) button.disabled = true
  const names = { promote: '승인', rollback: '롤백', delete: '삭제', deactivate: '리비전 비활성화' }
  const phases = { queued: '대기 중', verifying: '리비전 검증 중', linking: '트래픽 전환 중', deploying: 'ACA 삭제 확인 중' }
  message('message', `작업을 접수했습니다: ${deploymentId}`)
  try {
    for (let i = 0; i < 120; i++) {
      await new Promise(resolve => setTimeout(resolve, 2000))
      const { operation, status, error } = await call('GET', `${path}/operations/${encodeURIComponent(deploymentId)}`).catch(() => {
        throw new Error(`작업 상태를 조회하지 못했습니다. 재요청 전에 운영자에게 확인하세요. 작업 ID: ${deploymentId}`)
      })
      if (status === 'succeeded') return true
      const name = names[operation] ?? '작업'
      if (['failed', 'needsOperator', 'expired'].includes(status)) {
        const state = status === 'needsOperator' ? '운영자 확인 필요' : status === 'expired' ? '만료' : '실패'
        const hint = operationHints[error] ?? '리비전과 작업 이력을 확인하세요.'
        throw new Error(`${name} ${state} (${error ?? status}): ${hint} 작업 ID: ${deploymentId}`)
      }
      const phase = operation === 'deactivate' && status === 'deploying' ? '비활성화 확인 중' : phases[status]
      message('message', `${name} · ${phase ?? '처리 중'} · ${deploymentId}`)
    }
    message('message', `아직 처리 중입니다. 작업을 반복하지 말고 잠시 후 새로고침하세요: ${deploymentId}`)
    return false
  } catch (error) {
    message('message', failureText(error), true)
    throw error
  } finally {
    for (const button of controls) button.disabled = false
  }
}

function measureTransition(app) {
  const targets = ['PROD', 'STAGE'].map((role, i) => ({
    role, path: `/app/${encodeURIComponent(app)}${i ? '-stage' : ''}/`, times: [], failed: 0, unavailable: 0, network: 0,
  }))
  const sample = async target => {
    const start = performance.now()
    try {
      const response = await fetch(target.path, { cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(5000) })
      await response.arrayBuffer()
      if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('text/html')) target.failed++
      if (response.status === 503) target.unavailable++
    } catch {
      target.network++
      target.failed++
    } finally {
      target.times.push(performance.now() - start)
    }
  }
  const tick = () => {
    for (const target of targets) {
      if (!target.pending) target.pending = sample(target).finally(() => { target.pending = null })
    }
  }
  message('transition-result', `${app} 응답 측정 중…`)
  tick()
  const timer = setInterval(tick, 1000)
  return async () => {
    clearInterval(timer)
    await Promise.all(targets.map(target => target.pending))
    const summary = targets.map(({ role, times, failed, unavailable, network }) => {
      times.sort((a, b) => a - b)
      const p95 = Math.ceil(times[Math.ceil(times.length * 0.95) - 1])
      return `${role} ${times.length}건 · 실패 ${failed}건 (${(100 * failed / times.length).toFixed(1)}%) · 503 ${unavailable}건 · 연결 오류 ${network}건 · p95 ${p95}ms`
    })
    message('transition-result', `${app} · ${summary.join(' / ')}`, targets.some(target => target.failed))
  }
}

async function transition(record, operation, revision, policy = {}) {
  const path = apiPath('apps', record.app)
  message('transition-result', '')
  const { deploymentId } = await call('POST', `${path}/${operation}`, { revision, ...policy }, record.etag)
  const stop = record.revisions?.prodRevision && $('measure-transition').checked ? measureTransition(record.app) : null
  try {
    if (!await waitOperation(path, deploymentId)) return
  } finally {
    await stop?.()
  }
  const saved = await call('GET', path)
  replaceRecord('apps', saved)
  displayTable('apps')
  message('message', `${record.app} 운영 전환 완료: ${revision}`)
}

function openPromote(record, trigger) {
  if (busy || !allowDiscard()) return
  closeEditor()
  promoting = { record, trigger }
  setActionIcon($('promote-submit'), record.managed ? 'promote' : 'register', record.managed ? '승인' : '등록', record.displayName)
  $('promote-title').textContent = record.managed ? `${record.app} 최초 승인: ${record.revisions.stageRevision}` : '앱 등록'
  $('promote-access').value = 'all'
  $('promote-policy').hidden = !record.managed
  $('promote-member-field').hidden = true
  $('promote-enabled').checked = true
  $('promote-members').required = false
  $('promote-members').replaceChildren()
  message('promote-error', '')
  promoteDialog.showModal()
}

if (promoteDialog) {
  $('promote-access').addEventListener('change', async () => {
    const selection = promoting
    const show = selection?.record.managed && $('promote-access').value === 'members'
    $('promote-member-field').hidden = !show
    $('promote-members').required = Boolean(show)
    if (!show || $('promote-members').options.length) return
    try {
      const { members } = await call('GET', 'member-directory/options')
      if (selection === promoting) $('promote-members').replaceChildren(...members.map(({ upn }) => new window.Option(upn, upn)))
    } catch (error) {
      if (selection === promoting) message('promote-error', failureText(error), true)
    }
  })
  $('promote-cancel').addEventListener('click', () => {
    if (!busy) promoteDialog.close()
  })
  promoteDialog.addEventListener('close', () => {
    if (!busy) promoting?.trigger.focus()
  })
  $('promote-form').addEventListener('submit', async event => {
    event.preventDefault()
    if (busy || !promoting) return
    const { record } = promoting
    const key = record.app
    busy = true
    $('promote-submit').disabled = $('promote-cancel').disabled = true
    message('promote-error', '')
    let stale = false
    try {
      if (record.managed) {
        const access = $('promote-access').value
        promoting = undefined
        promoteDialog.close()
        const members = access === 'members' ? Array.from($('promote-members').selectedOptions, option => option.value) : []
        await transition(record, 'promote', record.revisions.stageRevision, { access, members, enabled: $('promote-enabled').checked })
        return
      }
      const saved = await call('POST', `${apiPath('apps', key)}/promote`, { access: $('promote-access').value }, record.etag)
      replaceRecord('apps', saved)
      displayTable('apps')
      promoting = undefined
      promoteDialog.close()
      message('message', `${saved.displayName} 앱을 등록했습니다.`)
    } catch (error) {
      if (error.status === 412) stale = true
      else message(record.managed ? 'message' : 'promote-error', failureText(error), true)
    } finally {
      busy = false
      $('promote-submit').disabled = $('promote-cancel').disabled = false
    }
    if (stale) {
      promoteDialog.close()
      promoting = undefined
      await reload('apps', key, false)
    }
  })
}

async function showSessions(selection) {
  $('revoke').disabled = true
  $('sessions').tBodies[0].replaceChildren()
  message('session-message', '개발 세션을 불러오는 중입니다.')
  try {
    const sessions = await call('GET', `${apiPath('apps', selection.key)}/dev-sessions`)
    if (editing !== selection) return
    const rows = sessions.map(session => {
      const row = document.createElement('tr')
      cell(row, session.username)
      cell(row, new Date(session.createdAt).toLocaleString('ko-KR'))
      cell(row, new Date(session.expiresAt).toLocaleString('ko-KR'))
      return row
    })
    $('sessions').tBodies[0].replaceChildren(...rows)
    message('session-message', rows.length ? '' : '활성 개발 세션이 없습니다.')
    $('revoke').disabled = !rows.length
  } catch (error) {
    if (editing === selection) message('session-message', error.message, true)
  }
}

if (sessionPanel) {
  sessionPanel.addEventListener('toggle', () => {
    if (sessionPanel.open && editing?.key) showSessions(editing)
  })
  $('revoke').addEventListener('click', () => {
    if (!editing?.key || busy || !confirm('이 앱의 개발 세션을 모두 취소할까요?')) return
    const selection = editing
    const button = $('revoke')
    button.disabled = true
    mutate(async () => {
      await call('DELETE', `${apiPath('apps', selection.key)}/dev-sessions`)
      await showSessions(selection)
    }, 'session-message').then(() => { button.disabled = !$('sessions').tBodies[0].rows.length })
  })
}

Promise.all([call('GET', developer ? 'dev/apps' : 'apps'), call('GET', developer ? 'dev/apis' : 'apis')]).then(([apps, apis]) => {
  records = { apps, apis }
  for (const group of groups) displayTable(group)
  if (filters) filters.disabled = false
  $('add-record').disabled = false
}).catch(error => {
  message('message', error.message, true)
  for (const group of groups.filter(group => group !== 'members')) $(group).tBodies[0].replaceChildren(emptyRow(isApp(group) ? 7 : 5, '목록을 불러오지 못했습니다. 페이지를 새로고침하세요.'))
})
