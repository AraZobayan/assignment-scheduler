import { randomUUID } from 'node:crypto'
import { smtpNotifier } from '../mail.js'
import { isUuid } from '../identity.js'
import { deferForQuietHours } from './rule.js'
import { ReminderError, iso, reminderNotificationView, reminderView } from './service.js'

export class ChannelError extends Error {
  constructor(message, { retryable = true, statusCode = null, providerMessageId = null } = {}) {
    super(message)
    this.name = 'ChannelError'
    this.retryable = retryable
    this.statusCode = statusCode
    this.providerMessageId = providerMessageId
  }
}

function asChannelError(error) {
  if (error instanceof ChannelError) return error
  return new ChannelError(error?.message ?? String(error), {
    retryable: error?.retryable !== false,
    statusCode: Number.isInteger(error?.statusCode) ? error.statusCode : null,
  })
}

function webhookNotifier(name, { url, token, fetchImpl, timeoutMs }) {
  return {
    async send(reminder, { attempt, idempotencyKey }) {
      if (!url) {
        throw new ChannelError(`${name} 通道未配置（缺少 REMINDER_${name.toUpperCase()}_URL）`, {
          retryable: false,
        })
      }
      const headers = {
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
        'x-reminder-attempt': String(attempt),
      }
      if (token) headers.authorization = `Bearer ${token}`
      let response
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            type: 'reminder.delivery',
            channel: name,
            attempt,
            idempotencyKey,
            reminder,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (error) {
        throw new ChannelError(`${name} 通道网络错误：${error.message}`, { retryable: true })
      }
      if (!response.ok) {
        const retryable = response.status === 408 || response.status === 429 || response.status >= 500
        throw new ChannelError(`${name} 通道返回 HTTP ${response.status}`, {
          retryable,
          statusCode: response.status,
        })
      }
      let body = null
      try {
        body = await response.json()
      } catch {
        // 非 JSON 的 2xx 仍代表通道接受，只是没有供应商消息 ID。
      }
      return {
        accepted: true,
        providerMessageId:
          body?.id ?? body?.messageId ?? response.headers?.get?.('x-message-id') ?? null,
      }
    },
  }
}

/**
 * Web Push / 邮件是通用 webhook 适配器（生产可替换成具体供应商 SDK）；
 * 应用内角标始终可用，是最终降级通道。通道接受只表示服务商接收，不代表用户已读。
 */
export function createHttpNotifiers({
  env = process.env,
  database,
  mailer,
  fetchImpl = globalThis.fetch,
  timeoutMs = Number(env.REMINDER_HTTP_TIMEOUT_MS || 8000),
} = {}) {
  const map = new Map()
  map.set(
    'webpush',
    webhookNotifier('webpush', {
      url: env.REMINDER_WEBPUSH_URL,
      token: env.REMINDER_WEBPUSH_TOKEN,
      fetchImpl,
      timeoutMs,
    }),
  )
  map.set(
    'email',
    mailer ? smtpNotifier(database, mailer) : webhookNotifier('email', {
      url: env.REMINDER_EMAIL_URL,
      token: env.REMINDER_EMAIL_TOKEN,
      fetchImpl,
      timeoutMs,
    }),
  )
  map.set('in_app', {
    async send(reminder) {
      return { accepted: true, providerMessageId: `in_app:${reminder.id}` }
    },
  })
  return map
}

function parseChannels(row) {
  return Array.isArray(row.channels) ? row.channels : JSON.parse(row.channels)
}

function ruleEnabled(row, settings) {
  if (!settings) return true
  return row.kind === 'task_start'
    ? settings.startLeadMinutes === row.lead_minutes
    : settings.leadMinutes.includes(row.lead_minutes)
}

function statusResult(row, reminderId) {
  if (!row) return { status: 'not_found', reminderId }
  return { status: row.status.toLowerCase(), reminderId, reminder: reminderView(row) }
}

export class DeliveryService {
  constructor({
    database,
    notifiers = createHttpNotifiers(),
    now = () => new Date(),
    maxAttempts = Number(process.env.REMINDER_MAX_ATTEMPTS || 3),
    retryBaseMs = Number(process.env.REMINDER_RETRY_BASE_MS || 1000),
    leaseMs = Number(process.env.REMINDER_LEASE_MS || 30000),
    idFactory = () => randomUUID(),
  } = {}) {
    if (!database) throw new TypeError('DeliveryService 需要 database')
    this.database = database
    this.notifiers = notifiers instanceof Map ? notifiers : new Map(Object.entries(notifiers))
    this.now = now
    this.maxAttempts = Math.max(1, Number(maxAttempts) || 3)
    this.retryBaseMs = Math.max(0, Number(retryBaseMs) || 0)
    this.leaseMs = Math.max(1000, Number(leaseMs) || 30000)
    this.idFactory = idFactory
  }

  dateNow(value) {
    const raw = value ?? (typeof this.now === 'function' ? this.now() : this.now)
    const result = raw instanceof Date ? raw : new Date(raw)
    if (!Number.isFinite(result.getTime())) throw new ReminderError('VALIDATION_ERROR', 'now 不是有效时间')
    return result
  }

  async read(id) {
    const { rows } = await this.database.query('SELECT * FROM reminders WHERE id = $1', [id])
    return rows[0] ?? null
  }

  notClaimedResult(row, nowDate, reminderId) {
    if (!row) return { status: 'not_found', reminderId }
    if (row.status !== 'PENDING') return statusResult(row, reminderId)
    const nowMs = nowDate.getTime()
    const nextAttemptMs = row.next_attempt_at ? new Date(row.next_attempt_at).getTime() : null
    if (nextAttemptMs !== null && nextAttemptMs > nowMs) {
      return {
        status: 'deferred',
        reminderId,
        reason: 'retry_not_due',
        retryAt: iso(row.next_attempt_at),
        reminder: reminderView(row),
      }
    }
    if (row.lease_until && new Date(row.lease_until).getTime() > nowMs) {
      return {
        status: 'in_progress',
        reminderId,
        reason: 'delivery_in_progress',
        retryAt: iso(row.lease_until),
        reminder: reminderView(row),
      }
    }
    // 极端并发下领取 UPDATE 未能命中，但读到的行仍空闲且已到期：短暂重试。
    return {
      status: 'in_progress',
      reminderId,
      reason: 'delivery_claim_not_available',
      retryAt: new Date(nowMs + 1000).toISOString(),
      reminder: reminderView(row),
    }
  }

  async logAttempt(tx, { reminderId, channel, attemptNo, outcome, error, providerMessageId, attemptedAt }) {
    await tx.query(
      `INSERT INTO reminder_deliveries
         (id, reminder_id, channel, attempt_no, outcome, error, provider_message_id, attempted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        this.idFactory(),
        reminderId,
        channel,
        attemptNo,
        outcome,
        error ?? null,
        providerMessageId ?? null,
        attemptedAt,
      ],
    )
  }

  // 与设置更新保持相同锁序。锁只覆盖数据库决策，网关请求始终在事务外。
  async lockedPolicy(tx, claimed) {
    const settings = await tx.query(
      'SELECT settings FROM reminder_settings WHERE owner_id = $1 FOR UPDATE',
      [claimed.owner_id],
    )
    const { rows } = await tx.query(
      `SELECT * FROM reminders
       WHERE id = $1 AND status = 'PENDING' AND lease_until = $2 FOR UPDATE`,
      [claimed.id, claimed.lease_until],
    )
    return { row: rows[0], settings: settings.rows[0]?.settings }
  }

  async retire(tx, row, nowIso, failure = null) {
    const { rows } = await tx.query(
      `UPDATE reminders
       SET status = 'SUPERSEDED', lease_until = NULL, updated_at = $2,
           attempts = attempts + $3, last_error = COALESCE($4, last_error)
       WHERE id = $1 RETURNING *`,
      [row.id, nowIso, failure ? 1 : 0, failure?.message ?? null],
    )
    await tx.query(
      "DELETE FROM outbox WHERE aggregate_type = 'reminder' AND aggregate_id = $1",
      [row.id],
    )
    return statusResult(rows[0], row.id)
  }

  // 每次发送（包括降级）都从已提交的策略重新选取通道，避免沿用上次请求的快照。
  async prepareAttempt(claimed, nowDate) {
    return this.database.transaction(async tx => {
      const { row, settings } = await this.lockedPolicy(tx, claimed)
      if (!row) return null
      const nowIso = nowDate.toISOString()
      if (!ruleEnabled(row, settings)) return this.retire(tx, row, nowIso)
      const until = deferForQuietHours(nowDate, settings?.quietHours)
      if (until > nowDate) {
        const retryAt = new Date(Math.max(until.getTime(), Date.parse(row.retry_at) || 0)).toISOString()
        const { rows } = await tx.query(
          `UPDATE reminders
           SET quiet_until = $2, next_attempt_at = $3, lease_until = NULL, updated_at = $4
           WHERE id = $1 RETURNING *`,
          [row.id, until.toISOString(), retryAt, nowIso],
        )
        return {
          status: 'deferred', reminderId: row.id, retryAt,
          reason: 'quiet_hours', reminder: reminderView(rows[0]),
        }
      }
      const channelIndex = Number(row.channel_index)
      const channel = parseChannels(row)[channelIndex]
      if (!channel) throw new Error('提醒的通知通道索引无效')
      const { rows } = await tx.query(
        `SELECT COALESCE(MAX(attempt_no), 0) AS max_attempt
         FROM reminder_deliveries WHERE reminder_id = $1 AND channel = $2`,
        [row.id, channel],
      )
      return { reminder: row, channel, channelIndex, attemptNo: Number(rows[0].max_attempt) + 1 }
    })
  }

  async recordFailure(claimed, channel, attemptNo, failure, nowDate) {
    return this.database.transaction(async tx => {
      const { row, settings } = await this.lockedPolicy(tx, claimed)
      if (!row) return null
      const reminderId = row.id
      const nowIso = nowDate.toISOString()
      const retryable = failure.retryable !== false
      await this.logAttempt(tx, {
        reminderId, channel, attemptNo,
        outcome: retryable ? 'retryable_failure' : 'permanent_failure',
        error: failure.message,
        attemptedAt: nowIso,
      })
      if (!ruleEnabled(row, settings)) return this.retire(tx, row, nowIso, failure)

      const channels = parseChannels(row)
      const index = Number(row.channel_index)
      const retry = retryable && attemptNo < this.maxAttempts
      // 若用户在请求期间切换了主通道，保留新索引，不能再跳过新主通道。
      const nextIndex = retry || channels[index] !== channel ? index : index + 1
      const exhausted = nextIndex >= channels.length
      const retryAt = retry
        ? new Date(nowDate.getTime() + Math.min(this.retryBaseMs * 2 ** (attemptNo - 1), 3_600_000)).toISOString()
        : null
      const { rows } = await tx.query(
        `UPDATE reminders SET attempts = attempts + 1, last_error = $2, updated_at = $3,
            status = $4, channel_index = $5, retry_at = $6, quiet_until = NULL,
            next_attempt_at = $7, lease_until = $8
         WHERE id = $1 RETURNING *`,
        [
          reminderId, failure.message, nowIso, exhausted ? 'FAILED' : 'PENDING',
          exhausted ? index : nextIndex, retryAt, exhausted ? null : retryAt ?? nowIso,
          exhausted || retry ? null : row.lease_until,
        ],
      )
      if (exhausted) {
        return { status: 'failed', reminderId, error: failure.message, reminder: reminderView(rows[0]) }
      }
      if (retry) return { status: 'retry', reminderId, channel, retryAt, error: failure.message }
      return { status: 'advance' }
    })
  }

  /**
   * 处理一次 reminder.created 事件。状态迁移、重试计数与投递日志均持久化。
   * 外部调用不在数据库事务内；若进程在“通道已接受、数据库未落盘”之间崩溃，
   * 最多只能保证至少一次投递，适配器用稳定 Idempotency-Key 尽量消除重复副作用。
   */
  async deliver(reminderId, { now } = {}) {
    if (!isUuid(reminderId)) return { status: 'not_found', reminderId }
    const nowDate = this.dateNow(now)
    const nowIso = nowDate.toISOString()
    const leaseUntil = new Date(nowDate.getTime() + this.leaseMs).toISOString()

    // 带租约的领取。PGlite 单条 UPDATE 本身由互斥查询执行，Postgres 行锁裁决并发。
    const claimed = await this.database.query(
      `UPDATE reminders
       SET lease_until = $2
       WHERE id = $1 AND status = 'PENDING'
         AND (lease_until IS NULL OR lease_until <= $3)
         AND (next_attempt_at IS NULL OR next_attempt_at <= $3)
       RETURNING *`,
      [reminderId, leaseUntil, nowIso],
    )
    if (!claimed.rows[0]) {
      return this.notClaimedResult(await this.read(reminderId), nowDate, reminderId)
    }

    const claimedLease = leaseUntil
    while (true) {
      const attempt = await this.prepareAttempt(claimed.rows[0], nowDate)
      if (!attempt) return statusResult(await this.read(reminderId), reminderId)
      if (attempt.status) return attempt
      const { reminder, channel, channelIndex, attemptNo } = attempt
      let response
      let failure
      try {
        const notifier = this.notifiers.get(channel)
        if (!notifier || typeof notifier.send !== 'function') {
          throw new ChannelError(`通知通道 ${channel} 不可用`, { retryable: false })
        }
        response = await notifier.send(reminderNotificationView(reminder), {
          attempt: attemptNo,
          idempotencyKey: `${reminderId}:${channel}`,
        })
        if (!response || response.accepted !== true) {
          throw new ChannelError(response?.error || `通道 ${channel} 未确认接受`, {
            retryable: response?.retryable !== false,
          })
        }
      } catch (error) {
        failure = asChannelError(error)
      }

      if (!failure) {
        const status = channelIndex === 0 ? 'DELIVERED' : 'FALLBACK_DELIVERED'
        const saved = await this.database.transaction(async tx => {
          await this.logAttempt(tx, {
            reminderId,
            channel,
            attemptNo,
            outcome: 'accepted',
            providerMessageId: response?.providerMessageId ?? null,
            attemptedAt: nowIso,
          })
          const { rows } = await tx.query(
            `UPDATE reminders
             SET status = $2, channel_index = $3, attempts = attempts + 1,
                 delivered_at = $4, delivered_channel = $5, last_error = NULL,
                 next_attempt_at = NULL, retry_at = NULL, quiet_until = NULL,
                 lease_until = NULL, updated_at = $4
             WHERE id = $1 AND status = 'PENDING' AND lease_until = $6
             RETURNING *`,
            [reminderId, status, channelIndex, nowIso, channel, claimedLease],
          )
          return rows[0] ?? null
        })
        if (!saved) return statusResult(await this.read(reminderId), reminderId)
        return {
          status: status === 'DELIVERED' ? 'delivered' : 'fallback_delivered',
          deliveredChannel: channel,
          reminderId,
          reminder: reminderView(saved),
        }
      }

      const result = await this.recordFailure(reminder, channel, attemptNo, failure, nowDate)
      if (!result) return statusResult(await this.read(reminderId), reminderId)
      if (result.status !== 'advance') return result
    }
  }
}
