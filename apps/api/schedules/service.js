import { randomUUID } from 'node:crypto'
import {
  ScheduleError,
  dayKey,
  generatePlan,
  normalizeDay,
  normalizeScheduleInput,
  normalizeWeek,
  parseInstant,
  summarizeSchedule,
  validatePlacement,
} from './scheduler.js'

const MINUTE_MS = 60_000

/** 内存仓库是可替换的持久化端口；接入数据库时实现同样的四个方法即可。 */
export class MemoryScheduleRepository {
  constructor() {
    this.records = new Map()
    this.outbox = []
  }

  get(id) {
    const record = this.records.get(id)
    return record ? structuredClone(record) : null
  }

  findByOwnerWeek(owner, week) {
    for (const record of this.records.values()) {
      if (record.owner === owner && record.week === week) return structuredClone(record)
    }
    return null
  }

  create(record) {
    if (this.records.has(record.id)) return false
    if (this.findByOwnerWeek(record.owner, record.week)) return false
    this.records.set(record.id, structuredClone(record))
    return true
  }

  save(record, { expectedVersion, expectedStatus = 'DRAFT' } = {}) {
    const current = this.records.get(record.id)
    if (
      !current ||
      current.owner !== record.owner ||
      current.status !== expectedStatus ||
      current.version !== expectedVersion
    ) {
      return null
    }
    const stored = structuredClone(record)
    this.records.set(record.id, stored)
    return structuredClone(stored)
  }

  acceptWithOutbox(record, eventPayload) {
    const current = this.records.get(record.id)
    if (
      !current ||
      current.owner !== record.owner ||
      current.status !== 'DRAFT' ||
      current.version !== record.version
    ) {
      return { applied: false }
    }
    const stored = structuredClone(record)
    const eventKey = `schedule.accepted:${record.id}:${record.version}`
    if (!this.outbox.some(event => event.eventKey === eventKey)) {
      this.outbox.push({
        eventKey,
        aggregateId: record.id,
        eventType: 'schedule.accepted',
        payload: structuredClone(eventPayload),
      })
    }
    this.records.set(record.id, stored)
    return { applied: true, record: structuredClone(stored) }
  }

  clear() {
    this.records.clear()
    this.outbox.length = 0
  }
}

function taskEstimates(record) {
  return (record.input.tasks ?? []).map(task => ({
    taskId: task.id,
    assignmentId: task.assignmentId,
    title: task.title,
    estimateMin: task.estimateMin,
    remainingMin: task.remainingMin,
    risk: task.risk,
    source: task.estimateSource ?? 'provided',
    basis: task.estimateBasis ?? '',
    baseEstimateMin: task.baseEstimateMin ?? null,
  }))
}

export function toView(record, snapshot) {
  return structuredClone({
    id: record.id,
    week: record.week,
    status: record.status,
    version: snapshot.version,
    currentVersion: record.version,
    progressVersion: record.progressVersion ?? 0,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    acceptedAt: record.acceptedAt,
    items: snapshot.items,
    gaps: snapshot.gaps,
    risks: snapshot.risks,
    summary: snapshot.summary,
    estimates: taskEstimates(record),
  })
}

function requireVersion(record, provided) {
  if (!Number.isInteger(provided)) {
    throw new ScheduleError('VALIDATION_ERROR', 'version 必须是整数', 400, { field: 'version' })
  }
  if (provided !== record.version) {
    throw new ScheduleError('VERSION_CONFLICT', '草稿版本已变化，请刷新后重试', 409, {
      currentVersion: record.version,
      providedVersion: provided,
    })
  }
}

function findItem(items, itemId, action) {
  const item = items.find(candidate => candidate.id === itemId)
  if (!item) {
    throw new ScheduleError('ITEM_NOT_FOUND', '找不到要调整的时间块', 404, {
      itemId,
      action,
    })
  }
  return item
}

function storedInput(normalized) {
  return {
    // 必须保存排期周，否则后续移动/重排会回退到“当前日期所在周”。
    week: normalized.week,
    assignments: normalized.assignments.map(assignment => ({
      id: assignment.id,
      course: assignment.course,
      title: assignment.title,
      dueAt: new Date(assignment.dueAtMs).toISOString(),
      deliverable: assignment.deliverable,
      constraints: assignment.constraints,
    })),
    tasks: normalized.tasks.map(task => ({
      id: task.id,
      assignmentId: task.assignmentId,
      title: task.title,
      estimateMin: task.estimateMin,
      remainingMin: task.remainingMin,
      risk: task.risk,
      estimateSource: task.estimateSource,
      estimateBasis: task.estimateBasis,
      baseEstimateMin: task.baseEstimateMin,
    })),
    availability: normalized.availability.map(slot => ({
      id: slot.id,
      start: new Date(slot.startMs).toISOString(),
      end: new Date(slot.endMs).toISOString(),
      confidence: slot.confidence,
      maxBlock: slot.maxBlock,
      kind: slot.kind,
      source: slot.source,
    })),
    blocked: normalized.blocked.map(blocked => ({
      start: new Date(blocked.startMs).toISOString(),
      end: new Date(blocked.endMs).toISOString(),
      reason: blocked.reason,
      source: blocked.source,
    })),
    preferences: normalized.preferences,
  }
}

function resolveReplan(replan) {
  if (replan === true || replan === 'all') return null
  if (replan && typeof replan === 'object' && !Array.isArray(replan)) {
    if (replan.all === true && replan.days == null) return null
    if (Array.isArray(replan.days)) {
      if (replan.days.length === 0) {
        throw new ScheduleError('VALIDATION_ERROR', 'replan.days 不能为空数组', 400)
      }
      return [...new Set(replan.days.map((day, index) => normalizeDay(day, `replan.days[${index}]`)))]
    }
  }
  throw new ScheduleError(
    'VALIDATION_ERROR',
    'replan 需为 true、{ all: true } 或 { days: ["YYYY-MM-DD"] }',
    400,
  )
}

export class ScheduleService {
  constructor({
    repository,
    listAssignments,
    getAvailability,
    listCompletedTasks,
    now = () => new Date(),
    idFactory = () => randomUUID(),
  } = {}) {
    this.repository = repository ?? new MemoryScheduleRepository()
    this.listAssignments = listAssignments
    this.getAvailability = getAvailability
    this.listCompletedTasks = listCompletedTasks
    this.now = now
    this.idFactory = idFactory
  }

  clockNowMs(value) {
    const raw = value ?? (typeof this.now === 'function' ? this.now() : this.now)
    return parseInstant(raw ?? new Date(), 'now').getTime()
  }

  /**
   * @param {string} owner
   * @param {object} input 客户端输入；其中 assignments 永远被忽略，不能作为确认依据。
   * @param {{ assignments?: object[] }} [trusted] 仅由路由从服务端已确认作业接口读取后传入。
   */
  async generate(owner, input = {}, trusted = {}) {
    const nowMs = this.clockNowMs(input.now)
    const nowIso = new Date(nowMs).toISOString()

    // 只接受服务端读取的作业；即使调用方在 input 里塞入 assignments 也不使用。
    let assignments = trusted?.assignments
    if (!Array.isArray(assignments)) {
      if (typeof this.listAssignments !== 'function') {
        throw new ScheduleError('ASSIGNMENTS_UNAVAILABLE', '无法读取已确认作业', 422)
      }
      assignments = await this.listAssignments(owner)
    }
    // 只接受“已确认”状态的已入库作业；不接受缺省 status 或未确认对象。
    assignments = (Array.isArray(assignments) ? assignments : []).filter(
      assignment =>
        assignment &&
        typeof assignment === 'object' &&
        assignment.status === 'confirmed',
    )
    if (assignments.length === 0) {
      throw new ScheduleError('NO_ASSIGNMENTS', '没有已确认的作业，无法生成排期', 422)
    }

    let availability = input.availability
    if (availability == null && typeof this.getAvailability === 'function') {
      availability = await this.getAvailability(owner)
    }
    if (!Array.isArray(availability)) {
      throw new ScheduleError('AVAILABILITY_REQUIRED', '缺少可用时段 availability', 422)
    }

    // 丢弃客户端可能传入的 assignments，避免绕过作业确认。
    const { assignments: _untrustedAssignments, ...clientInput } = input
    let source = {
      ...clientInput,
      assignments,
      availability,
      now: nowIso,
    }
    let normalized = normalizeScheduleInput(source)

    // 跨周汇总中已经完成的任务不再生成新时间块；若某份作业的任务全部完成，
    // 连这份作业一起移除，避免规则规划器又为它自动补出任务。
    if (typeof this.listCompletedTasks === 'function') {
      const completed = await this.listCompletedTasks(owner)
      const completedKeys = new Set(
        (Array.isArray(completed) ? completed : [])
          .filter(task => task && typeof task === 'object')
          .map(task => `${task.assignmentId}\u0000${task.taskId}`),
      )
      if (completedKeys.size > 0) {
        const keptTasks = normalized.tasks.filter(
          task => !completedKeys.has(`${task.assignmentId}\u0000${task.id}`),
        )
        if (keptTasks.length === 0) {
          throw new ScheduleError('ALL_TASKS_COMPLETED', '已确认的作业任务均已完成，无需再生成排期', 409)
        }
        const keptAssignmentIds = new Set(keptTasks.map(task => task.assignmentId))
        const keptAssignments = assignments.filter(assignment =>
          keptAssignmentIds.has(assignment.id),
        )
        const keptRawTasks = keptTasks.map(task => ({
          id: task.id,
          assignmentId: task.assignmentId,
          title: task.title,
          estimateMin: task.estimateMin,
          remainingMin: task.remainingMin,
          risk: task.risk,
          estimateSource: task.estimateSource,
          estimateBasis: task.estimateBasis,
          baseEstimateMin: task.baseEstimateMin,
        }))
        source = {
          ...source,
          assignments: keptAssignments,
          tasks: keptRawTasks,
        }
        normalized = normalizeScheduleInput(source)
      }
    }

    const existing = await this.repository.findByOwnerWeek(owner, normalized.week)
    if (existing) {
      throw new ScheduleError('SCHEDULE_EXISTS', '该周已有排期草稿或生效计划', 409, {
        scheduleId: existing.id,
        week: normalized.week,
        status: existing.status,
      })
    }

    const plan = generatePlan(source)
    const createdAt = nowIso
    const snapshot = {
      version: 1,
      items: plan.items,
      gaps: plan.gaps,
      risks: plan.risks,
      summary: plan.summary,
      createdAt,
    }
    const record = {
      id: this.idFactory(),
      owner,
      week: normalized.week,
      status: 'DRAFT',
      version: 1,
      progressVersion: 0,
      input: storedInput(normalized),
      createdAt,
      updatedAt: createdAt,
      acceptedAt: null,
      current: snapshot,
      history: [snapshot],
    }
    const created = await this.repository.create(record)
    if (!created) {
      const existing = await this.repository.findByOwnerWeek(owner, normalized.week)
      throw new ScheduleError('SCHEDULE_EXISTS', '该周已有排期草稿或生效计划', 409, {
        scheduleId: existing?.id ?? null,
        week: normalized.week,
        status: existing?.status ?? null,
      })
    }
    return toView(record, record.current)
  }

  async get(owner, id, { version } = {}) {
    const record = await this.repository.get(id)
    if (!record || record.owner !== owner) {
      throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期草稿', 404)
    }
    if (version == null) return toView(record, record.current)
    const requested = Number(version)
    if (!Number.isInteger(requested) || requested < 1) {
      throw new ScheduleError('VALIDATION_ERROR', 'version 必须是正整数', 400, { field: 'version' })
    }
    const snapshot = record.history.find(item => item.version === requested)
    if (!snapshot) {
      throw new ScheduleError('SCHEDULE_VERSION_NOT_FOUND', '找不到该版本的排期', 404, {
        version: requested,
        currentVersion: record.version,
      })
    }
    return toView(record, snapshot)
  }

  async findForWeek(owner, week) {
    const normalizedWeek = normalizeWeek(week, this.clockNowMs())
    const record = await this.repository.findByOwnerWeek(owner, normalizedWeek)
    return record ? toView(record, record.current) : null
  }

  async patch(owner, id, body = {}) {
    const record = await this.repository.get(id)
    if (!record || record.owner !== owner) {
      throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期草稿', 404)
    }
    if (record.status !== 'DRAFT') {
      throw new ScheduleError('SCHEDULE_NOT_EDITABLE', '只有草稿可以调整', 409, {
        status: record.status,
      })
    }
    requireVersion(record, body.version)

    const actions = body.actions ?? []
    if (!Array.isArray(actions)) {
      throw new ScheduleError('VALIDATION_ERROR', 'actions 必须是数组', 400)
    }
    const replanRequested = body.replan !== undefined && body.replan !== null && body.replan !== false
    if (actions.length === 0 && !replanRequested) {
      throw new ScheduleError('EMPTY_PATCH', '没有可应用的调整', 400)
    }

    const nowMs = this.clockNowMs(body.now)
    const nowIso = new Date(nowMs).toISOString()
    const normalized = normalizeScheduleInput({
      ...record.input,
      week: record.week,
      now: nowIso,
    })
    const taskMap = new Map(normalized.tasks.map(task => [task.id, task]))
    let items = structuredClone(record.current.items)

    for (const action of actions) {
      if (!action || typeof action !== 'object') {
        throw new ScheduleError('VALIDATION_ERROR', '每个 action 必须是对象', 400)
      }
      switch (action.type) {
        case 'lock':
        case 'unlock': {
          const item = findItem(items, String(action.itemId ?? ''), action.type)
          item.locked = action.type === 'lock' ? action.locked !== false : false
          break
        }
        case 'move': {
          const item = findItem(items, String(action.itemId ?? ''), action.type)
          const task = taskMap.get(item.taskId)
          if (!task) throw new ScheduleError('TASK_NOT_FOUND', '时间块对应的任务不存在', 409)
          const start = parseInstant(action.start, 'actions[].start')
          const end =
            action.end == null
              ? new Date(start.getTime() + item.minutes * MINUTE_MS)
              : parseInstant(action.end, 'actions[].end')
          const placement = validatePlacement({
            normalized,
            task,
            item,
            startMs: start.getTime(),
            endMs: end.getTime(),
            items,
          })
          item.start = start.toISOString()
          item.end = end.toISOString()
          item.minutes = placement.minutes
          item.confidence = placement.slot.confidence
          item.slotId = placement.slot.id
          item.adjusted = true
          // D10：人工拖动/移动后的时间块默认固定，后续重排不得静默移动。
          item.locked = true
          item.reason = `手动调整并固定：${item.reason.replace(/^手动调整并固定：|^手动调整：/, '')}`
          break
        }
        case 'remove': {
          const item = findItem(items, String(action.itemId ?? ''), action.type)
          items = items.filter(candidate => candidate.id !== item.id)
          break
        }
        default:
          throw new ScheduleError('UNKNOWN_ACTION', `不支持的调整动作：${action.type}`, 400)
      }
    }

    let gaps
    let risks
    let summary
    if (replanRequested) {
      const scopeDays = resolveReplan(body.replan)
      const scopeSet = scopeDays ? new Set(scopeDays) : null
      const kept = items.filter(
        item => item.locked || (scopeSet && !scopeSet.has(dayKey(item.start))),
      )
      const keptMinutes = new Map()
      for (const item of kept) {
        keptMinutes.set(item.taskId, (keptMinutes.get(item.taskId) ?? 0) + item.minutes)
      }
      const tasksForPlan = record.input.tasks.map(task => {
        const base = task.remainingMin ?? task.estimateMin
        return {
          ...task,
          remainingMin: Math.max(0, base - (keptMinutes.get(task.id) ?? 0)),
        }
      })
      const plan = generatePlan({
        ...record.input,
        week: record.week,
        now: nowIso,
        tasks: tasksForPlan,
        fixedItems: kept,
        scopeDays: scopeDays ?? undefined,
      })
      items = plan.items
      gaps = plan.gaps
      risks = plan.risks
      summary = plan.summary
    } else {
      const result = summarizeSchedule({ tasks: normalized.tasks, items, nowMs })
      gaps = result.gaps
      risks = result.risks
      summary = result.summary
    }

    const next = structuredClone(record)
    const nextVersion = record.version + 1
    const snapshot = {
      version: nextVersion,
      items,
      gaps,
      risks,
      summary,
      createdAt: nowIso,
    }
    next.history.push(snapshot)
    next.version = nextVersion
    next.current = snapshot
    next.updatedAt = nowIso
    const saved = await this.repository.save(next, {
      expectedVersion: record.version,
      expectedStatus: 'DRAFT',
    })
    if (!saved) {
      // 读取之后可能有接受或别的编辑先提交：重新读取用于返回准确的冲突信息，
      // 不把失败写入的 v(next) 当成成功结果。
      const latest = await this.repository.get(id)
      if (!latest || latest.owner !== owner) {
        throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期草稿', 404)
      }
      if (latest.status !== 'DRAFT') {
        throw new ScheduleError('SCHEDULE_NOT_EDITABLE', '只有草稿可以调整', 409, {
          status: latest.status,
          currentVersion: latest.version,
        })
      }
      throw new ScheduleError('VERSION_CONFLICT', '草稿版本已变化，请刷新后重试', 409, {
        currentVersion: latest.version,
        providedVersion: record.version,
      })
    }
    return toView(saved, saved.current)
  }

  async accept(owner, id, body = {}) {
    const record = await this.repository.get(id)
    if (!record || record.owner !== owner) {
      throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期草稿', 404)
    }
    if (!Number.isInteger(body.version)) {
      throw new ScheduleError('VALIDATION_ERROR', 'version 必须是整数', 400, { field: 'version' })
    }
    // D10/SRS 的并发语义：同版本并发接受只能有一个成功，其余均返回 409。
    if (record.status === 'ACTIVE') {
      throw new ScheduleError('SCHEDULE_ALREADY_ACCEPTED', '该排期已接受，请勿重复提交', 409, {
        status: record.status,
        currentVersion: record.version,
      })
    }
    if (record.status !== 'DRAFT') {
      throw new ScheduleError('SCHEDULE_NOT_EDITABLE', '只有草稿可以接受', 409, {
        status: record.status,
      })
    }
    requireVersion(record, body.version)

    const nowIso = new Date(this.clockNowMs(body.now)).toISOString()
    const candidate = structuredClone(record)
    candidate.status = 'ACTIVE'
    candidate.acceptedAt = nowIso
    candidate.updatedAt = nowIso

    const eventPayload = {
      scheduleId: candidate.id,
      owner: candidate.owner,
      week: candidate.week,
      version: candidate.version,
      acceptedAt: nowIso,
      items: candidate.current.items.map(item => ({
        id: item.id,
        taskId: item.taskId,
        assignmentId: item.assignmentId,
        course: item.course,
        title: item.title,
        start: item.start,
        end: item.end,
        minutes: item.minutes,
        locked: item.locked === true,
      })),
    }

    if (typeof this.repository.acceptWithOutbox === 'function') {
      const result = await this.repository.acceptWithOutbox(candidate, eventPayload)
      if (result && result.applied === false) {
        const latest = await this.repository.get(id)
        if (!latest || latest.owner !== owner) {
          throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期草稿', 404)
        }
        if (latest.status === 'ACTIVE') {
          throw new ScheduleError('SCHEDULE_ALREADY_ACCEPTED', '该排期已接受，请勿重复提交', 409, {
            status: latest.status,
            currentVersion: latest.version,
          })
        }
        if (latest.status !== 'DRAFT') {
          throw new ScheduleError('SCHEDULE_NOT_EDITABLE', '只有草稿可以接受', 409, {
            status: latest.status,
            currentVersion: latest.version,
          })
        }
        throw new ScheduleError('VERSION_CONFLICT', '草稿版本已变化，请刷新后重试', 409, {
          currentVersion: latest.version,
          providedVersion: body.version,
        })
      }
      const saved = result?.record ?? candidate
      return toView(saved, saved.current)
    }

    // 兼容没有 Outbox 内存端口：仍以同一乐观锁条件保存，绝不无条件覆盖。
    const saved = await this.repository.save(candidate, {
      expectedVersion: record.version,
      expectedStatus: 'DRAFT',
    })
    if (!saved) {
      const latest = await this.repository.get(id)
      if (latest?.owner === owner && latest.status === 'ACTIVE') {
        throw new ScheduleError('SCHEDULE_ALREADY_ACCEPTED', '该排期已接受，请勿重复提交', 409, {
          status: latest.status,
          currentVersion: latest.version,
        })
      }
      throw new ScheduleError('VERSION_CONFLICT', '草稿状态已变化，请刷新后重试', 409, {
        currentVersion: latest?.version ?? null,
        providedVersion: body.version,
      })
    }
    return toView(saved, saved.current)
  }
}
