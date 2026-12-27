import { randomUUID } from 'node:crypto'
import { isUuid } from '../identity.js'
import { rowToRecord } from '../schedules/repository.js'
import {
  ReminderSettingsError,
  computeReminderTrigger,
  deadlineDedupeKey,
  defaultReminderSettings,
  normalizeReminderSettings,
  plannedRemindersForSchedule,
  reminderOccurrenceKey,
  reminderOccurrenceKeyFromRow,
  taskStartDedupeKey,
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

function channelsOf(row) {
  return Array.isArray(row.channels) ? row.channels : JSON.parse(row.channels)
}

function sameStrings(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function leaseIsActive(row, nowMs) {
  return row.lease_until != null && new Date(row.lease_until).getTime() > nowMs
}

function terminalPriority(row, candidateKey) {
  const priority = {
    DELIVERED: 4,
    FALLBACK_DELIVERED: 4,
    MUTED: 2,
    FAILED: 1,
  }
  return (priority[row.status] ?? 0) * 2 + (row.dedupe_key === candidateKey ? 1 : 0)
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

        // 按“业务提醒发生实例”增量对账：未受影响的在途/重试/失败记录原地保留；
        // 只更新受规则变化影响的字段或停用不再需要的 PENDING 行。不能整批删除再
        // 重建，否则会打断正在投递的记录并清空 attempt/失败日志。
        await this.reconcileForSettings(tx, owner, next, nowDate)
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

  candidateFromPending(row, settings) {
    const lead = Number(row.lead_minutes)
    if (row.kind === 'deadline' && !settings.leadMinutes.includes(lead)) return null
    if (row.kind === 'task_start' && settings.startLeadMinutes !== lead) return null
    if (row.kind !== 'deadline' && row.kind !== 'task_start') return null

    const referenceMs = new Date(row.reference_at).getTime()
    if (!Number.isFinite(referenceMs)) return null
    const referenceAt = iso(row.reference_at)
    const primary = settings.channels[0]
    return {
      owner: row.owner_id,
      scheduleId: row.schedule_id,
      scheduleVersion: row.schedule_version,
      kind: row.kind,
      assignmentId: row.assignment_id,
      taskId: row.task_id ?? null,
      itemId: row.item_id ?? null,
      course: row.course,
      title: row.title,
      referenceAt,
      triggerAt: computeReminderTrigger(referenceMs, lead, settings.quietHours).toISOString(),
      leadMinutes: lead,
      channel: primary,
      channels: [...settings.channels],
      occurrenceKey: reminderOccurrenceKeyFromRow(row),
      dedupeKey:
        row.kind === 'deadline'
          ? deadlineDedupeKey({
              owner: row.owner_id,
              assignmentId: row.assignment_id,
              referenceAt,
              leadMinutes: lead,
              channel: primary,
            })
          : taskStartDedupeKey({
              owner: row.owner_id,
              itemId: row.item_id,
              taskId: row.task_id,
              referenceAt,
              leadMinutes: lead,
              channel: primary,
            }),
    }
  }

  async suppressPending(tx, row, nowIso, replacementKey) {
    let updated
    if (replacementKey) {
      updated = await tx.query(
        `UPDATE reminders
         SET dedupe_key = $2, status = 'MUTED', next_attempt_at = NULL,
             lease_until = NULL, updated_at = $3
         WHERE id = $1 AND status = 'PENDING'
           AND (lease_until IS NULL OR lease_until <= $3)
         RETURNING id`,
        [row.id, replacementKey, nowIso],
      )
    } else {
      updated = await tx.query(
        `UPDATE reminders
         SET status = 'MUTED', next_attempt_at = NULL, lease_until = NULL, updated_at = $2
         WHERE id = $1 AND status = 'PENDING'
           AND (lease_until IS NULL OR lease_until <= $2)
         RETURNING id`,
        [row.id, nowIso],
      )
    }
    if (updated.rows.length === 0) return false
    await tx.query(
      `DELETE FROM outbox WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
      [row.id],
    )
    return true
  }

  async holdOccurrenceKey(tx, target, dedupeKey, nowIso) {
    if (target.dedupe_key === dedupeKey) return
    const { rows: holders } = await tx.query(
      'SELECT id FROM reminders WHERE dedupe_key = $1',
      [dedupeKey],
    )
    if (holders.some(holder => holder.id !== target.id)) return
    await tx.query(
      `UPDATE reminders SET dedupe_key = $2, updated_at = $3
       WHERE id = $1 AND dedupe_key <> $2`,
      [target.id, dedupeKey, nowIso],
    )
  }

  async alignTerminalToCandidate(tx, row, candidate, nowIso) {
    const channels = channelsOf(row)
    const changed =
      row.dedupe_key !== candidate.dedupeKey ||
      row.channel !== candidate.channel ||
      !sameStrings(channels, candidate.channels) ||
      iso(row.trigger_at) !== candidate.triggerAt ||
      row.course !== candidate.course ||
      row.title !== candidate.title ||
      row.schedule_id !== candidate.scheduleId ||
      row.schedule_version !== candidate.scheduleVersion
    if (!changed) return false
    const updated = await tx.query(
      `UPDATE reminders
       SET channel = $2, channels = $3, channel_index = 0, dedupe_key = $4,
           trigger_at = $5, course = $6, title = $7,
           schedule_id = $8, schedule_version = $9, updated_at = $10
       WHERE id = $1 AND status = $11
       RETURNING id`,
      [
        row.id,
        candidate.channel,
        JSON.stringify(candidate.channels),
        candidate.dedupeKey,
        candidate.triggerAt,
        candidate.course,
        candidate.title,
        candidate.scheduleId,
        candidate.scheduleVersion,
        nowIso,
        row.status,
      ],
    )
    return updated.rows.length > 0
  }

  async updatePendingFromCandidate(tx, row, candidate, nowIso) {
    const oldChannels = channelsOf(row)
    const newChannels = [...candidate.channels]
    const channelsChanged = !sameStrings(oldChannels, newChannels)
    let channelIndex = Number(row.channel_index) || 0
    if (channelsChanged) {
      if (row.channel !== candidate.channel) {
        channelIndex = 0
      } else {
        const activeChannel = oldChannels[channelIndex]
        const found = newChannels.indexOf(activeChannel)
        channelIndex = found >= 0 ? found : 0
      }
    }

    const oldNextAttemptAt = iso(row.next_attempt_at)
    let nextAttemptAt = oldNextAttemptAt
    if (Number(row.attempts) === 0) {
      nextAttemptAt = candidate.triggerAt
    } else if (
      !oldNextAttemptAt ||
      Date.parse(oldNextAttemptAt) < Date.parse(candidate.triggerAt)
    ) {
      // 已经失败过的提醒保留原重试时间，但新的免打扰/触发时刻晚于它时不能提前发。
      nextAttemptAt = candidate.triggerAt
    }
    const nextChanged = oldNextAttemptAt !== nextAttemptAt
    const contentChanged =
      row.dedupe_key !== candidate.dedupeKey ||
      row.channel !== candidate.channel ||
      channelsChanged ||
      iso(row.trigger_at) !== candidate.triggerAt ||
      row.course !== candidate.course ||
      row.title !== candidate.title ||
      row.schedule_id !== candidate.scheduleId ||
      row.schedule_version !== candidate.scheduleVersion ||
      channelIndex !== Number(row.channel_index)
    if (!contentChanged && !nextChanged) return false

    const updated = await tx.query(
      `UPDATE reminders
       SET schedule_id = $2, schedule_version = $3, course = $4, title = $5,
           channel = $6, channels = $7, channel_index = $8, trigger_at = $9,
           next_attempt_at = $10, dedupe_key = $11, updated_at = $12
       WHERE id = $1 AND status = 'PENDING'
         AND (lease_until IS NULL OR lease_until <= $12)
       RETURNING id`,
      [
        row.id,
        candidate.scheduleId,
        candidate.scheduleVersion,
        candidate.course,
        candidate.title,
        candidate.channel,
        JSON.stringify(newChannels),
        channelIndex,
        candidate.triggerAt,
        nextAttemptAt,
        candidate.dedupeKey,
        nowIso,
      ],
    )
    if (updated.rows.length === 0) return false
    if (nextChanged) {
      await tx.query(
        `UPDATE outbox SET available_at = $2
         WHERE aggregate_type = 'reminder' AND aggregate_id = $1
           AND event_type = 'reminder.created' AND dispatched_at IS NULL`,
        [row.id, nextAttemptAt],
      )
    }
    return true
  }

  async reconcileForSettings(tx, owner, settings, nowDate) {
    const nowIso = nowDate.toISOString()
    const nowMs = nowDate.getTime()
    const { rows: scheduleRows } = await tx.query(
      `SELECT * FROM schedules WHERE status = 'ACTIVE' AND owner_id = $1 ORDER BY id`,
      [owner],
    )
    const desired = new Map()
    for (const record of scheduleRows.map(rowToRecord)) {
      for (const candidate of plannedRemindersForSchedule(record, settings, nowDate)) {
        if (!desired.has(candidate.occurrenceKey)) {
          desired.set(candidate.occurrenceKey, candidate)
        }
      }
    }

    const { rows: existing } = await tx.query(
      `SELECT * FROM reminders WHERE owner_id = $1 ORDER BY created_at, id FOR UPDATE`,
      [owner],
    )
    const pendingRows = existing.filter(row => row.status === 'PENDING')
    // 已经到参考时刻但仍在 PENDING 的延期提醒不会由 planned 再次产出；只要其
    // kind/提前量在新规则中仍启用，就按新规则重新计算触发时刻并保留该记录。
    for (const row of pendingRows) {
      const occurrenceKey = reminderOccurrenceKeyFromRow(row)
      if (!occurrenceKey || desired.has(occurrenceKey)) continue
      const candidate = this.candidateFromPending(row, settings)
      if (candidate) desired.set(occurrenceKey, candidate)
    }

    const groups = new Map()
    for (const row of existing) {
      const occurrenceKey = reminderOccurrenceKeyFromRow(row)
      if (!occurrenceKey) continue
      if (!groups.has(occurrenceKey)) groups.set(occurrenceKey, [])
      groups.get(occurrenceKey).push(row)
    }

    let created = 0
    let updated = 0
    let muted = 0
    for (const [occurrenceKey, candidate] of desired) {
      const group = groups.get(occurrenceKey) ?? []
      const terminals = group.filter(row => row.status !== 'PENDING')
      const pending = group.filter(row => row.status === 'PENDING')
      const inFlight = pending.filter(row => leaseIsActive(row, nowMs))
      const idle = pending.filter(row => !leaseIsActive(row, nowMs))

      if (terminals.length > 0 && inFlight.length === 0) {
        for (const row of idle) {
          const replacement =
            row.dedupe_key === candidate.dedupeKey ? `superseded:${row.id}` : undefined
          if (await this.suppressPending(tx, row, nowIso, replacement)) muted += 1
        }
        let keeper = terminals[0]
        for (const row of terminals.slice(1)) {
          if (terminalPriority(row, candidate.dedupeKey) > terminalPriority(keeper, candidate.dedupeKey)) {
            keeper = row
          }
        }
        for (const row of terminals) {
          if (row.id !== keeper.id && row.dedupe_key === candidate.dedupeKey) {
            await tx.query(
              `UPDATE reminders SET dedupe_key = $2, updated_at = $3 WHERE id = $1`,
              [row.id, `superseded:${row.id}`, nowIso],
            )
            updated += 1
          }
        }
        if (await this.alignTerminalToCandidate(tx, keeper, candidate, nowIso)) updated += 1
        continue
      }

      if (inFlight.length > 0) {
        // 正在投递的记录不删除、不改 attempts/日志/文本/投递配置；只清理同一
        // occurrence 的其他空闲重复行，并确保当前去重键有记录占位以阻止扫描
        // 在投递期间插入第二条。
        for (const row of idle) {
          const replacement =
            row.dedupe_key === candidate.dedupeKey ? `superseded:${row.id}` : undefined
          if (await this.suppressPending(tx, row, nowIso, replacement)) muted += 1
        }
        await this.holdOccurrenceKey(tx, inFlight[0], candidate.dedupeKey, nowIso)
        continue
      }

      if (idle.length > 0) {
        const keeper =
          idle.find(row => row.dedupe_key === candidate.dedupeKey) ?? idle[0]
        for (const row of idle) {
          if (row.id === keeper.id) continue
          const replacement =
            row.dedupe_key === candidate.dedupeKey ? `superseded:${row.id}` : undefined
          if (await this.suppressPending(tx, row, nowIso, replacement)) muted += 1
        }
        if (await this.updatePendingFromCandidate(tx, keeper, candidate, nowIso)) updated += 1
        continue
      }

      created += await this.insertPlanned(tx, [candidate], nowIso)
    }

    const desiredOccurrences = new Set(desired.keys())
    for (const row of pendingRows) {
      const occurrenceKey = reminderOccurrenceKeyFromRow(row)
      if (desiredOccurrences.has(occurrenceKey) || leaseIsActive(row, nowMs)) continue
      if (await this.suppressPending(tx, row, nowIso)) muted += 1
    }
    return { created, updated, muted }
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
