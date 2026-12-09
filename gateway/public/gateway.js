const account = document.querySelector('.account')
if (account) {
  document.addEventListener('click', event => {
    if (!account.contains(event.target)) account.open = false
  })
  account.addEventListener('keydown', event => {
    if (event.key === 'Escape' && account.open) {
      account.open = false
      account.querySelector('summary').focus()
    }
  })
}

const search = document.querySelector('.search')
if (search) {
  const input = search.querySelector('input')
  const cards = [...document.querySelectorAll('[data-app-card]')].map(card => ({
    card, text: [...card.querySelector('.app-card-copy').children].map(part => part.textContent).join(' ').toLowerCase(),
  }))
  const empty = document.getElementById('no-app-results')
  search.hidden = false
  const filter = () => {
    const query = input.value.trim().toLowerCase()
    let matches = 0
    for (const { card, text } of cards) {
      card.hidden = !text.includes(query)
      if (!card.hidden) matches += 1
    }
    empty.hidden = matches > 0
  }
  input.addEventListener('input', filter)
  filter()
}
