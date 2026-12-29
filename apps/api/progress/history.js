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

function baselineMinutes(task) {
  if (Number.isInteger(task?.baseEstimateMin) && task.baseEstimateMin > 0) {
    return task.baseEstimateMin
  }
  // 兼容还没写 baseEstimateMin 的历史已确认任务：只接受规则估算来源，
  // 手工填写或从客户端直接传入的 estimateMin 不作为规则基线。
  if (task?.estimateSource === 'rules' && Number.isInteger(task.estimateMin) && task.estimateMin > 0) {
    return task.estimateMin
  }
  return null
}

/**
 * 供组员 B 的按剩余工时重排功能读取的“已完成任务”列表。
 * 每个作业任务只返回一行，跨周和重排后仍不会重复；未完成、只标记“本次未做”、
 * 没有规则基线或实际投入为 0 的任务不纳入。
 *
 * 完成状态在实际投入的所有生效周之间统一判断：取时间块结束时间最晚的
 * 学习结果，不能因为某一周较早的记录是 done，就忽略之后周次的未完成记录。
 */
export async function isTaskCompleted(db, owner, assignmentId, taskId) {
  if (!isUuid(owner) || !assignmentId || !taskId) return false
  const scheduleResult = await db.query(
    `SELECT * FROM schedules WHERE owner_id = $1 AND status = 'ACTIVE' ORDER BY week`,
    [owner],
  )
  if (scheduleResult.rows.length === 0) return false
  const activeIds = new Set(scheduleResult.rows.map(row => String(row.id)))
  const itemsByBlock = new Map()
  for (const raw of scheduleResult.rows) {
    const record = rowToRecord(raw)
    const current = asObject(record.current, { items: [] })
    const history = asObject(record.history, [])
    for (const snapshot of [current, ...history]) {
      for (const item of snapshot?.items ?? []) {
        itemsByBlock.set(blockKey(record.id, item.id), item)
      }
    }
  }
  const progressResult = await db.query(
    `SELECT * FROM task_progress
     WHERE owner_id = $1 AND assignment_id = $2 AND task_id = $3`,
    [owner, assignmentId, taskId],
  )
  const rows = progressResult.rows.map(rowToProgress).filter(row => activeIds.has(row.scheduleId))
  if (rows.length === 0) return false
  const latest = rows.sort((a, b) => {
    const aItem = itemsByBlock.get(blockKey(a.scheduleId, a.itemId))
    const bItem = itemsByBlock.get(blockKey(b.scheduleId, b.itemId))
    return (
      itemEndMs(aItem) - itemEndMs(bItem) ||
      String(a.recordedAt ?? '').localeCompare(String(b.recordedAt ?? '')) ||
      String(a.scheduleId ?? '').localeCompare(String(b.scheduleId ?? '')) ||
      String(a.itemId).localeCompare(String(b.itemId))
    )
  }).at(-1)
  return latest?.status === 'done'
}

export async function listCompletedTasks(db, owner) {
  if (!isUuid(owner)) return []
  const scheduleResult = await db.query(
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
  const activeIds = new Set(activeRecords.map(record => record.id))
  if (activeIds.size === 0) return []

  const progressResult = await db.query(
    'SELECT * FROM task_progress WHERE owner_id = $1 ORDER BY recorded_at, item_id',
    [owner],
  )
  const rows = progressResult.rows
    .map(rowToProgress)
    .filter(row => activeIds.has(row.scheduleId))
  if (rows.length === 0) return []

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
      // 优先保留带有规则基准的任务元数据；没有 baseEstimateMin 时仍保留
      // 原始 estimateSource，交给 baselineMinutes 判断是否为历史规则估时。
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

  const completed = []
  for (const [key, related] of rowsByTask) {
    const sorted = [...related].sort((a, b) => {
      const aItem = itemsByBlock.get(blockKey(a.scheduleId, a.itemId))
      const bItem = itemsByBlock.get(blockKey(b.scheduleId, b.itemId))
      return (
        itemEndMs(aItem) - itemEndMs(bItem) ||
        String(a.recordedAt ?? '').localeCompare(String(b.recordedAt ?? '')) ||
        String(a.scheduleId ?? '').localeCompare(String(b.scheduleId ?? '')) ||
        String(a.itemId).localeCompare(String(b.itemId))
      )
    })
    const latest = sorted[sorted.length - 1]
    if (latest.status !== 'done') continue

    const task = taskMeta.get(key)
    if (!task) continue
    const baseline = baselineMinutes(task)
    if (baseline == null) continue
    const actualMinutes = related.reduce((sum, row) => sum + row.actualMinutes, 0)
    if (actualMinutes <= 0) continue
    const record = activeRecords.find(candidate => candidate.id === latest.scheduleId)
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
