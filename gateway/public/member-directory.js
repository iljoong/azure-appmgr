window.createMemberDirectory = ({ call, message, failureText, isBusy }) => {
  const find = id => document.getElementById(id)
  const form = find('directory-editor')
  const field = name => form.elements.namedItem(name)
  let directory
  let editing
  let trigger
  let dirty = false
  let busy = false
  function close(restoreFocus = false) {
    form.hidden = true
    dirty = false
    editing = undefined
    if (restoreFocus) (trigger?.isConnected ? trigger : find('directory-add')).focus()
  }
  function open(member, button) {
    if (busy || isBusy() || !directory || (dirty && !confirm('저장하지 않은 멤버 변경을 버릴까요?'))) return
    editing = member
    trigger = button
    dirty = false
    form.reset()
    field('upn').value = member?.upn ?? ''
    field('oid').value = member?.oid ?? ''
    field('oid').readOnly = Boolean(member)
    find('directory-delete').hidden = !member
    find('directory-title').textContent = member ? '멤버 편집' : '멤버 추가'
    find('directory-lookup-hint').textContent = member
      ? 'Object ID는 변경할 수 없습니다. UPN 변경은 기존 앱 멤버를 자동 변경하지 않습니다.'
      : directory.graphEnabled
        ? 'Object ID를 비우면 Microsoft Graph에서 UPN으로 조회합니다. 직접 입력할 때는 동일 테넌트의 신원을 확인하세요.'
        : 'Graph 조회가 비활성입니다. Entra 관리 센터에서 같은 테넌트의 UPN과 Object ID를 확인하여 둘 다 입력하세요.'
    message('directory-error', '')
    form.hidden = false
    field('upn').focus()
  }
  function render() {
    const rows = directory.members.map(member => {
      const row = document.createElement('tr')
      for (const text of [member.upn, member.oid]) row.insertCell().textContent = text
      const edit = document.createElement('button')
      edit.type = 'button'
      edit.className = 'button compact icon-button'
      edit.dataset.oid = member.oid
      edit.title = edit.ariaLabel = `${member.upn} 편집`
      edit.append(find('icon-edit').content.cloneNode(true))
      edit.addEventListener('click', () => open(member, edit))
      row.insertCell().append(edit)
      return row
    })
    if (!rows.length) {
      const row = document.createElement('tr')
      const cell = row.insertCell()
      cell.colSpan = 3
      cell.textContent = '등록된 멤버가 없습니다.'
      rows.push(row)
    }
    find('members').tBodies[0].replaceChildren(...rows)
  }
  async function show() {
    find('directory-add').disabled = true
    message('directory-message', '디렉터리를 불러오는 중입니다.')
    try {
      directory = await call('GET', 'member-directory')
      render()
      message('directory-message', '')
      find('directory-add').disabled = false
    } catch (error) {
      directory = undefined
      message('directory-message', failureText(error), true)
    }
  }
  async function mutate(method) {
    if (busy || isBusy() || !directory) return
    busy = true
    let restoreFocus = false
    for (const id of ['directory-fields', 'directory-save', 'directory-delete', 'directory-cancel', 'directory-add']) find(id).disabled = true
    message('directory-error', '')
    try {
      const body = method === 'DELETE' ? undefined : {
        upn: field('upn').value.trim(),
        ...(!editing && field('oid').value.trim() && { oid: field('oid').value.trim() }),
      }
      directory = await call(method, `member-directory${editing ? `/${encodeURIComponent(editing.oid)}` : ''}`, body, directory.etag)
      close()
      render()
      restoreFocus = true
      message('directory-message', method === 'DELETE' ? '디렉터리 멤버를 삭제했습니다. 기존 앱 접근 권한은 유지됩니다.' : '멤버 디렉터리를 저장했습니다.')
    } catch (error) {
      if (error.status === 412) {
        close()
        await show()
        message('directory-message', '다른 관리자가 먼저 변경했습니다. 최신 디렉터리를 확인하고 다시 편집하세요.', true)
      } else message('directory-error', failureText(error), true)
    } finally {
      busy = false
      for (const id of ['directory-fields', 'directory-save', 'directory-delete', 'directory-cancel', 'directory-add']) find(id).disabled = false
      find('directory-add').disabled = !directory
      if (restoreFocus) find('directory-add').focus()
    }
  }
  form.addEventListener('input', () => { dirty = true })
  form.addEventListener('submit', event => { event.preventDefault(); mutate(editing ? 'PUT' : 'POST') })
  find('directory-add').addEventListener('click', event => open(undefined, event.currentTarget))
  find('directory-cancel').addEventListener('click', () => {
    if (!busy && (!dirty || confirm('저장하지 않은 멤버 변경을 버릴까요?'))) close(true)
  })
  find('directory-delete').addEventListener('click', () => {
    if (!busy && editing && confirm('디렉터리에서 삭제할까요? 기존 앱의 멤버 권한은 취소되지 않습니다.')) mutate('DELETE')
  })
  return { show, close, isDirty: () => dirty, isBusy: () => busy }
}
