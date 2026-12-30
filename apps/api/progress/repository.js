import { isUuid } from '../identity.js'

function iso(value) {
  if (value == null) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

export function rowToProgress(row) {
  if (!row) return null
  return {
    id: row.id,
    owner: row.owner_id,
    scheduleId: row.schedule_id,
    itemId: row.item_id,
    assignmentId: row.assignment_id,
    taskId: row.task_id,
    actualMinutes: row.actual_minutes,
    remainingMinutes: row.remaining_minutes,
    status: row.status,
    revision: row.revision,
    recordedAt: iso(row.recorded_at),
  }
}

export class PgProgressRepository {
  constructor(database) {
    this.database = database
  }

  async list(owner, scheduleId) {
    if (!isUuid(owner) || !isUuid(scheduleId)) return []
    const { rows } = await this.database.query(
      `SELECT * FROM task_progress
       WHERE owner_id = $1 AND schedule_id = $2
       ORDER BY recorded_at, item_id`,
      [owner, scheduleId],
    )
    return rows.map(rowToProgress)
  }

  async listForOwner(owner) {
    if (!isUuid(owner)) return []
    const { rows } = await this.database.query(
      'SELECT * FROM task_progress WHERE owner_id = $1 ORDER BY recorded_at, item_id',
      [owner],
    )
    return rows.map(rowToProgress)
  }
}
