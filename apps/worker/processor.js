import { DelayedError } from 'bullmq'
import { DATABASE_BACKOFF_TYPE } from '../api/outbox/relay.js'

function fallbackBaseMs() {
  const raw = Number(process.env.REMINDER_RETRY_BASE_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : 1000
}

/**
 * BullMQ 的兜底退避策略。正常情况下事件处理器自己调用 job.moveToDelayed，
 * 所以旧任务即使入队时带的是内置 exponential 退避，也严格按数据库时间延期；
 * 此函数只处理无法手动延期或非提醒事件的异常重试。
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

  return async (job, token) => {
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
        if (result.status === 'retry' || result.status === 'deferred' || result.status === 'in_progress') {
          const error = new Error(
            result.error ||
              (result.status === 'in_progress'
                ? '提醒正被另一个 Worker 处理，稍后重试'
                : result.reason === 'retry_not_due'
                  ? '提醒尚未到数据库安排的重试时间，稍后重试'
                  : result.status === 'deferred'
                    ? '当前处于免打扰时段，稍后重试'
                    : '提醒投递暂时失败，稍后重试'),
          )
          error.name = 'ReminderRetryableError'
          error.retryAt =
            result.retryAt ?? new Date(currentNow.getTime() + 1000).toISOString()
          const retryAtMs = Date.parse(error.retryAt)
          if (Number.isFinite(retryAtMs)) {
            error.retryAfterMs = Math.max(0, retryAtMs - currentNow.getTime())
          }
          // 不依赖 job 入队时的 backoff 类型：所有新旧任务都使用同一数据库时间
          // 绝对延期。抛 DelayedError 通知 Worker 不要 moveToFailed/消费 attempts。
          if (
            Number.isFinite(retryAtMs) &&
            job &&
            typeof job.moveToDelayed === 'function'
          ) {
            try {
              await job.moveToDelayed(retryAtMs, token)
              throw new DelayedError()
            } catch (delayError) {
              if (delayError instanceof DelayedError || delayError?.name === 'DelayedError') {
                throw delayError
              }
              logger.warn?.(`无法手动延期 ${job.id ?? data.reminderId}: ${delayError.message}`)
            }
          }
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
