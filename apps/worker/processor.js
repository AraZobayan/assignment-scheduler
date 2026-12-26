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
        const result = await deliveryService.deliver(data.reminderId, { now: now() })
        if (result.status === 'retry') {
          const error = new Error(result.error || '提醒投递暂时失败，稍后重试')
          error.name = 'ReminderRetryableError'
          error.retryAt = result.retryAt
          throw error
        }
        if (result.status === 'in_progress') {
          const error = new Error('提醒正被另一个 Worker 处理，稍后重试')
          error.name = 'ReminderRetryableError'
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
