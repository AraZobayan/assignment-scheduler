import { DATABASE_BACKOFF_TYPE } from '../api/outbox/relay.js'

function fallbackBaseMs() {
  const raw = Number(process.env.REMINDER_RETRY_BASE_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : 1000
}

/**
 * BullMQ 的退避策略。提醒投递失败或免打扰顺延时，事件处理器抛出带
 * retryAfterMs 的错误，此函数让 BullMQ 使用与数据库 next_attempt_at 一致的延迟。
 */
export function createRetryBackoff({ baseMs = fallbackBaseMs() } = {}) {
  const fallbackBase = Number.isFinite(Number(baseMs)) ? Math.max(0, Number(baseMs)) : 1000
  return (attemptsMade, type, error) => {
    if (type === DATABASE_BACKOFF_TYPE && Number.isFinite(error?.retryAfterMs)) {
      return Math.max(0, Math.ceil(error.retryAfterMs))
    }
    const exponent = Math.min(20, Math.max(0, (Number(attemptsMade) || 1) - 1))
    return Math.min(60_000, fallbackBase * 2 ** exponent)
  }
}

/**
 * 事件处理器是 Worker 的纯应用入口，不直接连接 Redis，方便验证“至少一次消费”时
 * 的幂等性：重复执行 schedule.accepted 不会重复创建提醒，重复执行 reminder.created
 * 不会再次调用已投递提醒的通道。
 */
export function createEventHandler({
  reminderService,
  deliveryService,
  now = () => new Date(),
  logger = console,
} = {}) {
  if (!reminderService || !deliveryService) {
    throw new TypeError('createEventHandler 需要 reminderService 和 deliveryService')
  }

  return async job => {
    const data = job.data ?? {}
    switch (job.name) {
      case 'schedule.accepted': {
        if (!data.scheduleId) throw new Error('schedule.accepted 缺少 scheduleId')
        const result = await reminderService.materializeSchedule(data.scheduleId, now())
        if (result.created > 0) {
          logger.info?.(`schedule.accepted ${data.scheduleId}: created ${result.created} reminders`)
        }
        return result
      }
      case 'reminder.created': {
        if (!data.reminderId) throw new Error('reminder.created 缺少 reminderId')
        const currentNow = now()
        const result = await deliveryService.deliver(data.reminderId, { now: currentNow })
        if (result.status === 'retry' || result.status === 'deferred') {
          const error = new Error(
            result.error ||
              (result.status === 'deferred'
                ? '当前处于免打扰时段，稍后重试'
                : '提醒投递暂时失败，稍后重试'),
          )
          error.name = 'ReminderRetryableError'
          error.retryAt = result.retryAt
          const retryAtMs = Date.parse(result.retryAt)
          if (Number.isFinite(retryAtMs)) {
            error.retryAfterMs = Math.max(0, retryAtMs - currentNow.getTime())
          }
          throw error
        }
        if (result.status === 'in_progress') {
          const error = new Error('提醒正被另一个 Worker 处理，稍后重试')
          error.name = 'ReminderRetryableError'
          error.retryAfterMs = 1000
          throw error
        }
        if (result.status === 'not_found') {
          logger.warn?.(`reminder.created ${data.reminderId}: reminder no longer exists`)
        }
        return result
      }
      default:
        throw new Error(`Unknown event job: ${job.name}`)
    }
  }
}
