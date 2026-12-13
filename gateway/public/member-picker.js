window.createMemberPicker = ({ root, loadOptions, onChange, isBusy }) => {
  const find = id => root.querySelector(`#${id}`)
  const list = find('member-lines')
  const add = find('member-add')
  const selection = find('member-selection')
  const search = find('member-search')
  const options = find('member-options')
  const status = find('member-status')
  const retry = find('member-retry')
  let members = []
  let directory = []
  let ready = false
  let generation = 0
  const self = root.dataset.selfUpn.toLowerCase()
  const lockSelf = root.dataset.lockSelf === 'true'
  const close = () => {
    generation++
    selection.hidden = true
    add.setAttribute('aria-expanded', 'false')
  }
  function renderOptions() {
    if (!ready) {
      options.replaceChildren()
      return
    }
    const selected = new Set(members.map(upn => upn.toLowerCase()))
    const query = search.value.trim().toLowerCase()
    const rows = directory.filter(({ upn }) => !selected.has(upn.toLowerCase()) && upn.toLowerCase().includes(query)).map(({ upn }) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'button compact member-option'
      button.dataset.upn = upn
      button.textContent = upn
      button.addEventListener('click', () => {
        if (isBusy() || !ready) return
        members.push(upn)
        renderMembers()
        onChange()
        close()
        add.focus()
      })
      return button
    })
    options.replaceChildren(...rows)
    if (!retry.hidden) return
    status.textContent = rows.length ? '' : '추가할 사용자가 없습니다.'
  }
  function renderMembers() {
    const rows = members.map(upn => {
      const row = document.createElement('li')
      row.className = 'member-line'
      row.dataset.memberUpn = upn
      const name = document.createElement('span')
      const own = lockSelf && upn.toLowerCase() === self
      name.textContent = own ? `${upn} (본인)` : upn
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'button compact icon-button'
      remove.textContent = '×'
      remove.dataset.removeUpn = upn
      remove.title = remove.ariaLabel = `${upn} 멤버 삭제`
      remove.disabled = own
      remove.addEventListener('click', () => {
        if (own || isBusy()) return
        members = members.filter(value => value.toLowerCase() !== upn.toLowerCase())
        renderMembers()
        onChange()
        add.focus()
      })
      row.append(name, remove)
      return row
    })
    list.replaceChildren(...rows)
    renderOptions()
  }
  async function load() {
    const version = ++generation
    directory = []
    ready = false
    retry.hidden = true
    options.replaceChildren()
    status.textContent = '디렉터리를 불러오는 중입니다.'
    try {
      const result = await loadOptions()
      if (version !== generation) return
      directory = result.members
      ready = true
      renderOptions()
    } catch {
      if (version !== generation) return
      directory = []
      options.replaceChildren()
      status.textContent = '디렉터리를 불러오지 못했습니다. 기존 앱 멤버는 유지됩니다.'
      retry.hidden = false
    }
  }
  add.addEventListener('click', () => {
    if (isBusy()) return
    if (!selection.hidden) return close()
    selection.hidden = false
    add.setAttribute('aria-expanded', 'true')
    search.value = ''
    search.focus()
    load()
  })
  retry.addEventListener('click', () => { if (!isBusy()) load() })
  search.addEventListener('input', renderOptions)
  search.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); close(); add.focus() }
    if (event.key === 'Enter') event.preventDefault()
  })
  return {
    setMembers(upns) {
      close()
      members = [...new Map(upns.map(upn => [upn.toLowerCase(), upn])).values()]
      directory = []
      ready = false
      retry.hidden = true
      renderMembers()
    },
    getMembers: () => [...members],
    close,
  }
}
