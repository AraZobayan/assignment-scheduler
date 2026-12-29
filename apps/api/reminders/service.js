import { randomUUID } from 'node:crypto'
import { isUuid } from '../identity.js'
import { rowToRecord } from '../schedules/repository.js'
import {
  ReminderSettingsError,
  computeReminderTrigger,
  deadlineDedupeKey,
  deferForQuietHours,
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
    retryAt: iso(row.retry_at),
    quietUntil: iso(row.quiet_until),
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
  constructor({ database, now = () => new Date(), idFactory = () => randomUUID(), personalMail = false } = {}) {
    if (!database) throw new TypeError('ReminderService 需要 database')
    this.database = database
    this.now = now
    this.idFactory = idFactory
    this.personalMail = personalMail
  }

  initialSettings() {
    const settings = defaultReminderSettings()
    if (this.personalMail) settings.channels = ['in_app']
    return settings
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
      [owner, JSON.stringify(this.initialSettings()), nowIso],
    )
    // 串行化同一用户的规则更新与提醒扫描。PostgreSQL 下若扫描已读取旧规则，
    // 设置更新会等待其提交后再对账；更新先取得行锁时扫描会读到最新规则，避免
    // 旧规则的定时扫描在设置提交后继续插入旧通道提醒。
    const { rows } = await tx.query(
      'SELECT * FROM reminder_settings WHERE owner_id = $1 FOR UPDATE',
      [owner],
    )
    return rows[0]
  }

  async getSettings(owner) {
    const nowIso = this.dateNow().toISOString()
    await this.database.query(
      `INSERT INTO reminder_settings (owner_id, settings, version, updated_at)
       VALUES ($1, $2, 1, $3)
       ON CONFLICT (owner_id) DO NOTHING`,
      [owner, JSON.stringify(this.initialSettings()), nowIso],
    )
    const { rows } = await this.database.query(
      'SELECT * FROM reminder_settings WHERE owner_id = $1',
      [owner],
    )
    return settingsView(rows[0])
  }

  async updateSettings(owner, patch = {}, { unlinkEmail = false } = {}) {
    const nowDate = this.dateNow()
    const nowIso = nowDate.toISOString()
    let saved
    try {
      saved = await this.database.transaction(async tx => {
        const current = await this.ensureSettings(tx, owner, nowIso)
        const currentSettings = normalizeReminderSettings({}, current.settings)
        const next = normalizeReminderSettings(patch, currentSettings)
        if (unlinkEmail) {
          // 与通道变更、待发送提醒对账一起提交。取消换绑中的验证码。
          await tx.query(
            `UPDATE user_profiles SET email = NULL, verified_at = NULL,
             challenge = NULL, expires_at = NULL, failures = 0 WHERE owner_id = $1`, [owner])
          next.channels = next.channels.filter(channel => channel !== 'email')
        } else if (this.personalMail && patch.channels && next.channels.includes('email')) {
          const { rows } = await tx.query(
            'SELECT 1 FROM user_profiles WHERE owner_id = $1 AND verified_at IS NOT NULL', [owner])
          if (!rows.length) throw new ReminderError('EMAIL_REQUIRED', '请先到个人中心验证收件邮箱。', 409)
        }
        if (JSON.stringify(next) === JSON.stringify(currentSettings)) {
          return { ...current, changed: false }
        }
        const quietChanged =
          JSON.stringify(currentSettings.quietHours) !== JSON.stringify(next.quietHours)

        // 按“业务提醒发生实例”增量对账：未受影响的在途/重试/失败记录原地保留；
        // 只更新受规则变化影响的字段或停用不再需要的 PENDING 行。不能整批删除再
        // 重建，否则会打断正在投递的记录并清空 attempt/失败日志。
        await this.reconcileForSettings(tx, owner, next, nowDate, { quietChanged })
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

  async suppressPending(
    tx,
    row,
    nowIso,
    replacementKey,
    { status = 'MUTED', preserveTiming = false } = {},
  ) {
    const timingSet = preserveTiming
      ? ''
      : 'next_attempt_at = NULL, retry_at = NULL, quiet_until = NULL,'
    let updated
    if (replacementKey) {
      updated = await tx.query(
        `UPDATE reminders
         SET dedupe_key = $2, status = $4, ${timingSet}
             lease_until = NULL, updated_at = $3
         WHERE id = $1 AND status = 'PENDING'
           AND (lease_until IS NULL OR lease_until <= $3)
         RETURNING id`,
        [row.id, replacementKey, nowIso, status],
      )
    } else {
      updated = await tx.query(
        `UPDATE reminders
         SET status = $3, ${timingSet}
             lease_until = NULL, updated_at = $2
         WHERE id = $1 AND status = 'PENDING'
           AND (lease_until IS NULL OR lease_until <= $2)
         RETURNING id`,
        [row.id, nowIso, status],
      )
    }
    if (updated.rows.length === 0) return false
    await tx.query(
      `DELETE FROM outbox WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
      [row.id],
    )
    return true
  }

  async archiveSupersededKeyCollision(tx, rows, candidateKey, nowIso) {
    for (const row of rows) {
      if (row.dedupe_key !== candidateKey) continue
      await tx.query(
        `UPDATE reminders SET dedupe_key = $2, updated_at = $3 WHERE id = $1`,
        [row.id, `superseded:${row.id}`, nowIso],
      )
    }
  }

  async updateInflightPolicy(tx, row, candidate, nowIso) {
    const oldChannels = channelsOf(row)
    const newChannels = [...candidate.channels]
    let channelIndex = Number(row.channel_index) || 0
    if (!sameStrings(oldChannels, newChannels)) {
      if (row.channel !== candidate.channel) {
        channelIndex = 0
      } else {
        const found = newChannels.indexOf(oldChannels[channelIndex])
        channelIndex = found >= 0 ? found : 0
      }
    }
    const changed =
      row.channel !== candidate.channel ||
      !sameStrings(oldChannels, newChannels) ||
      channelIndex !== Number(row.channel_index) ||
      row.dedupe_key !== candidate.dedupeKey
    if (!changed) return false

    const { rows: holders } = await tx.query(
      'SELECT id FROM reminders WHERE dedupe_key = $1',
      [candidate.dedupeKey],
    )
    if (holders.some(holder => holder.id !== row.id)) return false
    const updated = await tx.query(
      `UPDATE reminders
       SET channel = $2, channels = $3, channel_index = $4,
           dedupe_key = $5, updated_at = $6
       WHERE id = $1 AND status = 'PENDING' AND lease_until > $6
       RETURNING id`,
      [
        row.id,
        candidate.channel,
        JSON.stringify(newChannels),
        channelIndex,
        candidate.dedupeKey,
        nowIso,
      ],
    )
    return updated.rows.length > 0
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

  async updatePendingFromCandidate(
    tx,
    row,
    candidate,
    settings,
    nowDate,
    { quietChanged = false, recomputeTiming = false } = {},
  ) {
    const nowIso = nowDate.toISOString()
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

    const oldRetryAt = iso(row.retry_at)
    const oldQuietUntil = iso(row.quiet_until)
    const oldNextAttemptAt = iso(row.next_attempt_at)
    let retryAt = oldRetryAt
    let quietUntil = oldQuietUntil
    let nextAttemptAt = oldNextAttemptAt
    if (quietChanged || recomputeTiming) {
      if (Number(row.attempts) === 0) {
        retryAt = null
        quietUntil = null
        nextAttemptAt = candidate.triggerAt
      } else {
        const retryMs = oldRetryAt ? Date.parse(oldRetryAt) : 0
        const baseMs = Math.max(Date.parse(candidate.triggerAt), retryMs, nowDate.getTime())
        const deferred = deferForQuietHours(new Date(baseMs), settings.quietHours)
        if (deferred.getTime() > baseMs) {
          quietUntil = deferred.toISOString()
          nextAttemptAt = quietUntil
        } else {
          quietUntil = null
          nextAttemptAt = new Date(baseMs).toISOString()
        }
      }
    }
    const timingChanged =
      retryAt !== oldRetryAt ||
      quietUntil !== oldQuietUntil ||
      nextAttemptAt !== oldNextAttemptAt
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
    if (!contentChanged && !timingChanged) return false

    const updated = await tx.query(
      `UPDATE reminders
       SET schedule_id = $2, schedule_version = $3, course = $4, title = $5,
           channel = $6, channels = $7, channel_index = $8, trigger_at = $9,
           next_attempt_at = $10, retry_at = $11, quiet_until = $12,
           dedupe_key = $13, updated_at = $14
       WHERE id = $1 AND status = 'PENDING'
         AND (lease_until IS NULL OR lease_until <= $14)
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
        retryAt,
        quietUntil,
        candidate.dedupeKey,
        nowIso,
      ],
    )
    if (updated.rows.length === 0) return false
    if (oldNextAttemptAt !== nextAttemptAt) {
      await tx.query(
        `UPDATE outbox SET available_at = $2
         WHERE aggregate_type = 'reminder' AND aggregate_id = $1
           AND event_type = 'reminder.created' AND dispatched_at IS NULL`,
        [row.id, nextAttemptAt],
      )
    }
    return true
  }

  async reviveSuperseded(tx, row, candidate, settings, nowDate) {
    const nowIso = nowDate.toISOString()
    const activated = await tx.query(
      `UPDATE reminders
       SET status = 'PENDING', lease_until = NULL, updated_at = $2
       WHERE id = $1 AND status = 'SUPERSEDED'
       RETURNING id`,
      [row.id, nowIso],
    )
    if (activated.rows.length === 0) return false
    await this.updatePendingFromCandidate(
      tx,
      { ...row, status: 'PENDING' },
      candidate,
      settings,
      nowDate,
      { recomputeTiming: true },
    )
    const { rows } = await tx.query('SELECT next_attempt_at FROM reminders WHERE id = $1', [
      row.id,
    ])
    const nextAttemptAt = iso(rows[0].next_attempt_at)
    // 规则停用期间旧 Outbox 已删除；重新启用时恢复可投递事件并清除旧的转发状态。
    await tx.query(
      `INSERT INTO outbox
         (id, event_key, aggregate_type, aggregate_id, event_type, payload, available_at, created_at)
       VALUES ($1, $2, 'reminder', $3, 'reminder.created', $4, $5, $6)
       ON CONFLICT (event_key) DO UPDATE SET
         payload = EXCLUDED.payload,
         available_at = EXCLUDED.available_at,
         dispatched_at = NULL,
         locked_at = NULL,
         locked_by = NULL,
         last_error = NULL,
         attempts = 0,
         created_at = EXCLUDED.created_at`,
      [
        this.idFactory(),
        `reminder.created:${row.id}`,
        row.id,
        JSON.stringify({ reminderId: row.id }),
        nextAttemptAt,
        nowIso,
      ],
    )
    return true
  }

  async reconcileForSettings(tx, owner, settings, nowDate, { quietChanged = false } = {}) {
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
    let retired = 0
    const blockingStatuses = new Set(['DELIVERED', 'FALLBACK_DELIVERED', 'MUTED', 'FAILED'])
    for (const [occurrenceKey, candidate] of desired) {
      const group = groups.get(occurrenceKey) ?? []
      const terminals = group.filter(row => blockingStatuses.has(row.status))
      const superseded = group.filter(row => row.status === 'SUPERSEDED')
      const pending = group.filter(row => row.status === 'PENDING')
      const inFlight = pending.filter(row => leaseIsActive(row, nowMs))
      const idle = pending.filter(row => !leaseIsActive(row, nowMs))

      if (terminals.length > 0 && inFlight.length === 0) {
        for (const row of idle) {
          const replacement =
            row.dedupe_key === candidate.dedupeKey ? `superseded:${row.id}` : undefined
          if (await this.suppressPending(tx, row, nowIso, replacement)) muted += 1
        }
        await this.archiveSupersededKeyCollision(tx, superseded, candidate.dedupeKey, nowIso)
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
        // 正在投递的记录不删除、不改 attempts/日志/租约/重试时间；只更新投递
        // 策略字段，让本次失败后的下一次重试能读取到最新通道，并阻止扫描在
        // 投递期间插入第二条同 occurrence 提醒。
        for (const row of idle) {
          const replacement =
            row.dedupe_key === candidate.dedupeKey ? `superseded:${row.id}` : undefined
          if (await this.suppressPending(tx, row, nowIso, replacement)) muted += 1
        }
        await this.archiveSupersededKeyCollision(tx, superseded, candidate.dedupeKey, nowIso)
        if (await this.updateInflightPolicy(tx, inFlight[0], candidate, nowIso)) updated += 1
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
        await this.archiveSupersededKeyCollision(tx, superseded, candidate.dedupeKey, nowIso)
        if (
          await this.updatePendingFromCandidate(
            tx,
            keeper,
            candidate,
            settings,
            nowDate,
            { quietChanged },
          )
        ) {
          updated += 1
        }
        continue
      }

      if (superseded.length > 0) {
        const keeper =
          superseded.find(row => row.dedupe_key === candidate.dedupeKey) ??
          superseded
            .slice()
            .sort(
              (left, right) =>
                new Date(right.updated_at).getTime() - new Date(left.updated_at).getTime(),
            )[0]
        for (const row of superseded) {
          if (row.id !== keeper.id && row.dedupe_key === candidate.dedupeKey) {
            await tx.query(
              `UPDATE reminders SET dedupe_key = $2, updated_at = $3 WHERE id = $1`,
              [row.id, `superseded:${row.id}`, nowIso],
            )
          }
        }
        if (await this.reviveSuperseded(tx, keeper, candidate, settings, nowDate)) updated += 1
        continue
      }

      created += await this.insertPlanned(tx, [candidate], nowIso)
    }

    const desiredOccurrences = new Set(desired.keys())
    for (const row of pendingRows) {
      const occurrenceKey = reminderOccurrenceKeyFromRow(row)
      if (desiredOccurrences.has(occurrenceKey) || leaseIsActive(row, nowMs)) continue
      if (
        await this.suppressPending(tx, row, nowIso, undefined, {
          status: 'SUPERSEDED',
          preserveTiming: true,
        })
      ) {
        retired += 1
      }
    }
    return { created, updated, muted, retired }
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
