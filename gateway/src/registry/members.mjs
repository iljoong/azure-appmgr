export const guid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const isUpn = value => typeof value === 'string' && value.length <= 320 && /^[^@\s,;]+@[^@\s,;]+$/u.test(value)
const invalid = () => Object.assign(new Error('Invalid or unresolved app member'), { code: 'INVALID_APP', field: 'members' })

export function memberLabel(member) {
  const label = typeof member === 'string' ? member : member.upn
  return isUpn(label) ? label : null
}

export function memberForUser(user) {
  const upn = user?.username || user?.upn
  if (!guid.test(user?.oid)) return null
  return { oid: user.oid.toLowerCase(), upn: isUpn(upn) ? upn : null }
}

export function matchesOid(members, oid) {
  if (typeof oid !== 'string' || !oid) return false
  return members.some(m => (typeof m === 'string' ? m : m.oid).toLowerCase() === oid.toLowerCase())
}

export function validateMembers(input = []) {
  if (!Array.isArray(input)) throw invalid()
  const aliases = new Set()
  const legacy = new Set()
  return input.map(m => {
    if (typeof m === 'string' && m.length) {
      if (aliases.has(m.toLowerCase())) throw invalid()
      legacy.add(m.toLowerCase())
      return m
    }
    if (!m || typeof m !== 'object' || typeof m.oid !== 'string' || !guid.test(m.oid)
      || (m.upn !== null && !isUpn(m.upn)) || Object.keys(m).some(k => k !== 'oid' && k !== 'upn')) throw invalid()
    for (const key of [m.oid, m.upn].filter(Boolean).map(s => s.toLowerCase())) {
      if (aliases.has(key) || legacy.has(key)) throw invalid()
      aliases.add(key)
    }
    return { oid: m.oid.toLowerCase(), upn: m.upn }
  })
}

export function validateDirectory(input) {
  const members = validateMembers(input)
  if (members.some(m => typeof m === 'string' || !m.upn)) throw invalid()
  return members
}

// Only server-owned identities may resolve a new label. An ordinary form save is not a migration.
export function reconcileMembers(input, existing = [], known = []) {
  if (input === undefined) return [...existing]
  if (!Array.isArray(input) || input.some(m => !isUpn(m))) throw invalid()
  const existingByUpn = new Map(existing.filter(memberLabel).map(m => [memberLabel(m).toLowerCase(), m]))
  const requested = new Set(input.map(s => s.toLowerCase()))
  if (existing.some(m => !memberLabel(m)) &&
      existing.some(m => typeof m === 'string' && memberLabel(m) && !requested.has(m.toLowerCase()))) {
    throw Object.assign(new Error('Resolve hidden identities before revoking a legacy UPN'), { code: 'MEMBER_MIGRATION_REQUIRED' })
  }
  const result = []
  for (const key of requested) {
    const stored = existingByUpn.get(key)
    if (stored) {
      if (typeof stored === 'string' || !matchesOid(result, stored.oid)) result.push(stored)
      continue
    }
    const candidates = known.filter(m => typeof m === 'object' && m?.upn?.toLowerCase() === key && guid.test(m.oid))
    if (!candidates.length || new Set(candidates.map(m => m.oid.toLowerCase())).size !== 1) throw invalid()
    const member = candidates[0]
    const sameOid = result.findIndex(item => typeof item === 'object' && item.oid.toLowerCase() === member.oid.toLowerCase())
    if (sameOid >= 0) result[sameOid] = member
    else result.push(member)
  }
  // The form cannot remove identities it cannot display. Resolution to the same OID replaces the hidden entry.
  for (const hidden of existing.filter(m => !memberLabel(m))) {
    const id = typeof hidden === 'string' ? hidden : hidden.oid
    if (!matchesOid(result, id)) result.push(hidden)
  }
  return validateMembers(result)
}
