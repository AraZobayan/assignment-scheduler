import { isUuid } from '../identity.js'
import { rowToRecord } from '../schedules/repository.js'
import { rowToProgress } from './repository.js'

const SEP = '\u0000'

function taskKey(assignmentId, taskId) {
  return `${assignmentId}${SEP}${taskId}`
}

function blockKey(scheduleId, itemId) {
  return `${scheduleId}${SEP}${itemId}`
}

function asObject(value, fallback) {
  if (value == null) return fallback
  if (typeof value === 'string') {
    try {
      return JSON.parse(value)
    } catch {
      return fallback
    }
  }
  return value
}

function itemEndMs(item) {
  if (!item?.end) return 0
  const value = Date.parse(item.end)
  return Number.isFinite(value) ? value : 0
}

function compareRows(a, b, itemsByBlock) {
  const aItem = itemsByBlock.get(blockKey(a.scheduleId, a.itemId))
  const bItem = itemsByBlock.get(blockKey(b.scheduleId, b.itemId))
  return (
    itemEndMs(aItem) - itemEndMs(bItem) ||
    String(a.recordedAt ?? '').localeCompare(String(b.recordedAt ?? '')) ||
    String(a.scheduleId ?? '').localeCompare(String(b.scheduleId ?? '')) ||
    String(a.itemId).localeCompare(String(b.itemId))
  )
}

/**
 * 个性化估时使用的规则基线。只有规则规划器产生的任务才有资格进入历史样本；
 * 手工估时（包括客户端自行携带的 baseEstimateMin）不能作为规则基准。
 */
function baselineMinutes(task) {
  if (task?.estimateSource !== 'rules') return null
  if (Number.isInteger(task?.baseEstimateMin) && task.baseEstimateMin > 0) {
    return task.baseEstimateMin
  }
  // 兼容还没写 baseEstimateMin 的历史规则任务。
  if (Number.isInteger(task?.estimateMin) && task.estimateMin > 0) {
    return task.estimateMin
  }
  return null
}

async function loadActiveProgress(db, owner, executor) {
  if (!isUuid(owner)) return { activeRecords: [], rows: [] }
  const scheduleResult = await executor.query(
    `SELECT * FROM schedules
     WHERE owner_id = $1 AND status = 'ACTIVE'
     ORDER BY week, accepted_at, created_at`,
    [owner],
  )
  const activeRecords = scheduleResult.rows.map(raw => {
    const record = rowToRecord(raw)
    record.input = asObject(record.input, {})
    record.current = asObject(record.current, { items: [] })
    record.history = asObject(record.history, [])
    return record
  })
  if (activeRecords.length === 0) return { activeRecords, rows: [] }
  const activeIds = new Set(activeRecords.map(record => record.id))
  const progressResult = await executor.query(
    'SELECT * FROM task_progress WHERE owner_id = $1 ORDER BY recorded_at, item_id',
    [owner],
  )
  const rows = progressResult.rows
    .map(rowToProgress)
    .filter(row => activeIds.has(row.scheduleId))
  return { activeRecords, rows }
}

function latestProgressByTask(activeRecords, rows) {
  const itemsByBlock = new Map()
  const taskMeta = new Map()
  const courseByAssignment = new Map()
  for (const record of activeRecords) {
    for (const snapshot of [record.current, ...(record.history ?? [])]) {
      for (const item of snapshot?.items ?? []) {
        itemsByBlock.set(blockKey(record.id, item.id), item)
      }
    }
    for (const assignment of record.input.assignments ?? []) {
      if (!courseByAssignment.has(assignment.id)) {
        courseByAssignment.set(assignment.id, assignment.course)
      }
    }
    for (const task of record.input.tasks ?? []) {
      const key = taskKey(task.assignmentId, task.id)
      const previous = taskMeta.get(key)
      // 优先保留带规则基准的任务元数据；如果没有规则基线也保留一份，
      // 是否进入历史样本由 baselineMinutes 根据来源决定。
      if (!previous || baselineMinutes(task) != null || baselineMinutes(previous) == null) {
        taskMeta.set(key, task)
      }
    }
  }

  const rowsByTask = new Map()
  for (const row of rows) {
    const key = taskKey(row.assignmentId, row.taskId)
    if (!rowsByTask.has(key)) rowsByTask.set(key, [])
    rowsByTask.get(key).push(row)
  }

  const latestByTask = new Map()
  for (const [key, related] of rowsByTask) {
    const sorted = [...related].sort((a, b) => compareRows(a, b, itemsByBlock))
    latestByTask.set(key, { latest: sorted[sorted.length - 1], related })
  }
  return { itemsByBlock, taskMeta, courseByAssignment, latestByTask, activeById: new Map(activeRecords.map(r => [r.id, r])) }
}

/**
 * 排期过滤使用的完成键：不关心估时来源，只要该任务所有生效周的最新学习结果是
 * 已完成，就不能继续排期。手工估时任务也适用。
 */
export async function listCompletedTaskKeys(db, owner, executor = db) {
  const { activeRecords, rows } = await loadActiveProgress(db, owner, executor)
  if (rows.length === 0) return []
  const { latestByTask } = latestProgressByTask(activeRecords, rows)
  const keys = []
  for (const { latest } of latestByTask.values()) {
    if (latest?.status !== 'done') continue
    keys.push({ assignmentId: latest.assignmentId, taskId: latest.taskId })
  }
  return keys.sort((a, b) =>
    taskKey(a.assignmentId, a.taskId).localeCompare(taskKey(b.assignmentId, b.taskId)),
  )
}

export async function isTaskCompleted(db, owner, assignmentId, taskId, executor = db) {
  if (!assignmentId || !taskId) return false
  const keys = await listCompletedTaskKeys(db, owner, executor)
  return keys.some(task => task.assignmentId === assignmentId && task.taskId === taskId)
}

/**
 * 供组员 B 的个性化估时读取的“已完成规则任务”列表。
 * 每个作业任务只返回一行，跨周和重排后仍不会重复；未完成、只标记“本次未做”、
 * 没有规则基线或实际投入为 0 的任务不纳入。手工估时任务即使已完成也不进入本列表。
 *
 * 完成状态在实际投入的所有生效周之间统一判断：取时间块结束时间最晚的
 * 学习结果，不能因为某一周较早的记录是 done，就忽略之后周次的未完成记录。
 */
export async function listCompletedTasks(db, owner, executor = db) {
  const { activeRecords, rows } = await loadActiveProgress(db, owner, executor)
  if (rows.length === 0) return []
  const { taskMeta, courseByAssignment, latestByTask, activeById } =
    latestProgressByTask(activeRecords, rows)

  const completed = []
  for (const [key, { latest, related }] of latestByTask) {
    if (latest.status !== 'done') continue

    const task = taskMeta.get(key)
    if (!task) continue
    const baseline = baselineMinutes(task)
    if (baseline == null) continue
    const actualMinutes = related.reduce((sum, row) => sum + row.actualMinutes, 0)
    if (actualMinutes <= 0) continue
    const record = activeById.get(latest.scheduleId)
    completed.push({
      assignmentId: latest.assignmentId,
      taskId: latest.taskId,
      course: courseByAssignment.get(latest.assignmentId) ?? '',
      title: task.title,
      baseEstimateMin: baseline,
      actualMinutes,
      completedAt: latest.recordedAt ?? record?.acceptedAt ?? record?.updatedAt,
    })
  }

  return completed.sort((a, b) => String(a.completedAt).localeCompare(String(b.completedAt)))
}
