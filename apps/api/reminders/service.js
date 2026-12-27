import { randomUUID } from 'node:crypto'
import { isUuid } from '../identity.js'
import { rowToRecord } from '../schedules/repository.js'
import {
  ReminderSettingsError,
  defaultReminderSettings,
  normalizeReminderSettings,
  plannedRemindersForSchedule,
} from './rule.js'

export class ReminderError extends Error {
  constructor(code, message, statusCode = 400, details) {
    super(message)
    this.name = 'ReminderError'
    this.code = code
    this.statusCode = statusCode
    this.details = details
  }
}

export function iso(value) {
  if (value == null) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

export function reminderView(row) {
  return {
    id: row.id,
    owner: row.owner_id,
    scheduleId: row.schedule_id,
    scheduleVersion: row.schedule_version,
    kind: row.kind,
    assignmentId: row.assignment_id,
    taskId: row.task_id ?? null,
    itemId: row.item_id ?? null,
    course: row.course,
    title: row.title,
    referenceAt: iso(row.reference_at),
    triggerAt: iso(row.trigger_at),
    leadMinutes: row.lead_minutes,
    channel: row.channel,
    channels: row.channels,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: iso(row.next_attempt_at),
    deliveredAt: iso(row.delivered_at),
    deliveredChannel: row.delivered_channel ?? null,
    lastError: row.last_error ?? null,
    ackedAt: iso(row.acked_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

/**
 * 外部通知网关只拿到展示和跳转所需的投影；owner 是身份凭据，不能离开本系统。
 * 这里采用白名单，而不是从 reminderView 中挑字段，避免以后新增内部字段时误泄漏。
 */
export function reminderNotificationView(row) {
  return {
    id: row.id,
    kind: row.kind,
    assignmentId: row.assignment_id,
    taskId: row.task_id ?? null,
    itemId: row.item_id ?? null,
    course: row.course,
    title: row.title,
    referenceAt: iso(row.reference_at),
    triggerAt: iso(row.trigger_at),
    leadMinutes: row.lead_minutes,
  }
}

function settingsView(row) {
  return {
    ...row.settings,
    version: row.version,
    updatedAt: iso(row.updated_at),
  }
}

function clockDate(value) {
  const candidate = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(candidate.getTime())) throw new ReminderError('VALIDATION_ERROR', 'now 不是有效时间')
  return candidate
}

export class ReminderService {
  constructor({ database, now = () => new Date(), idFactory = () => randomUUID() } = {}) {
    if (!database) throw new TypeError('ReminderService 需要 database')
    this.database = database
    this.now = now
    this.idFactory = idFactory
  }

  dateNow(value) {
    const raw = value ?? (typeof this.now === 'function' ? this.now() : this.now)
    return clockDate(raw)
  }

  async ensureSettings(tx, owner, nowIso) {
    await tx.query(
      `INSERT INTO reminder_settings (owner_id, settings, version, updated_at)
       VALUES ($1, $2, 1, $3)
       ON CONFLICT (owner_id) DO NOTHING`,
      [owner, JSON.stringify(defaultReminderSettings()), nowIso],
    )
    const { rows } = await tx.query('SELECT * FROM reminder_settings WHERE owner_id = $1', [owner])
    return rows[0]
  }

  async getSettings(owner) {
    const nowIso = this.dateNow().toISOString()
    await this.database.query(
      `INSERT INTO reminder_settings (owner_id, settings, version, updated_at)
       VALUES ($1, $2, 1, $3)
       ON CONFLICT (owner_id) DO NOTHING`,
      [owner, JSON.stringify(defaultReminderSettings()), nowIso],
    )
    const { rows } = await this.database.query(
      'SELECT * FROM reminder_settings WHERE owner_id = $1',
      [owner],
    )
    return settingsView(rows[0])
  }

  async updateSettings(owner, patch = {}) {
    const nowDate = this.dateNow()
    const nowIso = nowDate.toISOString()
    let saved
    try {
      saved = await this.database.transaction(async tx => {
        const current = await this.ensureSettings(tx, owner, nowIso)
        const currentSettings = normalizeReminderSettings({}, current.settings)
        const next = normalizeReminderSettings(patch, currentSettings)
        if (JSON.stringify(next) === JSON.stringify(currentSettings)) {
          return { ...current, changed: false }
        }

        // 规则改变后，所有尚未进入终态的提醒都应按新规则重建：不仅包括
        // trigger_at > now 的未来提醒，也包括已原定触发但被免打扰/失败重试
        // 推迟到 next_attempt_at 的 PENDING 提醒。保留已投递、失败和历史记录。
        // 已进入 BullMQ 的旧任务在查不到对应 PENDING 行后会幂等 no-op。
        await tx.query(
          `DELETE FROM outbox
           WHERE aggregate_type = 'reminder'
             AND aggregate_id IN (
               SELECT id FROM reminders
               WHERE owner_id = $1 AND status = 'PENDING'
             )`,
          [owner],
        )
        await tx.query(
          `DELETE FROM reminders WHERE owner_id = $1 AND status = 'PENDING'`,
          [owner],
        )
        const { rows } = await tx.query(
          `UPDATE reminder_settings
           SET settings = $2, version = version + 1, updated_at = $3
           WHERE owner_id = $1
           RETURNING *`,
          [owner, JSON.stringify(next), nowIso],
        )
        return { ...rows[0], changed: true }
      })
    } catch (error) {
      if (error instanceof ReminderSettingsError) {
        throw new ReminderError('VALIDATION_ERROR', error.message, 400)
      }
      throw error
    }

    if (saved.changed) await this.scan({ now: nowDate, owner })
    return settingsView(saved)
  }

  async insertPlanned(tx, candidates, createdAt) {
    let created = 0
    for (const candidate of candidates) {
      const id = this.idFactory()
      const inserted = await tx.query(
        `INSERT INTO reminders
           (id, owner_id, schedule_id, schedule_version, kind, assignment_id, task_id, item_id,
            course, title, reference_at, trigger_at, lead_minutes, channel, channels, channel_index,
            dedupe_key, status, attempts, next_attempt_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,0,$16,'PENDING',0,$12,$17,$17)
         ON CONFLICT (dedupe_key) DO NOTHING
         RETURNING id`,
        [
          id,
          candidate.owner,
          candidate.scheduleId,
          candidate.scheduleVersion,
          candidate.kind,
          candidate.assignmentId,
          candidate.taskId,
          candidate.itemId,
          candidate.course,
          candidate.title,
          candidate.referenceAt,
          candidate.triggerAt,
          candidate.leadMinutes,
          candidate.channel,
          JSON.stringify(candidate.channels),
          candidate.dedupeKey,
          createdAt,
        ],
      )
      if (inserted.rows.length === 0) continue

      await tx.query(
        `INSERT INTO outbox
           (id, event_key, aggregate_type, aggregate_id, event_type, payload, available_at, created_at)
         VALUES ($1, $2, 'reminder', $3, 'reminder.created', $4, $5, $6)`,
        [
          this.idFactory(),
          `reminder.created:${id}`,
          id,
          JSON.stringify({ reminderId: id }),
          candidate.triggerAt,
          createdAt,
        ],
      )
      created += 1
    }
    return created
  }

  async materializeInTransaction(tx, records, nowDate) {
    let created = 0
    const nowIso = nowDate.toISOString()
    for (const record of records) {
      const settingRow = await this.ensureSettings(tx, record.owner, nowIso)
      const settings = normalizeReminderSettings({}, settingRow.settings)
      const candidates = plannedRemindersForSchedule(record, settings, nowDate)
      created += await this.insertPlanned(tx, candidates, nowIso)
    }
    return created
  }

  /**
   * 可重复执行的扫描；按自然去重键只插入一次 Reminder 与 Outbox。
   * 启动时、每分钟 tick 和规则修改后都调用同一方法，因此错过 tick 或重启不会漏。
   */
  async scan({ now, owner } = {}) {
    const nowDate = this.dateNow(now)
    return this.database.transaction(async tx => {
      let rows
      if (owner) {
        if (!isUuid(owner)) return { created: 0, scannedSchedules: 0 }
        rows = (
          await tx.query(
            `SELECT * FROM schedules WHERE status = 'ACTIVE' AND owner_id = $1 ORDER BY id`,
            [owner],
          )
        ).rows
      } else {
        rows = (
          await tx.query(`SELECT * FROM schedules WHERE status = 'ACTIVE' ORDER BY id`)
        ).rows
      }
      const records = rows.map(rowToRecord)
      const created = await this.materializeInTransaction(tx, records, nowDate)
      return { created, scannedSchedules: records.length }
    })
  }

  async materializeSchedule(scheduleId, now = this.dateNow()) {
    if (!isUuid(scheduleId)) return { created: 0, scannedSchedules: 0 }
    const nowDate = this.dateNow(now)
    return this.database.transaction(async tx => {
      const { rows } = await tx.query(
        `SELECT * FROM schedules WHERE id = $1 AND status = 'ACTIVE'`,
        [scheduleId],
      )
      const records = rows.map(rowToRecord)
      const created = await this.materializeInTransaction(tx, records, nowDate)
      return { created, scannedSchedules: records.length }
    })
  }

  async list(owner) {
    const { rows } = await this.database.query(
      `SELECT * FROM reminders WHERE owner_id = $1 ORDER BY trigger_at, id`,
      [owner],
    )
    return rows.map(reminderView)
  }

  async ack(owner, id, { now } = {}) {
    if (!isUuid(id)) throw new ReminderError('REMINDER_NOT_FOUND', '找不到提醒', 404)
    const nowIso = this.dateNow(now).toISOString()
    const { rows } = await this.database.query(
      `UPDATE reminders
       SET acked_at = COALESCE(acked_at, $2), updated_at = CASE WHEN acked_at IS NULL THEN $2 ELSE updated_at END
       WHERE id = $1 AND owner_id = $3
       RETURNING *`,
      [id, nowIso, owner],
    )
    if (!rows[0]) throw new ReminderError('REMINDER_NOT_FOUND', '找不到提醒', 404)
    return reminderView(rows[0])
  }

  async mute(owner, id, { now } = {}) {
    if (!isUuid(id)) throw new ReminderError('REMINDER_NOT_FOUND', '找不到提醒', 404)
    const nowIso = this.dateNow(now).toISOString()
    const updated = await this.database.query(
      `UPDATE reminders
       SET status = 'MUTED', next_attempt_at = NULL, lease_until = NULL, updated_at = $2
       WHERE id = $1 AND owner_id = $3 AND status = 'PENDING'
       RETURNING *`,
      [id, nowIso, owner],
    )
    if (updated.rows[0]) return reminderView(updated.rows[0])

    const { rows } = await this.database.query(
      'SELECT * FROM reminders WHERE id = $1 AND owner_id = $2',
      [id, owner],
    )
    if (!rows[0]) throw new ReminderError('REMINDER_NOT_FOUND', '找不到提醒', 404)
    if (rows[0].status === 'MUTED') return reminderView(rows[0])
    throw new ReminderError('REMINDER_NOT_MUTABLE', '已进入投递终态的提醒不能静音', 409, {
      status: rows[0].status,
    })
  }
}
