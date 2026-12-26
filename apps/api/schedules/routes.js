import { createHash } from 'node:crypto'
import { ScheduleError } from './scheduler.js'
import { ScheduleService } from './service.js'
import { openScheduleStore, PgScheduleRepository } from './repository.js'

function defaultOwnerOf(request) {
  if (request.owner !== undefined && request.owner !== null && request.owner !== '') {
    return String(request.owner)
  }
  const cookie = request.headers?.cookie
  if (cookie) {
    const ownerCookie = cookie.match(/(?:^|;\s*)scheduler_owner=([^;]+)/)?.[1]
    if (ownerCookie) return ownerCookie
    return `cookie:${createHash('sha256').update(cookie).digest('hex').slice(0, 24)}`
  }
  return 'anonymous'
}

function sendError(app, reply, error) {
  if (error instanceof ScheduleError) {
    return reply.code(error.statusCode).send({
      code: error.code,
      message: error.message,
      details: error.details ?? null,
    })
  }
  app.log.error(error)
  return reply.code(500).send({
    code: 'INTERNAL_ERROR',
    message: '排期服务内部错误',
    details: null,
  })
}

export async function scheduleRoutes(app, options = {}) {
  let service = options.scheduleService

  if (!service) {
    let repository = options.scheduleRepository
    if (!repository) {
      // 在插件初始化阶段同步 await 打开数据库并注册 onClose，避免请求阶段 addHook 报错。
      const store = await openScheduleStore({
        databaseUrl: options.databaseUrl,
        directory: options.scheduleDirectory ?? options.directory,
      })
      app.addHook('onClose', async () => {
        await store.close()
      })
      repository = new PgScheduleRepository(store)
    }
    service = new ScheduleService({
      repository,
      listAssignments: options.listAssignments,
      getAvailability: options.getAvailability,
      now: options.now,
    })
  }

  const ownerOf = typeof options.ownerOf === 'function' ? options.ownerOf : defaultOwnerOf
  const inject = options.inject ?? (injectOptions => app.inject(injectOptions))

  function confirmedAssignments(value) {
    const list = Array.isArray(value)
      ? value
      : Array.isArray(value?.assignments)
        ? value.assignments
        : []
    return list.filter(
      assignment =>
        assignment &&
        typeof assignment === 'object' &&
        assignment.status === 'confirmed',
    )
  }

  // 作业只能来自服务端可信来源（已注入的读取函数或 GET /api/assignments），
  // 绝不读取请求体里的 assignments，避免绕过导入确认流程。
  async function resolveAssignments(request, owner) {
    if (typeof options.listAssignments === 'function') {
      return confirmedAssignments(await options.listAssignments(owner, request))
    }
    const headers = {}
    if (request.headers?.cookie) headers.cookie = request.headers.cookie
    if (request.headers?.authorization) headers.authorization = request.headers.authorization
    const response = await inject({
      method: 'GET',
      url: '/api/assignments',
      headers,
    })
    if (response.statusCode !== 200) {
      throw new ScheduleError('ASSIGNMENTS_UNAVAILABLE', '无法读取已确认作业', 502, {
        assignmentsStatus: response.statusCode,
      })
    }
    let payload
    try {
      payload = response.json()
    } catch {
      throw new ScheduleError('ASSIGNMENTS_UNAVAILABLE', '作业接口返回了无效数据', 502)
    }
    return confirmedAssignments(payload.assignments ?? [])
  }

  async function resolveAvailability(request, body, owner) {
    if (Array.isArray(body.availability)) return body.availability
    if (typeof options.getAvailability === 'function') {
      return options.getAvailability(owner, request)
    }
    return undefined
  }

  app.post('/api/schedules', async (request, reply) => {
    try {
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? request.body
          : {}
      const owner = ownerOf(request)
      const assignments = await resolveAssignments(request, owner)
      // 显式丢弃客户端提交的 assignments，只使用服务端确认过的数据。
      const { assignments: _untrustedAssignments, ...clientInput } = body
      const availability = await resolveAvailability(request, clientInput, owner)
      const schedule = await service.generate(
        owner,
        { ...clientInput, availability },
        { assignments },
      )
      return reply.code(201).send(schedule)
    } catch (error) {
      return sendError(app, reply, error)
    }
  })

  app.get('/api/schedules/:id', async (request, reply) => {
    try {
      const owner = ownerOf(request)
      const version = request.query?.version
      return reply.send(await service.get(owner, request.params.id, { version }))
    } catch (error) {
      return sendError(app, reply, error)
    }
  })

  app.patch('/api/schedules/:id', async (request, reply) => {
    try {
      const owner = ownerOf(request)
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? request.body
          : {}
      return reply.send(await service.patch(owner, request.params.id, body))
    } catch (error) {
      return sendError(app, reply, error)
    }
  })

  app.post('/api/schedules/:id/accept', async (request, reply) => {
    try {
      const owner = ownerOf(request)
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? request.body
          : {}
      return reply.send(await service.accept(owner, request.params.id, body))
    } catch (error) {
      return sendError(app, reply, error)
    }
  })
}
