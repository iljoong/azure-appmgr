import { fail, handleError, ifMatch, json, methodNotAllowed, readJson } from './http.mjs'
import { guid, memberLabel, validateDirectory } from './registry/members.mjs'
import { isAdmin, isDeveloper } from './registry/registry.mjs'

export async function handleMemberDirectory(req, res, pathname, { caller, registry, config, lookupMember, log }) {
  const user = caller.session.user
  const options = pathname === '/gw/api/member-directory/options'
  if (options ? !isDeveloper(user) : !isAdmin(user)) return fail(res, 403, options ? 'DEVELOPER_REQUIRED' : 'ADMIN_REQUIRED')
  const match = /^\/gw\/api\/member-directory(?:\/([^/]+))?$/.exec(pathname)
  if (!match) return fail(res, 404, 'NOT_FOUND')
  const oid = match[1]?.toLowerCase()
  if (!options && oid && !guid.test(oid)) return fail(res, 404, 'NOT_FOUND')
  const respond = (status, record) => json(res, status, { ...record, graphEnabled: Boolean(config.memberGraphEnabled) }, { ETag: record.etag })
  try {
    if (options) {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      return json(res, 200, { members: (await registry.getMemberDirectory()).members.map(({ upn }) => ({ upn })) })
    }
    if (req.method === 'GET' && !oid) return respond(200, await registry.getMemberDirectory())
    if (oid ? !['PUT', 'DELETE'].includes(req.method) : req.method !== 'POST') {
      return methodNotAllowed(res, oid ? 'PUT, DELETE' : 'GET, POST')
    }
    const etag = ifMatch(req)
    if (!etag) return fail(res, 428, 'PRECONDITION_REQUIRED')
    const current = await registry.getMemberDirectory()
    if (current.etag !== etag) return fail(res, 412, 'RECORD_MODIFIED')
    const existing = oid && current.members.find(member => member.oid === oid)
    if (oid && !existing) return fail(res, 404, 'NOT_FOUND')
    let member
    if (req.method !== 'DELETE') {
      const body = await readJson(req)
      const allowed = oid ? ['upn'] : ['upn', 'oid']
      if (Object.keys(body).some(key => !allowed.includes(key)) || !memberLabel(body.upn) ||
          (body.oid !== undefined && !guid.test(body.oid))) return fail(res, 400, 'INVALID_MEMBER_DIRECTORY')
      member = { oid: oid ?? body.oid?.toLowerCase(), upn: body.upn }
      if (!member.oid) {
        if (!config.memberGraphEnabled || !lookupMember) return fail(res, 400, 'MEMBER_OID_REQUIRED')
        member = await lookupMember(body.upn)
      }
      try { validateDirectory([member]) } catch { return fail(res, 400, 'INVALID_MEMBER_DIRECTORY') }
      if (current.members.some(item => item !== existing &&
          (item.oid === member.oid || item.upn.toLowerCase() === member.upn.toLowerCase()))) {
        return fail(res, 409, 'MEMBER_DIRECTORY_CONFLICT')
      }
    }
    const members = existing
      ? current.members.flatMap(item => item === existing ? (member ? [member] : []) : [item])
      : [...current.members, member]
    const saved = await registry.saveMemberDirectory(members, etag)
    const action = req.method === 'POST' ? 'create' : req.method === 'PUT' ? 'update' : 'delete'
    log(JSON.stringify({ audit: 'registry', actor: user.username, action: `${action}-member-directory`, target: oid ?? member.oid }))
    return respond(req.method === 'POST' ? 201 : 200, saved)
  } catch (error) {
    return handleError(res, error)
  }
}
