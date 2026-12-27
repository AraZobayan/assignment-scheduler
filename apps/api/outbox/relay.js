import { randomUUID } from 'node:crypto'

// BullMQ 只保存类型；Worker 的 backoffStrategy 读取抛出的 retryAfterMs，
// 该值直接由数据库 next_attempt_at 与当前时间计算。
export const DATABASE_BACKOFF_TYPE = 'database-retry-at'

export const EVENT_JOB_OPTIONS = Object.freeze({
  attempts: 20,
  backoff: { type: DATABASE_BACKOFF_TYPE },
  removeOnComplete: { age: 86400, count: 1000 },
  removeOnFail: { age: 604800, count: 1000 },
})

function toDate(value) {
  const result = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(result.getTime())) throw new TypeError('now 不是有效时间')
  return result
}

/**
 * Outbox -> BullMQ 转发器。
 * 1. 先领取（可过期租约）后入队，入队成功再写 dispatched_at；崩溃可能重复投递，
 *    所以 Worker 端必须幂等。
 * 2. 周期性 recoverDueDeliveries 按提醒业务状态补回 Redis 丢失的队列任务；
 *    Redis 不是事实来源，Outbox 与 reminders 表才是。
 */
export class OutboxRelay {
  constructor({
    database,
    queue,
    now = () => new Date(),
    workerId = `${process.pid}:${randomUUID().slice(0, 8)}`,
    batchSize = 50,
    lockMs = 60_000,
    jobOptions = EVENT_JOB_OPTIONS,
    logger = console,
  } = {}) {
    if (!database) throw new TypeError('OutboxRelay 需要 database')
    if (!queue) throw new TypeError('OutboxRelay 需要 BullMQ Queue')
    this.database = database
    this.queue = queue
    this.now = now
    this.workerId = workerId
    this.batchSize = batchSize
    this.lockMs = lockMs
    this.jobOptions = jobOptions
    this.logger = logger
  }

  async dispatchPending({ now } = {}) {
    const nowDate = toDate(now ?? (typeof this.now === 'function' ? this.now() : this.now))
    const nowIso = nowDate.toISOString()
    const staleBefore = new Date(nowDate.getTime() - this.lockMs).toISOString()

    const claimed = await this.database.transaction(async tx => {
      const { rows } = await tx.query(
        `UPDATE outbox
         SET locked_at = $1, locked_by = $2
         WHERE id IN (
           SELECT id FROM outbox
           WHERE dispatched_at IS NULL
             AND available_at <= $1
             AND (locked_at IS NULL OR locked_at <= $3)
           ORDER BY available_at, created_at, id
           LIMIT $4
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *`,
        [nowDate, this.workerId, staleBefore, this.batchSize],
      )
      return rows
    })

    let dispatched = 0
    let failed = 0
    for (const row of claimed) {
      try {
        await this.queue.add(
          row.event_type,
          { ...row.payload, outboxId: row.id },
          { ...this.jobOptions, jobId: row.id },
        )
        await this.database.query(
          `UPDATE outbox
           SET dispatched_at = $2, locked_at = NULL, locked_by = NULL, last_error = NULL
           WHERE id = $1`,
          [row.id, nowIso],
        )
        dispatched += 1
      } catch (error) {
        failed += 1
        const message = String(error?.message ?? error).slice(0, 1000)
        await this.database.query(
          `UPDATE outbox
           SET locked_at = NULL, locked_by = NULL, attempts = attempts + 1, last_error = $2
           WHERE id = $1`,
          [row.id, message],
        )
        this.logger?.error?.(`Outbox relay failed for ${row.id}: ${message}`)
      }
    }
    return { claimed: claimed.length, dispatched, failed }
  }

  /**
   * 恢复扫描不依赖 dispatched_at：Redis 丢数据时，只查 reminders 里仍 PENDING 且
   * 已到重试时间的业务事实，并用原 outbox id 作为 jobId 幂等补投。
   */
  async recoverDueDeliveries({ now } = {}) {
    const nowDate = toDate(now ?? (typeof this.now === 'function' ? this.now() : this.now))
    const nowIso = nowDate.toISOString()
    const { rows } = await this.database.query(
      `SELECT r.id AS reminder_id, o.id AS outbox_id, o.payload
       FROM reminders r
       JOIN outbox o
         ON o.aggregate_type = 'reminder'
        AND o.aggregate_id = r.id
        AND o.event_type = 'reminder.created'
       WHERE r.status = 'PENDING'
         AND r.next_attempt_at <= $1
         AND (r.lease_until IS NULL OR r.lease_until <= $1)
       ORDER BY r.next_attempt_at, r.id
       LIMIT $2`,
      [nowDate, this.batchSize],
    )

    let queued = 0
    let failed = 0
    for (const row of rows) {
      try {
        if (typeof this.queue.getJob === 'function') {
          const existing = await this.queue.getJob(row.outbox_id)
          if (existing) {
            const state =
              typeof existing.getState === 'function' ? await existing.getState() : existing.state
            if ((state === 'failed' || state === 'completed') && typeof existing.remove === 'function') {
              await existing.remove()
            } else if (state === 'delayed' && typeof existing.promote === 'function') {
              // 规则修改把同一 reminder 的 next_attempt_at 提前后，旧 BullMQ job
              // 仍可能按原延迟时刻挂着。恢复扫描确认数据库已到期，立即提升回 wait。
              await existing.promote()
            }
          }
        }
        await this.queue.add(
          'reminder.created',
          { ...row.payload, outboxId: row.outbox_id },
          { ...this.jobOptions, jobId: row.outbox_id },
        )
        await this.database.query(
          `UPDATE outbox
           SET dispatched_at = COALESCE(dispatched_at, $2), locked_at = NULL, locked_by = NULL
           WHERE id = $1`,
          [row.outbox_id, nowIso],
        )
        queued += 1
      } catch (error) {
        failed += 1
        const message = String(error?.message ?? error).slice(0, 1000)
        await this.database.query(
          `UPDATE outbox SET last_error = $2 WHERE id = $1`,
          [row.outbox_id, message],
        )
        this.logger?.error?.(`Reminder recovery failed for ${row.reminder_id}: ${message}`)
      }
    }
    return { candidates: rows.length, requeued: queued, failed }
  }
}
