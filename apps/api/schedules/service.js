import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { expandWeek } from './timetable.js'
import { filterCompletedTasks, recoveryDemand, sameWorkload, weeklyWorkload } from './workload.js'
import { explainItems, compareVersions } from './analysis.js'
import {
  ScheduleError,
  dayKey,
  generatePlan,
  normalizeDay,
  normalizeWeek,
  normalizeScheduleInput,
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
    this.pending = Promise.resolve()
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

  otherActive(owner, week) {
    return [...this.records.values()]
      .filter(r => r.owner === owner && r.week !== week && r.status === 'ACTIVE')
      .map(r => ({ tasks: r.input.tasks, items: r.current.items }))
  }

  taskProgressVersion() {
    return 0
  }

  lockTaskProgressVersion() {
    return 0
  }

  // 内存适配器也要把跨周检查与提交串行化，否则并发草稿都能看到相同的可用工时。
  acceptWithOutbox(record, eventPayload, options) {
    const result = this.pending.then(() => this.commit(record, eventPayload, options))
    this.pending = result.catch(() => {})
    return result
  }

  async commit(record, eventPayload, { validate, supplement = false } = {}) {
    await validate?.()
    const current = this.records.get(record.id)
    if (
      !current ||
      current.owner !== record.owner ||
      current.status !== (supplement ? 'ACTIVE' : 'DRAFT') ||
      current.version !== record.version - (supplement ? 1 : 0)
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

function taskEstimates(input) {
  return input.tasks.map(task => ({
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
  const input = snapshot.input ?? record.input
  const previous = record.history.find(v => v.version === snapshot.version - 1)
  const historical = snapshot.version !== record.version
  return structuredClone({
    id: record.id,
    week: record.week,
    status: historical ? snapshot.status ?? 'DRAFT' : record.status,
    version: snapshot.version,
    currentVersion: record.version,
    progressVersion: record.progressVersion ?? 0,
    createdAt: record.createdAt,
    updatedAt: historical ? snapshot.createdAt : record.updatedAt,
    acceptedAt: historical ? snapshot.acceptedAt ?? null : record.acceptedAt,
    items: snapshot.items,
    gaps: snapshot.gaps,
    risks: snapshot.risks,
    summary: snapshot.summary,
    estimates: taskEstimates(input),
    timetableVersion: input.timetableVersion ?? 0,
    blocked: input.blocked,
    availability: input.availability,
    preferences: input.preferences,
    decisions: explainItems(input, snapshot),
    comparison: previous ? compareVersions(previous, snapshot) : null,
  })
}

function archiveInput(record) {
  const prior = record.history.find(entry => entry.version === record.version)
  prior.input = record.input
  prior.status = record.status
  prior.acceptedAt = record.acceptedAt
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

function manualReason(item) {
  const action = item.locked ? '手动调整并固定' : '手动调整后解锁'
  return action + '：已核对空闲时段、课程占用和截止时间，本次排入 ' + item.minutes + ' 分钟'
}

function storedInput(normalized, workloadTasks = []) {
  const initial = new Map(workloadTasks.map(t => [t.id, t.initialMin]))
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
      initialMin: initial.get(task.id) ?? task.remainingMin,
      demandVersion: task.demandVersion,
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
    readConfirmed,
    getAvailability,
    listCompletedTaskKeys,
    timetable,
    now = () => new Date(),
    idFactory = () => randomUUID(),
  } = {}) {
    this.repository = repository ?? new MemoryScheduleRepository()
    this.listAssignments = listAssignments
    this.readConfirmed = readConfirmed ?? (listAssignments && (async owner => {
      const result = await listAssignments(owner)
      return (Array.isArray(result) ? result : result?.assignments ?? []).filter(a => a?.status === 'confirmed')
    }))
    this.getAvailability = getAvailability
    this.listCompletedTaskKeys = listCompletedTaskKeys
    this.timetable = timetable
    this.now = now
    this.idFactory = idFactory
  }

  clockNowMs(value) {
    const raw = value ?? (typeof this.now === 'function' ? this.now() : this.now)
    return parseInstant(raw ?? new Date(), 'now').getTime()
  }

  async completedTaskKeys(owner, tx) {
    if (typeof this.listCompletedTaskKeys !== 'function') return []
    const keys = await this.listCompletedTaskKeys(owner, tx)
    return (Array.isArray(keys) ? keys : []).filter(key =>
      key && typeof key.assignmentId === 'string' && typeof key.taskId === 'string')
  }

  async taskIsCompleted(owner, task, tx) {
    if (!task) return false
    const keys = await this.completedTaskKeys(owner, tx)
    return keys.some(key => key.assignmentId === task.assignmentId && key.taskId === task.id)
  }

  async workload(owner, week, now, assignments, tasks, tx) {
    if (tasks != null && !Array.isArray(tasks)) {
      throw new ScheduleError('VALIDATION_ERROR', 'tasks 必须是数组')
    }
    const otherPlans = await this.repository.otherActive?.(owner, week, tx) ?? []
    const completedTasks = await this.completedTaskKeys(owner, tx)
    return weeklyWorkload({ week, now, assignments, tasks, otherPlans, completedTasks })
  }

  async weekView(owner, week, assignments) {
    const record = await this.repository.findByOwnerWeek(owner, week)
    const now = this.clockNowMs()
    const workload = await this.workload(owner, week, now, assignments, record?.input.tasks)
    // 其他周可能已经接手缺口。实时概览更新，已生效版本仍保留当时的完整决策记录。
    let currentGaps
    if (record?.status === 'ACTIVE') {
      const remaining = new Map(workload.tasks.map(t => [t.id, t.remainingMin]))
      const { tasks } = normalizeScheduleInput({ ...record.input, now })
      for (const task of tasks) {
        // 已完成、已由其他周预占或本次未覆盖的任务都不能再算进本周缺口。
        task.remainingMin = remaining.get(task.id) ?? 0
      }
      currentGaps = summarizeSchedule({ tasks, items: record.current.items, nowMs: now }).gaps
    }
    return {
      schedule: record ? toView(record, record.current) : null,
      workload: workload.totals,
      assignments,
      currentGaps,
      expiredBlocks: record?.status === 'DRAFT' && record.current.items.some(item => Date.parse(item.end) <= now),
      stale: record?.status === 'DRAFT' && !sameWorkload(record.input.tasks, workload),
    }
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

    const profile = await this.timetable?.(owner)
    const week = normalizeWeek(input.week, nowMs)
    // initialMin 只从服务端留存的任务读取。
    const raw = Array.isArray(input.tasks)
      ? input.tasks.map(t => t && ({
        ...t,
        initialMin: undefined,
        demandVersion: undefined,
        // 只有服务端规划器生成的任务才有规则基准。手填分钟可以用于本次
        // 排期，但来源、解释和基准不能由客户端指定，避免污染后续历史样本。
        estimateSource: 'provided',
        estimateBasis: '手工估时',
        baseEstimateMin: undefined,
      })) : input.tasks
    const workload = await this.workload(owner, week, nowMs, assignments, raw)
    if (!workload.assignments.length) {
      throw new ScheduleError('NO_WEEK_WORK', '本周没有待排作业。请检查截止日期或其他周的生效计划。', 422)
    }
    assignments = workload.assignments
    const weekly = profile && expandWeek(profile, week)
    let availability = input.availability ?? weekly?.availability
    if (availability == null && typeof this.getAvailability === 'function') {
      availability = await this.getAvailability(owner)
    }
    if (!Array.isArray(availability)) {
      throw new ScheduleError('AVAILABILITY_REQUIRED', '缺少可用时段 availability', 422)
    }

    // 丢弃客户端可能传入的 assignments，避免绕过作业确认。
    const { assignments: _untrustedAssignments, ...clientInput } = input
    clientInput.tasks = workload.tasks
    if (weekly && Array.isArray(input.blocked ?? [])) {
      clientInput.blocked = [...(input.blocked ?? []), ...weekly.blocked]
    }
    let source = {
      ...clientInput,
      assignments,
      availability,
      now: nowIso,
    }
    const normalized = normalizeScheduleInput(source)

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
      input: { ...storedInput(normalized, workload.tasks), plannedAt: nowIso, timetableVersion: profile?.version ?? 0,
        useStudyTemplate: input.availability == null, extraBlocks: input.blocked ?? [] },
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

  async patch(owner, id, body = {}, trusted = {}) {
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
    const profile = await this.timetable?.(owner)
    const changed = profile && profile.version !== (record.input.timetableVersion ?? 0)
    const full = replanRequested && resolveReplan(body.replan) === null
    if (changed && !full &&
        (replanRequested || !actions.every(a => a?.type === 'unlock' || a?.type === 'remove'))) {
      throw new ScheduleError('STALE_TIMETABLE', '课表已更新，请先重新排期。', 409)
    }
    const refresh = full && profile
    const weekly = refresh ? expandWeek(profile, record.week) : null
    const extraBlocks = record.input.extraBlocks ?? record.input.blocked
    const assignments = full
      ? trusted.assignments ?? await this.readConfirmed?.(owner) ?? record.input.assignments
      : record.input.assignments
    const workload = full ? await this.workload(owner, record.week, nowMs, assignments, record.input.tasks) : null
    const completedKeys = replanRequested ? await this.completedTaskKeys(owner) : []
    const completedSet = new Set(completedKeys.map(key => `${key.assignmentId}\u0000${key.taskId}`))
    // 部分日期重排不重新计算跨周工时，但同样不能把已完成任务重新交给规划器。
    const partial = replanRequested && !full
      ? filterCompletedTasks({
        assignments,
        tasks: record.input.tasks,
        completedTasks: completedKeys,
      })
      : null
    const originalInitial = new Map((record.input.tasks ?? []).map(task => [task.id, task.initialMin]))
    const normalized = normalizeScheduleInput({
      ...record.input,
      assignments: workload?.assignments ?? partial?.assignments ?? assignments,
      tasks: workload?.tasks ?? partial?.tasks ?? record.input.tasks,
      ...(weekly && {
        blocked: [...extraBlocks, ...weekly.blocked],
        availability: record.input.useStudyTemplate ? weekly.availability : record.input.availability,
      }),
      week: record.week,
      now: nowIso,
    })
    archiveInput(record)
    if (full) {
      record.input = { ...record.input, ...storedInput(normalized, workload.tasks), extraBlocks, plannedAt: nowIso,
        timetableVersion: profile?.version ?? 0 }
    } else if (partial) {
      // 保留草稿当前可用时间等字段，只刷新被完成过滤后的作业/任务，避免之后
      // 接受草稿时 workload 仍看到已完成任务而误报 STALE_ASSIGNMENTS。
      const filtered = storedInput(normalized, normalized.tasks.map(task => ({
        id: task.id,
        initialMin: originalInitial.get(task.id) ?? task.initialMin ?? task.remainingMin,
      })))
      record.input = {
        ...record.input,
        assignments: filtered.assignments,
        tasks: filtered.tasks,
      }
    }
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
          if (item.adjusted) item.reason = manualReason(item)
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
          item.reason = manualReason(item)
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
        item => !completedSet.has(`${item.assignmentId}\u0000${item.taskId}`) &&
          (item.locked || (scopeSet && !scopeSet.has(dayKey(item.start)))),
      )
      if (changed && weekly) {
        for (const item of kept) {
          const within = normalized.availability.some(slot =>
            slot.startMs <= Date.parse(item.start) && slot.endMs >= Date.parse(item.end))
          const collision = normalized.blocked.some(b =>
            b.startMs < Date.parse(item.end) && b.endMs > Date.parse(item.start))
          if (!within || collision) throw new ScheduleError('FIXED_ITEM_CONFLICT',
            '「' + item.title + '」已锁定，与新课表冲突。请先解锁该时间块。', 409)
        }
      }
      const keptMinutes = new Map()
      for (const item of kept) {
        if (full && Date.parse(item.end) <= nowMs) {
          throw new ScheduleError('FIXED_ITEM_CONFLICT', '「' + item.title + '」已结束，请先解锁或移出。', 409)
        }
        keptMinutes.set(item.taskId, (keptMinutes.get(item.taskId) ?? 0) + item.minutes)
        if (!taskMap.has(item.taskId) || keptMinutes.get(item.taskId) > taskMap.get(item.taskId).remainingMin) {
          throw new ScheduleError('FIXED_ITEM_CONFLICT', '「' + item.title + '」已过截止时间或已在其他周安排，请先解锁或移出。', 409)
        }
      }
      const tasksForPlan = normalized.tasks.map(task => {
        const base = task.remainingMin ?? task.estimateMin
        return {
          ...task,
          remainingMin: Math.max(0, base - (keptMinutes.get(task.id) ?? 0)),
        }
      })
      // 使用过滤后的 assignments/tasks 重新规范化输入，避免全量重排之外
      // 的路径继续用旧 record.input 把已完成作业自动拆回计划。
      const planBase = storedInput(normalized, [])
      const plan = generatePlan({
        ...planBase,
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
      operation: replanRequested ? 'replan' : 'edit',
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

    const nowMs = this.clockNowMs(body.now)
    if (!record.input.tasks.length || record.current.items.some(item => Date.parse(item.end) <= nowMs)) {
      throw new ScheduleError('STALE_BLOCKS', '草稿没有待排作业或已有时间块结束，请重新排期。', 409)
    }
    return this.activate(record, nowMs)
  }

  // 生效后的追加仅使用空余容量。预览不写库，确认时重新计算并比对学生看过的结果。
  async supplement(owner, id, body, assignments, confirm) {
    const record = await this.repository.get(id)
    if (!record || record.owner !== owner) throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到周计划', 404)
    requireVersion(record, body.version)
    if (record.status !== 'ACTIVE') throw new ScheduleError('NOT_ACTIVE', '请使用草稿的重新排期功能。', 409)
    const now = this.clockNowMs()
    const covered = record.input.assignments.map(a => a.id)
    const workload = await this.workload(owner, record.week, now, assignments.filter(a => !covered.includes(a.id)))
    if (!workload.tasks.length) throw new ScheduleError('NO_NEW_WORK', '没有可补排的新作业，请刷新周计划。', 409)
    const { profile, input, planned, addition } = await this.planAddition(record, now, workload)
    const preview = {
      version: record.version, timetableVersion: profile.version,
      assignmentIds: addition.assignments.map(a => a.id),
      items: planned.items, gaps: planned.gaps, summary: planned.summary,
    }
    if (!confirm) return preview
    if (!isDeepStrictEqual(body.preview, preview)) {
      throw new ScheduleError('PREVIEW_CHANGED', '补排结果已变化，请重新预览后确认。', 409)
    }
    archiveInput(record)
    record.input = {
      ...record.input, ...addition, timetableVersion: profile.version,
      assignments: [...record.input.assignments, ...addition.assignments],
      tasks: [...record.input.tasks, ...addition.tasks],
      plannedAt: new Date(input.now).toISOString(),
    }
    return this.commitAddition(record, planned, now, 'supplement', covered)
  }

  async recover(owner, id, body, confirm = false) {
    const record = await this.repository.get(id)
    if (!record || record.owner !== owner) throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到周计划', 404)
    requireVersion(record, body.version)
    if (record.status !== 'ACTIVE') throw new ScheduleError('NOT_ACTIVE', '请先接受周计划。', 409)
    const { taskId, remainingMinutes } = body
    const task = record.input.tasks.find(t => t.id === taskId)
    if (!task) throw new ScheduleError('TASK_NOT_FOUND', '任务不在本周计划中。', 404)
    const progressVersion = body.progressVersion ?? 0
    if (!Number.isInteger(progressVersion) || progressVersion < 0) {
      throw new ScheduleError('VALIDATION_ERROR', 'progressVersion 必须是非负整数。', 400)
    }
    const currentProgressVersion = record.progressVersion ?? 0
    if (progressVersion !== currentProgressVersion) {
      throw new ScheduleError('PROGRESS_CONFLICT', '学习进度已变化，请刷新后重新预览。', 409, {
        currentProgressVersion,
        providedProgressVersion: progressVersion,
      })
    }
    if (await this.taskIsCompleted(owner, task)) {
      throw new ScheduleError('TASK_COMPLETED', '该任务已标记完成，不能重排。', 409, {
        taskId,
      })
    }
    const currentTaskProgressVersion = await (this.repository.taskProgressVersion?.(
      owner, task.assignmentId, task.id,
    ) ?? 0)
    // 同一任务的学习进度可能在其他周被修改；周级 progressVersion 发现不了，
    // 因而预览和确认都携带跨所有周的 taskProgressVersion。
    const providedTaskProgressVersion = confirm
      ? (body.preview?.taskProgressVersion ?? body.taskProgressVersion)
      : undefined
    if (confirm && (!Number.isInteger(providedTaskProgressVersion) ||
        providedTaskProgressVersion !== currentTaskProgressVersion)) {
      throw new ScheduleError('PROGRESS_CONFLICT', '该任务的学习进度已变化，请刷新后重新预览。', 409, {
        currentTaskProgressVersion,
        providedTaskProgressVersion: providedTaskProgressVersion ?? null,
      })
    }
    if (!Number.isInteger(remainingMinutes) || remainingMinutes < 1 || remainingMinutes > 480) {
      throw new ScheduleError('VALIDATION_ERROR', '还需时间应为 1–480 分钟的整数。', 400)
    }
    const assignment = record.input.assignments.find(a => a.id === task.assignmentId)
    const original = record.current.items
    const demandAt = async (now, tx) => {
      if (Date.parse(assignment.dueAt) <= now) throw new ScheduleError('PAST_DUE', '作业已截止，无法重排。', 409)
      const other = await this.repository.otherActive(owner, record.week, tx)
      return recoveryDemand(task, original, other, now, remainingMinutes)
    }
    const now = this.clockNowMs()
    const demand = await demandAt(now)
    const { extraMinutes, previousGap, initialMin, remainingMin, demandVersion } = demand
    const { profile, input, planned, addition } = await this.planAddition(record, now, {
      assignments: [assignment],
      tasks: [{ ...task, estimateMin: Math.max(5, extraMinutes), remainingMin: extraMinutes, initialMin: extraMinutes }],
    })
    const preview = {
      version: record.version, timetableVersion: profile.version, taskId, remainingMinutes,
      progressVersion, taskProgressVersion: currentTaskProgressVersion,
      futureMinutes: demand.futureMinutes, extraMinutes, previousGap, demandVersion,
      items: planned.items, gaps: planned.gaps, summary: planned.summary,
      changed: planned.items.length > 0 || extraMinutes !== previousGap,
    }
    if (!confirm) return preview
    if (!isDeepStrictEqual(body.preview, preview)) {
      throw new ScheduleError('PREVIEW_CHANGED', '排期或剩余需求有变化，请重新预览。', 409)
    }
    if (!preview.changed) throw new ScheduleError('NO_CHANGE', '没有可确认的变更。', 409)
    archiveInput(record)
    record.input = {
      ...record.input, availability: addition.availability, blocked: addition.blocked,
      timetableVersion: profile.version, plannedAt: new Date(input.now).toISOString(),
      tasks: record.input.tasks.map(t => t === task ? { ...t, initialMin, remainingMin, demandVersion } : t),
    }
    // 取得用户行锁后，再检查其他周是否已经接手了同一任务。
    const validate = async tx => {
      const latestTaskProgressVersion = await (
        this.repository.lockTaskProgressVersion?.(owner, task.assignmentId, task.id, tx) ??
        currentTaskProgressVersion
      )
      if (latestTaskProgressVersion !== currentTaskProgressVersion) {
        throw new ScheduleError('PROGRESS_CONFLICT', '该任务的学习进度已变化，请刷新后重新预览。', 409, {
          currentTaskProgressVersion: latestTaskProgressVersion,
          providedTaskProgressVersion: currentTaskProgressVersion,
        })
      }
      if (await this.taskIsCompleted(owner, task, tx)) {
        throw new ScheduleError('TASK_COMPLETED', '该任务已标记完成，不能重排。', 409, { taskId })
      }
      const current = this.clockNowMs()
      if (!isDeepStrictEqual(demand, await demandAt(current, tx)) ||
          planned.items.some(item => Date.parse(item.start) < current)) {
        throw new ScheduleError('PREVIEW_CHANGED', '可用时间已变化，请刷新后重新预览。', 409)
      }
    }
    return this.commitAddition(record, planned, now, 'recover', [], validate, {
      expectedProgressVersion: progressVersion,
    })
  }

  async planAddition(record, now, workload) {
    const profile = await this.timetable?.(record.owner) ?? { version: 0, study: [], classes: [] }
    const weekly = expandWeek(profile, record.week)
    const extraBlocks = record.input.extraBlocks ?? []
    const input = {
      week: record.week, now: Math.ceil(now / MINUTE_MS) * MINUTE_MS,
      assignments: workload.assignments, tasks: workload.tasks,
      preferences: record.input.preferences,
      availability: record.input.useStudyTemplate ? weekly.availability : record.input.availability,
      blocked: [...extraBlocks, ...weekly.blocked],
    }
    const planned = generatePlan(input, { reserved: record.current.items })
    const addition = storedInput(normalizeScheduleInput(input), workload.tasks)
    return { profile, input, planned, addition }
  }

  async commitAddition(record, planned, now, operation, covered, validate, options = {}) {
    const items = [...record.current.items, ...planned.items].sort((a, b) => a.start.localeCompare(b.start))
    const { tasks } = normalizeScheduleInput({ ...record.input, now })
    record.version += 1
    record.current = {
      version: record.version, createdAt: new Date(now).toISOString(), operation, items,
      ...summarizeSchedule({ tasks, items, nowMs: now }),
    }
    record.history.push(record.current)
    return this.activate(record, now, covered, validate, options)
  }

  async activate(record, nowMs, covered = null, validateRecovery, options = {}) {
    const { owner, id } = record
    const nowIso = new Date(nowMs).toISOString()
    const supplement = covered !== null
    // 外部作业源不能占用本地数据库事务。内置存储在取得用户行锁后再读取。
    const external = this.listAssignments ? await this.readConfirmed(owner) : null
    const validate = async tx => {
      if (validateRecovery) return validateRecovery(tx)
      const assignments = external ?? await this.readConfirmed?.(owner, tx) ?? record.input.assignments
      const pending = assignments.filter(a => !covered?.includes(a.id))
      const stored = record.input.tasks.filter(t => !covered?.includes(t.assignmentId))
      const latest = await this.workload(owner, record.week, nowMs, pending, stored, tx)
      if (!sameWorkload(stored, latest)) {
        throw new ScheduleError('STALE_ASSIGNMENTS', '作业或其他周的生效计划已变化，请刷新后重新排期。', 409)
      }
      const remaining = new Map(stored.map(task => [task.id, task.remainingMin]))
      for (const item of record.current.items) {
        if (covered?.includes(item.assignmentId)) continue
        const left = (remaining.get(item.taskId) ?? 0) - item.minutes
        if (left < 0) throw new ScheduleError('OVERBOOKED', '时间块超出任务剩余工时，请重新排期。', 409)
        remaining.set(item.taskId, left)
      }
    }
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
      const result = await this.repository.acceptWithOutbox(candidate, eventPayload, {
        validate,
        supplement,
        expectedProgressVersion: options.expectedProgressVersion,
      })
      if (result && result.applied === false) {
        const latest = await this.repository.get(id)
        if (!latest || latest.owner !== owner) {
          throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期草稿', 404)
        }
        if (supplement) {
          if (options.expectedProgressVersion !== undefined &&
              (latest.progressVersion ?? 0) !== options.expectedProgressVersion) {
            throw new ScheduleError('PROGRESS_CONFLICT', '学习进度已变化，请刷新后重新预览。', 409, {
              currentProgressVersion: latest.progressVersion ?? 0,
              providedProgressVersion: options.expectedProgressVersion,
            })
          }
          throw new ScheduleError('VERSION_CONFLICT', '计划已更新，请刷新后重新预览。', 409)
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
          providedVersion: record.version,
        })
      }
      const saved = result?.record ?? candidate
      return toView(saved, saved.current)
    }

    // 兼容没有 Outbox 内存端口：仍以同一乐观锁条件保存，绝不无条件覆盖。
    await validate()
    const saved = await this.repository.save(candidate, {
      expectedVersion: record.version - (supplement ? 1 : 0),
      expectedStatus: supplement ? 'ACTIVE' : 'DRAFT',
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
        providedVersion: record.version - (supplement ? 1 : 0),
      })
    }
    return toView(saved, saved.current)
  }
}
