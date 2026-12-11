import { randomUUID } from 'node:crypto'
import { createParser, limits, validDeadline } from './parser.js'
import { openStore } from './store.js'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const sources = ['text', 'file', 'email', 'manual']
const invalid = (reply, message) => reply.code(400).send({ message })
const expired = reply => reply.code(410).send({ message: '导入已取消或过期，请重新录入。' })

export async function importRoutes(app, options) {
  const { databaseUrl, directory, gateway } = options
  const parse = createParser(gateway)
  let opening
  function store() {
    opening ??= openStore({ databaseUrl, directory }).catch(error => {
      opening = undefined
      throw error
    })
    return opening
  }
  app.addHook('onClose', async () => {
    if (opening) await (await opening).close()
  })
  app.decorateRequest('owner', null)
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const cookie = req.headers.cookie?.match(/(?:^|;\s*)scheduler_owner=([^;]+)/)?.[1]
    if (uuid.test(cookie)) req.owner = cookie
    else {
      req.owner = randomUUID()
      reply.header('Set-Cookie', 'scheduler_owner=' + req.owner + '; Path=/api; HttpOnly; SameSite=Strict; Max-Age=31536000')
    }
  })

  app.get('/api/assignments', async req => ({
    assignments: await (await store()).list(req.owner),
    aiAvailable: Boolean(gateway?.url && gateway?.model),
  }))

  app.post('/api/imports', async (req, reply) => {
    const { source = 'text', text = '', useAI = false } = req.body ?? {}
    if (!sources.includes(source) || typeof useAI !== 'boolean' || typeof text !== 'string'
      || text.length > 12000 || text.includes('\0') || (source !== 'manual' && !text.trim())) {
      return invalid(reply, '请提供有效来源及 1 至 12000 字的作业说明。')
    }
    const candidates = await parse(source, text.trim(), useAI)
    const session = await (await store()).create(req.owner, source, candidates)
    return { ...session, ...candidates }
  })

  app.delete('/api/imports/:id', async (req, reply) => {
    if (!uuid.test(req.params.id)) return expired(reply)
    if (!await (await store()).cancel(req.owner, req.params.id)) return expired(reply)
    return reply.code(204).send()
  })

  app.post('/api/imports/:id/confirm', async (req, reply) => {
    if (!uuid.test(req.params.id)) return expired(reply)
    const input = req.body?.fields
    if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid(reply, '请核对作业信息。')
    const fields = {}
    for (const [name, limit] of Object.entries(limits)) {
      const value = input[name] ?? ''
      if (typeof value !== 'string' || value.includes('\0') || value.trim().length > limit) {
        return invalid(reply, '字段内容或长度不符合要求，请检查。')
      }
      fields[name] = value.trim()
    }
    if (!fields.course || !fields.title || !fields.deliverable || !validDeadline(fields.deadline_at)) {
      return invalid(reply, '请填写课程、作业名称、有效的截止时间和交付物。')
    }
    const result = await (await store()).confirm(req.owner, req.params.id, fields)
    if (!result) return expired(reply)
    if (result.conflict) return reply.code(409).send({ message: '该作业已确认，请查看已导入的作业。' })
    return reply.code(result.created ? 201 : 200).send({ assignmentId: result.assignment.id, assignment: result.assignment })
  })
}
