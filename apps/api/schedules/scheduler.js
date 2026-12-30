import { planTasksForAssignments, ruleBaselineMinutes } from './planner.js'

export { personalizeEstimate, PERSONALIZED_ESTIMATE_CONFIG } from './estimates.js'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const BEIJING_OFFSET_MS = 8 * HOUR_MS

export const CONFIDENCE_FACTORS = Object.freeze({
  confirmed: 1,
  inferred: 0.8,
  unknown: 0.5,
})

const CONFIDENCE_RANK = { confirmed: 3, inferred: 2, unknown: 1 }
const RISK_VALUES = new Set(['low', 'normal', 'high'])
const SLOT_KINDS = new Set(['block', 'fragment'])

export class ScheduleError extends Error {
  constructor(code, message, statusCode = 400, details) {
    super(message)
    this.name = 'ScheduleError'
    this.code = code
    this.statusCode = statusCode
    this.details = details
  }
}

const validationError = (message, details) =>
  new ScheduleError('VALIDATION_ERROR', message, 400, details)

function invalidTime(value, field) {
  return validationError(`${field} 不是有效的时间`, { field, value })
}

/** 把北京时间字面量或带时区的 ISO 字符串转换成 Date。 */
export function parseInstant(value, field = 'time') {
  if (value === undefined || value === null || value === '') {
    throw validationError(`${field} 不能为空`, { field })
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw invalidTime(value, field)
    return new Date(value.getTime())
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalidTime(value, field)
    return new Date(value)
  }
  if (typeof value !== 'string') throw invalidTime(value, field)

  const text = value.trim()
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text)
  if (local) {
    const y = Number(local[1])
    const mo = Number(local[2])
    const d = Number(local[3])
    const h = Number(local[4])
    const mi = Number(local[5])
    const s = local[6] === undefined ? 0 : Number(local[6])
    const utcMs = Date.UTC(y, mo - 1, d, h, mi, s) - BEIJING_OFFSET_MS
    const back = new Date(utcMs + BEIJING_OFFSET_MS)
    const same =
      back.getUTCFullYear() === y &&
      back.getUTCMonth() === mo - 1 &&
      back.getUTCDate() === d &&
      back.getUTCHours() === h &&
      back.getUTCMinutes() === mi &&
      back.getUTCSeconds() === s
    if (!same) throw invalidTime(value, field)
    return new Date(utcMs)
  }

  // 带时区的 ISO 时间才交给 Date.parse，避免服务器时区影响结果。
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) throw invalidTime(value, field)
  const ms = Date.parse(text)
  if (!Number.isFinite(ms)) throw invalidTime(value, field)
  return new Date(ms)
}

export function toBeijingLocal(ms) {
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ')
}

/** 北京时间日期 YYYY-MM-DD。 */
export function dayKey(value) {
  const ms =
    value instanceof Date
      ? value.getTime()
      : typeof value === 'number'
        ? value
        : parseInstant(value, 'time').getTime()
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10)
}

export function normalizeDay(value, field = 'day') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    throw validationError(`${field} 需为 YYYY-MM-DD`, { field, value })
  }
  const text = value.trim()
  const [y, mo, d] = text.split('-').map(Number)
  const back = new Date(Date.UTC(y, mo - 1, d))
  if (
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== mo - 1 ||
    back.getUTCDate() !== d
  ) {
    throw invalidTime(value, field)
  }
  return text
}

export function normalizeWeek(value, nowMs) {
  let day
  if (value === undefined || value === null || value === '') {
    day = dayKey(nowMs)
  } else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    day = normalizeDay(value, 'week')
  } else {
    day = dayKey(parseInstant(value, 'week').getTime())
  }
  const [y, mo, d] = day.split('-').map(Number)
  const date = new Date(Date.UTC(y, mo - 1, d))
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7))
  return date.toISOString().slice(0, 10)
}

function dayStartMs(day) {
  const [y, mo, d] = normalizeDay(day).split('-').map(Number)
  return Date.UTC(y, mo - 1, d) - BEIJING_OFFSET_MS
}

/** 排期周（北京时间周一 00:00 至下周一 00:00）的起止时刻。 */
export function weekBounds(value, nowMs) {
  const week = normalizeWeek(value, nowMs)
  const startMs = dayStartMs(week)
  return { week, startMs, endMs: startMs + 7 * DAY_MS }
}

function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  const merged = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last && range.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, range.endMs)
    } else {
      merged.push({ startMs: range.startMs, endMs: range.endMs })
    }
  }
  return merged
}

function subtractRanges(base, cuts) {
  const mergedCuts = mergeRanges(cuts)
  const out = []
  for (const range of base) {
    let cursor = range.startMs
    for (const cut of mergedCuts) {
      if (cut.endMs <= cursor) continue
      if (cut.startMs >= range.endMs) break
      if (cut.startMs > cursor) {
        out.push({ ...range, startMs: cursor, endMs: Math.min(cut.startMs, range.endMs) })
      }
      cursor = Math.max(cursor, cut.endMs)
      if (cursor >= range.endMs) break
    }
    if (cursor < range.endMs) out.push({ ...range, startMs: cursor, endMs: range.endMs })
  }
  return out.filter(range => range.endMs > range.startMs)
}

function normalizePreferences(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw validationError('preferences 必须是对象')
  }
  const minChunk = raw.minChunk ?? 15
  const requestedMax = raw.maxChunk ?? 120
  // 单块不超过 120 分钟是硬约束，配置只能更小。
  const maxChunk = Math.min(requestedMax, 120)
  const bufferRatio = raw.bufferRatio ?? 0.2
  if (!Number.isInteger(minChunk) || minChunk < 5) {
    throw validationError('preferences.minChunk 需为不小于 5 的整数')
  }
  if (!Number.isInteger(requestedMax) || requestedMax < 5) {
    throw validationError('preferences.maxChunk 需为不小于 5 的整数')
  }
  if (maxChunk < minChunk) {
    throw validationError('preferences.maxChunk 不能小于 minChunk')
  }
  if (typeof bufferRatio !== 'number' || bufferRatio < 0 || bufferRatio >= 1) {
    throw validationError('preferences.bufferRatio 需在 [0, 1) 内')
  }
  const confidenceFactors = { ...CONFIDENCE_FACTORS }
  for (const [key, value] of Object.entries(raw.confidenceFactors ?? {})) {
    if (!(key in confidenceFactors)) {
      throw validationError(`未知的置信度档位：${key}`)
    }
    if (typeof value !== 'number' || value < 0 || value > 1) {
      throw validationError(`置信度系数 ${key} 需在 [0, 1] 内`)
    }
    confidenceFactors[key] = value
  }
  return { minChunk, maxChunk, bufferRatio, confidenceFactors }
}

// 新快照显式区分估时和反馈。旧快照中，首次采纳把总需求设为估时，
// 有独立总需求的旧任务则按反馈保护，避免重排覆盖学生确认过的工时。
export function demandSourceOf(task) {
  if (task.demandSource) return task.demandSource
  if (task.demandVersion > 0 && task.initialMin !== task.estimateMin) return 'feedback'
  return task.estimateSource ?? 'provided'
}

/**
 * 校验并归一化排期输入。时间统一转成毫秒，任务补齐所属作业的课程、标题与截止时间。
 * 返回的对象可被 generatePlan 直接复用，也供 PATCH 校验使用。
 */
export function normalizeScheduleInput(input = {}, normalizeOptions = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw validationError('排期输入必须是对象')
  }
  const now = parseInstant(input.now ?? Date.now(), 'now')
  const nowMs = now.getTime()
  const preferences = normalizePreferences(input.preferences ?? {})

  if (!Array.isArray(input.assignments)) {
    throw validationError('assignments 必须是数组')
  }
  const assignments = []
  const assignmentMap = new Map()
  input.assignments.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      throw validationError(`assignments[${index}] 必须是对象`)
    }
    const id = String(raw.id ?? '').trim()
    const course = String(raw.course ?? '').trim()
    const title = String(raw.title ?? '').trim()
    if (!id || !course || !title) {
      throw validationError(`assignments[${index}] 缺少 id、course 或 title`)
    }
    if (assignmentMap.has(id)) {
      throw validationError(`作业 id 重复：${id}`)
    }
    const dueAt = parseInstant(raw.dueAt, `assignments[${index}].dueAt`)
    const assignment = {
      id,
      course,
      title,
      dueAtMs: dueAt.getTime(),
      deliverable: raw.deliverable == null ? '' : String(raw.deliverable),
      constraints: raw.constraints == null ? '' : String(raw.constraints),
    }
    assignments.push(assignment)
    assignmentMap.set(id, assignment)
  })

  // 任务列表缺省、为空或只覆盖部分作业时，用规则规划补齐未覆盖的已确认作业，
  // 保证空任务列表不会产出空排期，也不会静默遗漏某份已确认作业。
  // 只有这里新生成的任务才接受可信的估时建议；调用方提供的任务与跨周快照原样保留。
  const acceptGeneratedEstimate = generated => {
    const suggestion = normalizeOptions.estimateGeneratedTasks?.(generated, assignmentMap.get(generated.assignmentId))
    return suggestion && typeof suggestion === 'object' ? { ...generated, ...suggestion } : generated
  }
  let taskInput
  if (input.tasks == null || (Array.isArray(input.tasks) && input.tasks.length === 0)) {
    taskInput = planTasksForAssignments(assignments).map(acceptGeneratedEstimate)
  } else if (!Array.isArray(input.tasks)) {
    throw validationError('tasks 必须是数组')
  } else {
    taskInput = [...input.tasks]
    const referenced = new Set(
      input.tasks.map(raw => String(raw?.assignmentId ?? '').trim()).filter(Boolean),
    )
    const missing = assignments.filter(assignment => !referenced.has(assignment.id))
    if (missing.length > 0) {
      const usedIds = new Set(
        input.tasks
          .map(raw => (raw?.id == null ? '' : String(raw.id).trim()))
          .filter(Boolean),
      )
      for (const generated of planTasksForAssignments(missing)) {
        let suffix = 1
        let id = generated.id
        while (usedIds.has(id)) {
          suffix += 1
          id = `${generated.id}-${suffix}`
        }
        usedIds.add(id)
        taskInput.push(acceptGeneratedEstimate({ ...generated, id }))
      }
    }
  }

  const tasks = []
  const taskIds = new Set()
  taskInput.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      throw validationError(`tasks[${index}] 必须是对象`)
    }
    const id = String(raw.id ?? `task-${index + 1}`).trim()
    if (!id || taskIds.has(id)) throw validationError(`任务 id 为空或重复：${id}`)
    const assignment = assignmentMap.get(String(raw.assignmentId ?? '').trim())
    if (!assignment) {
      throw validationError(`tasks[${index}] 引用了不存在的作业：${raw.assignmentId}`)
    }
    const estimateMin = raw.estimateMin
    if (!Number.isInteger(estimateMin) || estimateMin < 5 || estimateMin > 480) {
      throw validationError('任务估时需为 5–480 分钟的整数', { taskId: id })
    }
    const remainingMin = raw.remainingMin ?? estimateMin
    // 学生确认的追加需求可以超过最初估时。版本和总量只来自服务端快照。
    const demandVersion = Number.isSafeInteger(raw.demandVersion) && raw.demandVersion > 0 ? raw.demandVersion : 0
    const limit = demandVersion && Number.isSafeInteger(raw.initialMin) ? raw.initialMin : estimateMin
    if (
      !Number.isInteger(remainingMin) ||
      remainingMin < 0 ||
      remainingMin > limit
    ) {
      throw validationError('任务剩余工时需为 0–估时 的整数', { taskId: id })
    }
    const risk = raw.risk ?? 'normal'
    if (!RISK_VALUES.has(risk)) throw validationError(`未知的任务风险等级：${risk}`)
    const estimateSource =
      raw.estimateSource == null
        ? 'provided'
        : String(raw.estimateSource).trim().slice(0, 40) || 'provided'
    const estimateBasis =
      raw.estimateBasis == null
        ? '调用方提供估时'
        : String(raw.estimateBasis).trim().slice(0, 500)
    // baseEstimateMin 永远是原始规则基准，不随个性化估时、反馈剩余工时或重排改变。
    // 只有服务端生成且带可信来源的任务才有基准；手工估时返回 null。
    const baseEstimateMin = ruleBaselineMinutes({
      estimateSource,
      estimateMin,
      baseEstimateMin: raw.baseEstimateMin,
    })
    const sampleCount =
      Number.isInteger(raw.sampleCount) && raw.sampleCount >= 0
        ? Math.min(raw.sampleCount, 1000)
        : 0
    const factor =
      typeof raw.factor === 'number' && Number.isFinite(raw.factor) && raw.factor > 0
        ? raw.factor
        : 1
    const fallbackReason =
      raw.fallbackReason == null ? null : String(raw.fallbackReason).trim().slice(0, 60) || null
    // 中位比是历史原始统计值，factor 是夹紧到上下限后的实际采用系数。
    const medianRatio =
      typeof raw.medianRatio === 'number' && Number.isFinite(raw.medianRatio) && raw.medianRatio > 0
        ? raw.medianRatio
        : null
    tasks.push({
      id,
      assignmentId: assignment.id,
      course: assignment.course,
      title: raw.title == null ? assignment.title : String(raw.title),
      dueAtMs: assignment.dueAtMs,
      estimateMin,
      baseEstimateMin,
      remainingMin,
      sampleCount,
      factor,
      medianRatio,
      // 保留服务端确认过的总需求，后续工作量和重排不能因重新规范化而丢失。
      initialMin: limit,
      demandVersion,
      demandSource: demandSourceOf(raw),
      risk,
      estimateSource,
      estimateBasis,
      fallbackReason,
    })
    taskIds.add(id)
  })

  // 防御性校验：任何已确认作业都不能被任务列表遗漏。
  const coveredAssignments = new Set(tasks.map(task => task.assignmentId))
  const uncoveredAssignments = assignments.filter(
    assignment => !coveredAssignments.has(assignment.id),
  )
  if (uncoveredAssignments.length > 0) {
    throw validationError('每份已确认作业都必须至少有一个任务', {
      assignmentIds: uncoveredAssignments.map(assignment => assignment.id),
    })
  }

  if (input.availability != null && !Array.isArray(input.availability)) {
    throw validationError('availability 必须是数组')
  }
  const availability = (input.availability ?? []).map((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      throw validationError(`availability[${index}] 必须是对象`)
    }
    const start = parseInstant(raw.start, `availability[${index}].start`)
    const end = parseInstant(raw.end, `availability[${index}].end`)
    if (end <= start) throw validationError(`availability[${index}] 结束时间必须晚于开始时间`)
    const confidence = raw.confidence ?? 'inferred'
    if (!(confidence in CONFIDENCE_FACTORS)) {
      throw validationError(`availability[${index}] 置信度无效：${confidence}`)
    }
    const maxBlock = raw.maxBlock ?? preferences.maxChunk
    if (!Number.isInteger(maxBlock) || maxBlock < 5 || maxBlock > 480) {
      throw validationError(`availability[${index}].maxBlock 需为 5–480 的整数`)
    }
    const kind = raw.kind ?? 'block'
    if (!SLOT_KINDS.has(kind)) {
      throw validationError(`availability[${index}].kind 需为 block 或 fragment`)
    }
    return {
      id: raw.id == null ? `slot-${index + 1}` : String(raw.id),
      startMs: start.getTime(),
      endMs: end.getTime(),
      confidence,
      maxBlock,
      kind,
      source: raw.source == null ? 'self' : String(raw.source),
    }
  })

  if (input.blocked != null && !Array.isArray(input.blocked)) {
    throw validationError('blocked 必须是数组')
  }
  const blocked = (input.blocked ?? []).map((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      throw validationError(`blocked[${index}] 必须是对象`)
    }
    const start = parseInstant(raw.start, `blocked[${index}].start`)
    const end = parseInstant(raw.end, `blocked[${index}].end`)
    if (end <= start) throw validationError(`blocked[${index}] 结束时间必须晚于开始时间`)
    return {
      startMs: start.getTime(),
      endMs: end.getTime(),
      reason: raw.reason == null ? '固定占用' : String(raw.reason),
      source: raw.source == null ? 'blocked' : String(raw.source),
    }
  })

  let scopeDays = null
  if (input.scopeDays != null) {
    if (!Array.isArray(input.scopeDays) || input.scopeDays.length === 0) {
      throw validationError('scopeDays 必须是非空日期数组')
    }
    scopeDays = [...new Set(input.scopeDays.map((day, index) => normalizeDay(day, `scopeDays[${index}]`)))]
  }

  // week 默认取当前北京时间所在周的周一；所有排期时间块必须落在该周内。
  const week = normalizeWeek(input.week, nowMs)
  const window = weekBounds(week)
  if (scopeDays) {
    for (const day of scopeDays) {
      const startMs = dayStartMs(day)
      if (startMs < window.startMs || startMs + DAY_MS > window.endMs) {
        throw new ScheduleError('OUTSIDE_WEEK', 'scopeDays 必须位于所选排期周内', 422, {
          week,
          day,
          weekStart: new Date(window.startMs).toISOString(),
          weekEnd: new Date(window.endMs).toISOString(),
        })
      }
    }
  }

  return {
    nowMs,
    nowIso: now.toISOString(),
    week,
    weekStartMs: window.startMs,
    weekEndMs: window.endMs,
    preferences,
    assignments,
    tasks,
    availability,
    blocked,
    scopeDays,
    usePersonalized: input.usePersonalized === true,
  }
}

/** 合并重叠的可用时段，置信度取更保守的一档，避免容量重复计算。 */
function mergeAvailability(slots) {
  const sorted = [...slots].sort((a, b) => a.startMs - b.startMs || b.endMs - a.endMs)
  const merged = []
  for (const slot of sorted) {
    const last = merged[merged.length - 1]
    if (last && slot.startMs < last.endMs) {
      last.endMs = Math.max(slot.endMs > last.endMs ? slot.endMs : last.endMs, last.endMs)
      if (CONFIDENCE_RANK[slot.confidence] < CONFIDENCE_RANK[last.confidence]) {
        last.confidence = slot.confidence
      }
      last.maxBlock = Math.min(last.maxBlock, slot.maxBlock)
      last.kind = last.kind === 'fragment' && slot.kind === 'fragment' ? 'fragment' : 'block'
    } else {
      merged.push({ ...slot })
    }
  }
  return merged
}

function clipRangesToWindow(ranges, startMs, endMs) {
  const out = []
  for (const range of ranges) {
    const clippedStart = Math.max(range.startMs, startMs)
    const clippedEnd = Math.min(range.endMs, endMs)
    if (clippedEnd > clippedStart) out.push({ ...range, startMs: clippedStart, endMs: clippedEnd })
  }
  return out
}

function clipRangesToDays(ranges, days) {
  const windows = [...new Set(days)].sort().map(day => ({
    startMs: dayStartMs(day),
    endMs: dayStartMs(day) + DAY_MS,
  }))
  const out = []
  for (const range of ranges) {
    for (const window of windows) {
      const startMs = Math.max(range.startMs, window.startMs)
      const endMs = Math.min(range.endMs, window.endMs)
      if (endMs > startMs) out.push({ ...range, startMs, endMs })
    }
  }
  return out
}

/**
 * 可用时段先去重合并，再扣除固定占用（blocked），按需要裁剪到 now 之后或指定日期。
 * 返回的是原始空闲区间，不包含置信度折算后的容量。
 */
export function buildFreeIntervals(normalized, options = {}) {
  const {
    nowMs = normalized.nowMs,
    scopeDays = normalized.scopeDays,
    clipPast = true,
  } = options
  const cuts = mergeRanges(normalized.blocked)
  let pieces = []
  for (const slot of mergeAvailability(normalized.availability)) {
    pieces.push(...subtractRanges([slot], cuts))
  }
  const weekStartMs =
    normalized.weekStartMs ?? weekBounds(normalized.week).startMs
  const weekEndMs =
    normalized.weekEndMs ?? weekStartMs + 7 * DAY_MS
  pieces = clipRangesToWindow(pieces, weekStartMs, weekEndMs)
  if (scopeDays) pieces = clipRangesToDays(pieces, scopeDays)
  if (clipPast && nowMs != null) {
    pieces = pieces
      .map(piece => ({ ...piece, startMs: Math.max(piece.startMs, nowMs) }))
      .filter(piece => piece.endMs > piece.startMs)
  }
  return pieces.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
}

export function slotCapacity(slot, preferences) {
  const durationMs = slot.endMs - slot.startMs
  const factor = preferences.confidenceFactors[slot.confidence] ?? 0.8
  const capacity = Math.max(
    0,
    Math.floor((durationMs * factor - durationMs * preferences.bufferRatio) / MINUTE_MS),
  )
  return {
    capacityMinutes: capacity,
    maxTake: Math.min(preferences.maxChunk, slot.maxBlock, capacity),
  }
}

function normalizeFixedItems(raw, normalized, defaultLocked) {
  if (raw == null) return []
  if (!Array.isArray(raw)) throw validationError('fixedItems 必须是数组')
  const taskMap = new Map(normalized.tasks.map(task => [task.id, task]))
  const ids = new Set()
  const items = raw.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw validationError(`fixedItems[${index}] 必须是对象`)
    }
    const taskId = String(item.taskId ?? '').trim()
    const task = taskMap.get(taskId)
    if (!task) {
      throw validationError(`fixedItems[${index}] 引用了不存在的任务：${item.taskId}`)
    }
    const start = parseInstant(item.start, `fixedItems[${index}].start`)
    const end = parseInstant(item.end, `fixedItems[${index}].end`)
    const durationMs = end.getTime() - start.getTime()
    if (durationMs <= 0) throw validationError(`fixedItems[${index}] 结束时间必须晚于开始时间`)
    if (durationMs % MINUTE_MS !== 0) {
      throw validationError(`fixedItems[${index}] 必须按整分钟对齐`)
    }
    const minutes = durationMs / MINUTE_MS
    if (minutes < normalized.preferences.minChunk || minutes > normalized.preferences.maxChunk) {
      throw new ScheduleError(
        'FIXED_ITEM_DURATION',
        `固定时间块需为 ${normalized.preferences.minChunk}–${normalized.preferences.maxChunk} 分钟`,
        409,
        { itemId: item.id ?? null, minutes },
      )
    }
    const weekStartMs =
      normalized.weekStartMs ?? weekBounds(normalized.week).startMs
    const weekEndMs =
      normalized.weekEndMs ?? weekStartMs + 7 * DAY_MS
    if (start.getTime() < weekStartMs || end.getTime() > weekEndMs) {
      throw new ScheduleError('FIXED_ITEM_OUTSIDE_WEEK', '固定时间块必须位于所选排期周内', 409, {
        itemId: item.id ?? null,
        week: normalized.week,
        weekStart: new Date(weekStartMs).toISOString(),
        weekEnd: new Date(weekEndMs).toISOString(),
      })
    }
    if (end.getTime() > task.dueAtMs) {
      throw new ScheduleError('FIXED_ITEM_AFTER_DUE', '固定时间块晚于任务截止时间', 409, {
        itemId: item.id ?? null,
        taskId,
        dueAt: new Date(task.dueAtMs).toISOString(),
      })
    }
    let id = item.id == null ? `fixed-${taskId}-${start.getTime()}` : String(item.id)
    if (ids.has(id)) throw validationError(`固定时间块 id 重复：${id}`)
    ids.add(id)

    if (id.length === 0) id = `fixed-${taskId}-${start.getTime()}`
    return {
      id,
      taskId,
      assignmentId: task.assignmentId,
      course: task.course,
      title: item.title == null ? task.title : String(item.title),
      startMs: start.getTime(),
      endMs: end.getTime(),
      minutes,
      locked: item.locked === undefined ? defaultLocked : item.locked === true,
      confidence: item.confidence == null ? 'confirmed' : String(item.confidence),
      slotId: item.slotId == null ? null : String(item.slotId),
      reason: item.reason == null ? '保留原有时间块' : String(item.reason),
      adjusted: item.adjusted === true,
    }
  })

  const sorted = [...items].sort((a, b) => a.startMs - b.startMs)
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].startMs < sorted[i - 1].endMs) {
      throw new ScheduleError('FIXED_ITEM_CONFLICT', '固定时间块之间存在重叠', 409, {
        items: [sorted[i - 1].id, sorted[i].id],
      })
    }
  }
  for (const item of items) {
    const conflict = normalized.blocked.find(
      blocked => item.startMs < blocked.endMs && item.endMs > blocked.startMs,
    )
    if (conflict) {
      throw new ScheduleError('FIXED_ITEM_CONFLICT', '固定时间块与固定占用重叠', 409, {
        itemId: item.id,
        blocked: conflict.reason,
      })
    }
  }
  return items
}

function effectiveMinutesForGap(task, remainingMinutes, nowMs) {
  return {
    taskId: task.id,
    assignmentId: task.assignmentId,
    course: task.course,
    title: task.title,
    dueAt: new Date(task.dueAtMs).toISOString(),
    remainingMinutes,
    overdue: task.dueAtMs <= nowMs,
    suggestions: [
      { type: 'defer', label: '挪后', detail: '与教师确认能否延后截止时间，再把剩余工时排进新的时段' },
      { type: 'shorten', label: '缩短', detail: '缩减范围或交付物，把剩余工时降到可排范围内' },
      { type: 'split', label: '拆分', detail: '拆成更小任务，或减少碎片时段来补足可用时间' },
      { type: 'drop', label: '放弃', detail: '放弃该任务或降低优先级，避免影响其他截止更近的作业' },
    ],
  }
}

function buildGaps(taskRemaining, tasks, nowMs) {
  const taskMap = new Map(tasks.map(task => [task.id, task]))
  const gaps = []
  for (const [taskId, remainingMinutes] of taskRemaining) {
    if (remainingMinutes <= 0) continue
    const task = taskMap.get(taskId)
    if (!task) continue
    gaps.push(effectiveMinutesForGap(task, remainingMinutes, nowMs))
  }
  gaps.sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.taskId.localeCompare(b.taskId))
  return gaps
}

function buildRisks(gaps, nowMs) {
  return gaps.map(gap => {
    const dueMs = parseInstant(gap.dueAt, 'dueAt').getTime()
    const remainingHours = (dueMs - nowMs) / HOUR_MS
    const high = gap.overdue || remainingHours <= 48
    let message
    if (gap.overdue) {
      message = `已过截止时间，仍有 ${gap.remainingMinutes} 分钟未排入`
    } else if (high) {
      message = `距截止不足 48 小时，仍有 ${gap.remainingMinutes} 分钟未排入`
    } else {
      message = `距截止约 ${Math.ceil(remainingHours / 24)} 天，仍有 ${gap.remainingMinutes} 分钟未排入`
    }
    return {
      date: dayKey(dueMs),
      level: high ? 'high' : 'medium',
      taskId: gap.taskId,
      course: gap.course,
      title: gap.title,
      remainingMinutes: gap.remainingMinutes,
      message,
    }
  })
}

function buildSummary(tasks, items, gaps, risks) {
  const scheduledMinutes = items.reduce((sum, item) => sum + item.minutes, 0)
  const unscheduledMinutes = gaps.reduce((sum, gap) => sum + gap.remainingMinutes, 0)
  return {
    taskCount: tasks.length,
    itemCount: items.length,
    scheduledMinutes,
    unscheduledMinutes,
    gapCount: gaps.length,
    highRiskCount: risks.filter(risk => risk.level === 'high').length,
  }
}

function slotPriority(slot, task, remaining, items) {
  let score = 0
  const adjacentSameCourse = items.some(
    item => item.endMs === slot.cursorMs && item.course === task.course,
  )
  if (adjacentSameCourse) score += 2
  if (slot.kind === 'fragment') {
    // 碎片时段优先放短任务，长任务尽量用整块。
    score += remaining <= 60 ? -1 : 1
  }
  return score
}

function buildReason(task, slot, take, capacity, dueMs) {
  const confidenceLabel = { confirmed: '已确认', inferred: '推断', unknown: '未确认' }[slot.confidence]
  const kindLabel = slot.kind === 'fragment' ? '碎片' : '整块'
  return `按截止时间优先安排（截止 ${toBeijingLocal(dueMs)}）；该时段为${confidenceLabel}${kindLabel}空闲，折算后可用 ${capacity} 分钟，本次排入 ${take} 分钟`
}

function publicItem(item) {
  return {
    id: item.id,
    taskId: item.taskId,
    assignmentId: item.assignmentId,
    course: item.course,
    title: item.title,
    start: new Date(item.startMs).toISOString(),
    end: new Date(item.endMs).toISOString(),
    minutes: item.minutes,
    locked: item.locked === true,
    confidence: item.confidence,
    slotId: item.slotId ?? null,
    reason: item.reason,
    adjusted: item.adjusted === true,
  }
}

function uniqueItemId(base, items) {
  let id = base
  let suffix = 2
  while (items.some(item => item.id === id)) {
    id = `${base}-${suffix}`
    suffix += 1
  }
  return id
}

/**
 * 纯函数排期：输入已确认作业、任务、可用时段、固定占用与偏好，
 * 输出无冲突时间块、缺口和建议。不读写数据库，不调用模型，不发提醒。
 *
 * tasks[].remainingMin 表示“还需要排入的分钟数”。
 * fixedItems / lockedItems 中已有的时间块会原样保留；如果传 lockedItems，
 * 未显式写 locked 的块默认视为锁定。fixedItems 会从可用容量中扣除。
 */
export function generatePlan(input = {}, { reserved = [] } = {}) {
  const normalized = normalizeScheduleInput(input)
  const { nowMs, preferences, tasks, assignments } = normalized

  const fixedRaw = input.fixedItems !== undefined ? input.fixedItems : input.lockedItems
  const fixedDefaultLocked = input.fixedItems === undefined && input.lockedItems !== undefined
  const fixedItems = normalizeFixedItems(fixedRaw ?? [], normalized, fixedDefaultLocked)

  const free = buildFreeIntervals(normalized, {
    nowMs,
    scopeDays: normalized.scopeDays,
    clipPast: true,
  })
  // 补排时，原计划只占用时间和容量，不再作为新任务或新时间块返回。
  const fixedRanges = mergeRanges([
    ...fixedItems.map(item => ({ startMs: item.startMs, endMs: item.endMs })),
    ...reserved.map(item => ({ startMs: Date.parse(item.start), endMs: Date.parse(item.end) })),
  ])
  const slots = []
  for (const piece of free) {
    // 锁定块也消耗原时段的可用额度。切割后再次按比例折算会把原有缓冲排成作业。
    const parts = subtractRanges([piece], fixedRanges)
    const freeMs = parts.reduce((total, part) => total + part.endMs - part.startMs, 0)
    const fixedMinutes = Math.ceil((piece.endMs - piece.startMs - freeMs) / MINUTE_MS)
    const { capacityMinutes: total, maxTake } = slotCapacity(piece, preferences)
    const budget = { left: total - fixedMinutes }
    for (const remainingPiece of parts) {
      const capacityMinutes = Math.min(budget.left,
        Math.floor((remainingPiece.endMs - remainingPiece.startMs) / MINUTE_MS))
      if (capacityMinutes < preferences.minChunk) continue
      slots.push({
        ...remainingPiece,
        budget,
        capacityMinutes,
        maxTake,
        usedMinutes: 0,
        cursorMs: remainingPiece.startMs,
      })
    }
  }

  const items = [...fixedItems]
  const taskRemaining = new Map(tasks.map(task => [task.id, task.remainingMin]))
  const order = tasks
    .filter(task => task.remainingMin > 0)
    .sort((a, b) => a.dueAtMs - b.dueAtMs || a.id.localeCompare(b.id))

  for (const task of order) {
    let remaining = taskRemaining.get(task.id)
    if (remaining < preferences.minChunk) continue

    const orderedSlots = [...slots].sort((a, b) => {
      const aCursor = a.startMs + a.usedMinutes * MINUTE_MS
      const bCursor = b.startMs + b.usedMinutes * MINUTE_MS
      return (
        slotPriority({ ...a, cursorMs: aCursor }, task, remaining, items) -
          slotPriority({ ...b, cursorMs: bCursor }, task, remaining, items) ||
        aCursor - bCursor ||
        a.startMs - b.startMs
      )
    })

    // 将单块上限与时段总容量分开。尾数不足最短块时，只有确认下一块能放下才挪分钟。
    function room(slot, previous, taken = 0) {
      if (slot.confidence === 'unknown' && task.risk !== 'low') return 0
      const used = slot.usedMinutes + (slot === previous ? taken : 0)
      const available = Math.floor((Math.min(slot.endMs, task.dueAtMs) - slot.startMs) / MINUTE_MS)
      return Math.min(slot.maxTake, slot.budget.left - (slot.budget === previous?.budget ? taken : 0),
        slot.capacityMinutes - used, available - used)
    }
    const min = preferences.minChunk
    for (const [index, slot] of orderedSlots.entries()) {
      if (remaining < preferences.minChunk) break
      while (remaining >= min) {
        let take = Math.min(remaining, room(slot))
        if (take < min) break
        if (take < remaining && remaining - take < min) {
          const reduced = remaining - min
          if (reduced >= min && orderedSlots.slice(index).some(s => room(s, slot, reduced) >= min)) {
            take = reduced
          } else if (orderedSlots.slice(index + 1).some(s => room(s) >= remaining)) {
            break
          }
        }
        const startMs = slot.cursorMs
        const endMs = startMs + take * MINUTE_MS
        items.push({
          id: uniqueItemId(`item-${task.id}-${startMs}`, reserved.length ? [...reserved, ...items] : items),
          taskId: task.id,
          assignmentId: task.assignmentId,
          course: task.course,
          title: task.title,
          startMs, endMs, minutes: take,
          locked: false,
          confidence: slot.confidence,
          slotId: slot.id,
          reason: buildReason(task, slot, take, slot.capacityMinutes, task.dueAtMs),
          adjusted: false,
        })
        slot.usedMinutes += take
        slot.budget.left -= take
        slot.cursorMs = endMs
        remaining -= take
        taskRemaining.set(task.id, remaining)
      }
    }
  }

  const sortedItems = [...items]
    .sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id))
    .map(publicItem)
  const gaps = buildGaps(taskRemaining, tasks, nowMs)
  const risks = buildRisks(gaps, nowMs)
  return {
    week: normalized.week,
    generatedAt: normalized.nowIso,
    items: sortedItems,
    gaps,
    risks,
    summary: buildSummary(tasks, sortedItems, gaps, risks),
  }
}

/** 只按当前时间块重算缺口与风险，用于不触发 replan 的拖动/锁定/删除。 */
export function summarizeSchedule({ tasks, items, nowMs }) {
  const placed = new Map()
  for (const item of items) {
    placed.set(item.taskId, (placed.get(item.taskId) ?? 0) + (item.minutes ?? 0))
  }
  const taskRemaining = new Map()
  for (const task of tasks) {
    const base = task.remainingMin ?? task.estimateMin
    taskRemaining.set(task.id, Math.max(0, base - (placed.get(task.id) ?? 0)))
  }
  const gaps = buildGaps(taskRemaining, tasks, nowMs)
  const risks = buildRisks(gaps, nowMs)
  return {
    gaps,
    risks,
    summary: buildSummary(tasks, items, gaps, risks),
  }
}

/**
 * 校验一个时间块能否移动到 [startMs, endMs)：
 * 不早于 now、不晚于截止、不超单块上限、不占 blocked、不与已有块重叠、
 * 落在可用时段内，且未知时段只接受低风险任务。
 */
export function validatePlacement({ normalized, task, item, startMs, endMs, items }) {
  const { preferences, nowMs } = normalized
  const durationMs = endMs - startMs
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw validationError('时间块结束时间必须晚于开始时间')
  }
  if (durationMs % MINUTE_MS !== 0) throw validationError('时间块需按整分钟对齐')
  const minutes = durationMs / MINUTE_MS
  if (minutes < preferences.minChunk) {
    throw new ScheduleError(
      'ITEM_TOO_SHORT',
      `单个时间块不能短于 ${preferences.minChunk} 分钟`,
      422,
      { minutes },
    )
  }
  if (minutes > preferences.maxChunk) {
    throw new ScheduleError(
      'ITEM_TOO_LONG',
      `单个时间块不能超过 ${preferences.maxChunk} 分钟`,
      422,
      { minutes },
    )
  }
  if (startMs < nowMs) {
    throw new ScheduleError('PAST_TIME', '不能把时间块移动到过去', 422, {
      now: new Date(nowMs).toISOString(),
    })
  }
  const weekStartMs =
    normalized.weekStartMs ?? weekBounds(normalized.week).startMs
  const weekEndMs =
    normalized.weekEndMs ?? weekStartMs + 7 * DAY_MS
  if (startMs < weekStartMs || endMs > weekEndMs) {
    throw new ScheduleError(
      'OUTSIDE_WEEK',
      '时间块必须位于所选排期周内（北京时间周一 00:00 至下周一 00:00）',
      422,
      {
        week: normalized.week,
        weekStart: new Date(weekStartMs).toISOString(),
        weekEnd: new Date(weekEndMs).toISOString(),
      },
    )
  }
  if (endMs > task.dueAtMs) {
    throw new ScheduleError('AFTER_DUE', '时间块不能晚于任务截止时间', 422, {
      dueAt: new Date(task.dueAtMs).toISOString(),
    })
  }
  const blockedConflict = normalized.blocked.find(
    blocked => startMs < blocked.endMs && endMs > blocked.startMs,
  )
  if (blockedConflict) {
    const reason = blockedConflict.source === 'class'
      ? '目标时间与「' + blockedConflict.reason + '」上课时间重叠，请选择课外时段。'
      : '目标时段与固定占用重叠'
    throw new ScheduleError('SLOT_CONFLICT', reason, 409, {
      blocked: blockedConflict.reason,
    })
  }
  const otherConflict = items.find(other => {
    if (other.id === item.id) return false
    const otherStart = parseInstant(other.start).getTime()
    const otherEnd = parseInstant(other.end).getTime()
    return startMs < otherEnd && endMs > otherStart
  })
  if (otherConflict) {
    throw new ScheduleError('SLOT_CONFLICT', '目标时段与其他时间块重叠', 409, {
      itemId: otherConflict.id,
    })
  }
  const free = buildFreeIntervals(normalized, {
    nowMs,
    scopeDays: null,
    clipPast: false,
  })
  const host = free.find(
    piece => startMs >= piece.startMs && endMs <= piece.endMs,
  )
  if (!host) {
    throw new ScheduleError('OUTSIDE_AVAILABILITY', '目标时段不在可用时段内', 422, {
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
    })
  }
  if (host.confidence === 'unknown' && task.risk !== 'low') {
    throw new ScheduleError('UNKNOWN_SLOT_RISK', '高风险或普通任务不能排进未确认时段', 422, {
      confidence: host.confidence,
      risk: task.risk,
    })
  }
  if (minutes > host.maxBlock) {
    throw new ScheduleError('ITEM_TOO_LONG', `目标时段的单块上限为 ${host.maxBlock} 分钟`, 422, {
      minutes, maxBlock: host.maxBlock,
    })
  }
  const otherMinutes = items.reduce((sum, other) =>
    other.id !== item.id && other.taskId === task.id ? sum + other.minutes : sum, 0)
  if (minutes + otherMinutes > task.remainingMin) {
    throw new ScheduleError('OVERBOOKED', '调整后超出任务剩余工时，请缩短时间块。', 409)
  }
  return { slot: host, minutes }
}
