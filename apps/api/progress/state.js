import { isUuid } from '../identity.js'

export function progressTaskKey(assignmentId, taskId) {
  return `${assignmentId}\u0000${taskId}`
}

/**
 * 任务级反馈版本跨该任务的所有生效周累计。周排期的 progressVersion 只能
 * 发现同一周的变化，无法发现别的周修改了同一个任务的反馈。
 */
export async function getTaskProgressVersion(db, owner, assignmentId, taskId, executor = db) {
  if (!isUuid(owner) || !assignmentId || !taskId) return 0
  const { rows } = await executor.query(
    `SELECT version FROM task_progress_versions
     WHERE owner_id = $1 AND assignment_id = $2 AND task_id = $3`,
    [owner, assignmentId, taskId],
  )
  return rows[0]?.version ?? 0
}

/**
 * 确保版本行存在并锁定。用于确认重排事务中防止其他周并发修改同一任务反馈。
 */
export async function lockTaskProgressVersion(db, owner, assignmentId, taskId, executor = db) {
  if (!isUuid(owner) || !assignmentId || !taskId) return 0
  await executor.query(
    `INSERT INTO task_progress_versions (owner_id, assignment_id, task_id, version)
     VALUES ($1, $2, $3, 0)
     ON CONFLICT (owner_id, assignment_id, task_id) DO NOTHING`,
    [owner, assignmentId, taskId],
  )
  const { rows } = await executor.query(
    `SELECT version FROM task_progress_versions
     WHERE owner_id = $1 AND assignment_id = $2 AND task_id = $3
     FOR UPDATE`,
    [owner, assignmentId, taskId],
  )
  return rows[0]?.version ?? 0
}

export async function bumpTaskProgressVersion(executor, owner, assignmentId, taskId, updatedAt) {
  const { rows } = await executor.query(
    `INSERT INTO task_progress_versions (owner_id, assignment_id, task_id, version, updated_at)
     VALUES ($1, $2, $3, 1, $4)
     ON CONFLICT (owner_id, assignment_id, task_id)
     DO UPDATE SET version = task_progress_versions.version + 1, updated_at = EXCLUDED.updated_at
     RETURNING version`,
    [owner, assignmentId, taskId, updatedAt],
  )
  return rows[0]?.version ?? 1
}

export async function taskProgressVersionMap(db, owner, executor = db) {
  if (!isUuid(owner)) return new Map()
  const { rows } = await executor.query(
    `SELECT assignment_id, task_id, version FROM task_progress_versions
     WHERE owner_id = $1`,
    [owner],
  )
  return new Map(rows.map(row => [progressTaskKey(row.assignment_id, row.task_id), row.version]))
}
