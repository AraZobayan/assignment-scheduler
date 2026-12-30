import { ScheduleError, normalizeWeek } from './scheduler.js'
import { getTimetable, saveTimetable } from './timetable.js'
import { ScheduleService } from './service.js'
import { ownerFromRequest, isUuid } from '../identity.js'
import { openDatabase } from '../database.js'
import { ReminderService } from '../reminders/service.js'
import { reminderRoutes } from '../reminders/routes.js'
import { PgScheduleRepository } from './repository.js'
import { ProgressService } from '../progress/service.js'
import { listCompletedTaskKeys } from '../progress/history.js'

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
  let database = options.database
  let repository = options.scheduleRepository

  if (!service) {
    if (!repository) {
      if (!database) {
        database = await openDatabase({
          databaseUrl: options.databaseUrl,
          directory: options.scheduleDirectory ?? options.directory,
        })
        if (typeof app.addHook === 'function') {
          app.addHook('onClose', async () => database.close())
        }
      }
      repository = new PgScheduleRepository(database)
    }
    let listCompletedTasks = options.listCompletedTasks ?? options.readHistory
    // A 的进度/历史模块合入后可直接被服务发现；尚未合入时视为历史不可用，
    // 仍然允许规则估时和默认关闭的个性化开关。测试通过同名 option 注入替身。
    if (!listCompletedTasks && database) {
      try {
        const historyModule = await import('../progress/history.js')
        if (typeof historyModule.listCompletedTasks === 'function') {
          listCompletedTasks = historyModule.listCompletedTasks
        }
      } catch (error) {
        if (error?.code !== 'ERR_MODULE_NOT_FOUND') {
          app.log?.warn?.({ err: error }, '无法加载已完成任务查询模块')
        }
      }
    }
    service = new ScheduleService({
      repository,
      listAssignments: options.listAssignments,
      readConfirmed: options.readConfirmed,
      getAvailability: options.getAvailability,
      listCompletedTaskKeys:
        options.listCompletedTaskKeys ??
        (database ? (owner, tx) => listCompletedTaskKeys(database, owner, tx) : undefined),
      timetable: database ? owner => getTimetable(database, owner) : undefined,
      now: options.now,
      listCompletedTasks,
      historyDatabase: database,
    })
  }

  if (!repository && database) repository = new PgScheduleRepository(database)
  const progressService =
    options.progressService ??
    (database && repository
      ? new ProgressService({
          database,
          scheduleRepository: repository,
          now: options.now,
        })
      : null)

  function requireProgressService() {
    if (!progressService) {
      throw new ScheduleError('PROGRESS_UNAVAILABLE', '学习反馈服务未配置', 503)
    }
    return progressService
  }

  const ownerOf = typeof options.ownerOf === 'function' ? options.ownerOf : ownerFromRequest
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
    if (options.readConfirmed) return options.readConfirmed(owner)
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

  if (database) {
    app.get('/api/timetable', request => getTimetable(database, ownerOf(request)))
    app.put('/api/timetable', async (request, reply) => {
      try {
        return await saveTimetable(database, ownerOf(request), request.body, service.clockNowMs())
      } catch (error) {
        return sendError(app, reply, error)
      }
    })
  }

  app.get('/api/schedules', async (request, reply) => {
    try {
      const week = normalizeWeek(request.query.week, service.clockNowMs())
      const owner = ownerOf(request)
      return await service.weekView(owner, week, await resolveAssignments(request, owner))
    } catch (error) {
      return sendError(app, reply, error)
    }
  })

  app.get('/api/estimates', async (request, reply) => {
    try {
      const owner = ownerOf(request)
      const assignments = await resolveAssignments(request, owner)
      return reply.send(await service.estimates(owner, request.query?.week, { assignments }))
    } catch (error) {
      return sendError(app, reply, error)
    }
  })

  app.post('/api/schedules', async (request, reply) => {
    try {
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? request.body
          : {}
      const owner = ownerOf(request)
      const assignments = await resolveAssignments(request, owner)
      // 显式丢弃客户端提交的 assignments，只使用服务端确认过的数据。
      const { assignments: _untrustedAssignments, now: _now, fixedItems: _fixed,
        lockedItems: _locked, ...clientInput } = body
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
      if (!isUuid(request.params.id)) {
        throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期草稿', 404)
      }
      const version = request.query?.version
      return reply.send(await service.get(owner, request.params.id, { version }))
    } catch (error) {
      return sendError(app, reply, error)
    }
  })

  app.patch('/api/schedules/:id', async (request, reply) => {
    try {
      const owner = ownerOf(request)
      if (!isUuid(request.params.id)) {
        throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期草稿', 404)
      }
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? request.body
          : {}
      const trusted = body.replan === true || body.replan === 'all' || body.replan?.all === true
        ? { assignments: await resolveAssignments(request, owner) } : {}
      return reply.send(await service.patch(owner, request.params.id, { ...body, now: undefined }, trusted))
    } catch (error) {
      return sendError(app, reply, error)
    }
  })

  app.post('/api/schedules/:id/accept', async (request, reply) => {
    try {
      const owner = ownerOf(request)
      if (!isUuid(request.params.id)) {
        throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期草稿', 404)
      }
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? request.body
          : {}
      return reply.send(await service.accept(owner, request.params.id, { version: body.version }))
    } catch (error) {
      return sendError(app, reply, error)
    }
  })

  app.get('/api/schedules/:id/progress', async (request, reply) => {
    try {
      const owner = ownerOf(request)
      if (!isUuid(request.params.id)) {
        throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期', 404)
      }
      return reply.send(await requireProgressService().get(owner, request.params.id))
    } catch (error) {
      return sendError(app, reply, error)
    }
  })

  app.put('/api/schedules/:id/items/:itemId/progress', async (request, reply) => {
    try {
      const owner = ownerOf(request)
      if (!isUuid(request.params.id)) {
        throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期', 404)
      }
      const itemId = String(request.params.itemId ?? '')
      if (!itemId) throw new ScheduleError('VALIDATION_ERROR', 'itemId 不能为空', 400, { field: 'itemId' })
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? request.body
          : {}
      return reply.send(
        await requireProgressService().record(owner, request.params.id, itemId, body),
      )
    } catch (error) {
      return sendError(app, reply, error)
    }
  })

  for (const confirm of [false, true]) {
    app.post('/api/schedules/:id/recover' + (confirm ? '/accept' : ''), async (request, reply) => {
      try {
        if (!isUuid(request.params.id)) throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到周计划', 404)
        return reply.send(await service.recover(ownerOf(request), request.params.id, request.body ?? {}, confirm))
      } catch (error) {
        return sendError(app, reply, error)
      }
    })

    app.post('/api/schedules/:id/supplement' + (confirm ? '/accept' : ''), async (request, reply) => {
      try {
        const owner = ownerOf(request)
        const assignments = await resolveAssignments(request, owner)
        return reply.send(await service.supplement(owner, request.params.id, request.body ?? {}, assignments, confirm))
      } catch (error) {
        return sendError(app, reply, error)
      }
    })
  }

  const reminderService =
    options.reminderService ??
    (database ? new ReminderService({ database, now: options.now }) : null)
  if (reminderService) {
    await reminderRoutes(app, { service: reminderService, ownerOf })
  }
}
