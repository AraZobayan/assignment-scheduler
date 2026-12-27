const MINUTE_MS = 60_000
const CHANNELS = new Set(['webpush', 'email', 'in_app'])
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

export const DEFAULT_REMINDER_SETTINGS = Object.freeze({
  leadMinutes: Object.freeze([1440, 60]),
  startLeadMinutes: 10,
  quietHours: null,
  channels: Object.freeze(['webpush', 'email', 'in_app']),
})

export class ReminderSettingsError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ReminderSettingsError'
  }
}

function cloneSettings(settings) {
  return {
    leadMinutes: [...settings.leadMinutes],
    startLeadMinutes: settings.startLeadMinutes,
    quietHours: settings.quietHours ? { ...settings.quietHours } : null,
    channels: [...settings.channels],
  }
}

export function defaultReminderSettings() {
  return cloneSettings(DEFAULT_REMINDER_SETTINGS)
}

function validTimeZone(value) {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: value }).format(0)
    return true
  } catch {
    return false
  }
}

function normalizeQuietHours(raw) {
  if (raw == null || raw === false) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ReminderSettingsError('quietHours 必须是 null 或包含 start、end 的对象')
  }
  const start = String(raw.start ?? '')
  const end = String(raw.end ?? '')
  if (!TIME_RE.test(start) || !TIME_RE.test(end)) {
    throw new ReminderSettingsError('quietHours.start/end 需为 HH:mm')
  }
  if (start === end) {
    throw new ReminderSettingsError('quietHours 的起止时间不能相同')
  }
  const timeZone = raw.timeZone == null ? 'Asia/Shanghai' : String(raw.timeZone)
  if (!validTimeZone(timeZone)) {
    throw new ReminderSettingsError('quietHours.timeZone 不是有效的 IANA 时区')
  }
  return { start, end, timeZone }
}

/**
 * 支持部分更新。channels 表示外部通道顺序；in_app 是系统内待办角标，始终作为
 * 最后一个兜底通道保留，避免用户关闭推送后彻底收不到提醒。
 */
export function normalizeReminderSettings(patch = {}, base = DEFAULT_REMINDER_SETTINGS) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new ReminderSettingsError('提醒设置必须是对象')
  }
  const allowed = new Set(['leadMinutes', 'startLeadMinutes', 'quietHours', 'channels'])
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw new ReminderSettingsError(`未知的提醒设置：${key}`)
  }
  const next = cloneSettings(base)

  if (patch.leadMinutes !== undefined) {
    if (
      !Array.isArray(patch.leadMinutes) ||
      patch.leadMinutes.length === 0 ||
      patch.leadMinutes.length > 10
    ) {
      throw new ReminderSettingsError('leadMinutes 需为 1 至 10 个非负整数')
    }
    for (const value of patch.leadMinutes) {
      if (!Number.isInteger(value) || value < 0 || value > 43_200) {
        throw new ReminderSettingsError('leadMinutes 每项需为 0 至 43200 的整数（最多 30 天）')
      }
    }
    next.leadMinutes = [...new Set(patch.leadMinutes)].sort((a, b) => b - a)
  }

  if (patch.startLeadMinutes !== undefined) {
    if (
      patch.startLeadMinutes !== null &&
      (!Number.isInteger(patch.startLeadMinutes) ||
        patch.startLeadMinutes < 0 ||
        patch.startLeadMinutes > 43_200)
    ) {
      throw new ReminderSettingsError('startLeadMinutes 需为 null 或 0 至 43200 的整数')
    }
    next.startLeadMinutes = patch.startLeadMinutes
  }

  if (patch.quietHours !== undefined) next.quietHours = normalizeQuietHours(patch.quietHours)

  if (patch.channels !== undefined) {
    if (!Array.isArray(patch.channels) || patch.channels.length === 0) {
      throw new ReminderSettingsError('channels 至少包含一个通知通道')
    }
    for (const channel of patch.channels) {
      if (typeof channel !== 'string' || !CHANNELS.has(channel)) {
        throw new ReminderSettingsError('channels 仅支持 webpush、email、in_app')
      }
    }
    next.channels = [...new Set(patch.channels.filter(channel => channel !== 'in_app')), 'in_app']
  }

  return next
}

const minuteFormatters = new Map()

function localMinuteOfDay(ms, timeZone) {
  let formatter = minuteFormatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    minuteFormatters.set(timeZone, formatter)
  }
  const parts = formatter.formatToParts(new Date(ms))
  const hour = Number(parts.find(part => part.type === 'hour').value) % 24
  const minute = Number(parts.find(part => part.type === 'minute').value)
  return hour * 60 + minute
}

function minuteOfDay(value) {
  const [hour, minute] = value.split(':').map(Number)
  return hour * 60 + minute
}

export function isInQuietHours(ms, quietHours) {
  if (!quietHours) return false
  const current = localMinuteOfDay(ms, quietHours.timeZone)
  const start = minuteOfDay(quietHours.start)
  const end = minuteOfDay(quietHours.end)
  if (start < end) return current >= start && current < end
  return current >= start || current < end
}

/** 若传入时刻正落在免打扰窗口，返回该窗口结束时刻；否则原样返回。 */
export function deferForQuietHours(value, quietHours) {
  const date = value instanceof Date ? value : new Date(value)
  const timeMs = date.getTime()
  if (!Number.isFinite(timeMs)) throw new ReminderSettingsError('免打扰判断时间无效')
  if (!quietHours || !isInQuietHours(timeMs, quietHours)) return new Date(timeMs)

  let cursor = timeMs
  const end = minuteOfDay(quietHours.end)
  for (let i = 0; i < 8 && isInQuietHours(cursor, quietHours); i += 1) {
    const current = localMinuteOfDay(cursor, quietHours.timeZone)
    let delta = (end - current + 1440) % 1440
    if (delta === 0) delta = 1440
    // 先按“墙上时钟”跳到候选的结束分钟。夏令时切换日会多跳或少跳一小时，
    // 不能用本地分钟差直接当成 UTC 毫秒；在候选点附近按真实分钟校正到第一个
    // 不再处于免打扰的瞬间。
    let candidate = cursor + delta * MINUTE_MS
    if (isInQuietHours(candidate, quietHours)) {
      // 秋季回拨：按墙上分钟数走少了，向后找到第一个离开窗口的分钟。
      let guard = 0
      while (isInQuietHours(candidate, quietHours) && guard < 2880) {
        candidate += MINUTE_MS
        guard += 1
      }
    } else {
      // 春季前拨：按墙上分钟数走多了，回退到窗口结束边界。
      let guard = 0
      while (
        candidate - MINUTE_MS > cursor &&
        !isInQuietHours(candidate - MINUTE_MS, quietHours) &&
        guard < 2880
      ) {
        candidate -= MINUTE_MS
        guard += 1
      }
    }
    cursor = candidate
  }
  return new Date(cursor)
}

/**
 * 先算“目标时刻 - 提前量”，若落在免打扰时段，则顺延到该时段结束。
 * 顺延只依赖触发时刻与规则，因此重复扫描会得到相同的稳定触发时间。
 */
export function computeReminderTrigger(referenceAt, leadMinutes, quietHours) {
  const referenceMs = referenceAt instanceof Date ? referenceAt.getTime() : new Date(referenceAt).getTime()
  if (!Number.isFinite(referenceMs)) throw new ReminderSettingsError('提醒基准时间无效')
  if (!Number.isInteger(leadMinutes) || leadMinutes < 0) {
    throw new ReminderSettingsError('提醒提前量必须是非负整数')
  }
  return deferForQuietHours(new Date(referenceMs - leadMinutes * MINUTE_MS), quietHours)
}

function iso(value) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

export function deadlineDedupeKey({
  owner,
  assignmentId,
  referenceAt,
  leadMinutes,
  channel,
}) {
  return ['reminder', 'deadline', owner, assignmentId, iso(referenceAt), leadMinutes, channel].join('|')
}

export function taskStartDedupeKey({
  owner,
  itemId,
  taskId,
  referenceAt,
  leadMinutes,
  channel,
}) {
  return [
    'reminder',
    'task_start',
    owner,
    itemId,
    taskId,
    iso(referenceAt),
    leadMinutes,
    channel,
  ].join('|')
}

/** 从数据库 reminders 行推导当前版本的业务去重键，供升级迁移使用。 */
export function canonicalReminderDedupeKey(row) {
  if (row.kind === 'deadline') {
    return deadlineDedupeKey({
      owner: row.owner_id,
      assignmentId: row.assignment_id,
      referenceAt: row.reference_at,
      leadMinutes: row.lead_minutes,
      channel: row.channel,
    })
  }
  if (row.kind === 'task_start') {
    return taskStartDedupeKey({
      owner: row.owner_id,
      itemId: row.item_id,
      taskId: row.task_id,
      referenceAt: row.reference_at,
      leadMinutes: row.lead_minutes,
      channel: row.channel,
    })
  }
  return null
}

/**
 * 同一业务提醒的稳定身份，不包含主通道和免打扰推导出的触发时刻。
 * 设置修改时用它与已有记录一一匹配，从而只更新受影响的内容，保留 ID、
 * attempts、投递日志和未受影响的重试时间。
 */
export function reminderOccurrenceKey({
  owner,
  kind,
  assignmentId,
  itemId,
  taskId,
  referenceAt,
  leadMinutes,
}) {
  const target = kind === 'task_start' ? [itemId ?? '', taskId ?? ''] : [assignmentId ?? '']
  return ['occurrence', kind, owner, ...target, iso(referenceAt), leadMinutes].join('|')
}

export function reminderOccurrenceKeyFromRow(row) {
  if (row.kind !== 'deadline' && row.kind !== 'task_start') return null
  return reminderOccurrenceKey({
    owner: row.owner_id,
    kind: row.kind,
    assignmentId: row.assignment_id,
    itemId: row.item_id,
    taskId: row.task_id,
    referenceAt: row.reference_at,
    leadMinutes: row.lead_minutes,
  })
}

/**
 * 纯计算：一个 ACTIVE 排期在给定规则下应持久化哪些提醒。
 * - deadline：每份作业的每个提前量；
 * - task_start：每个实际排入时间块开始前。
 * 只针对尚未发生的目标时刻生成；已经错过提前量但目标仍在未来的提醒会立即到期。
 */
export function plannedRemindersForSchedule(record, settings, now = new Date()) {
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime()
  if (!Number.isFinite(nowMs)) throw new ReminderSettingsError('扫描时间无效')
  const channels = [...settings.channels]
  const primary = channels[0]
  const result = []

  for (const assignment of record.input?.assignments ?? []) {
    const referenceMs = new Date(assignment.dueAt).getTime()
    if (!Number.isFinite(referenceMs) || referenceMs <= nowMs) continue
    for (const leadMinutes of settings.leadMinutes) {
      const triggerAt = computeReminderTrigger(referenceMs, leadMinutes, settings.quietHours)
      result.push({
        owner: record.owner,
        scheduleId: record.id,
        scheduleVersion: record.version,
        kind: 'deadline',
        assignmentId: assignment.id,
        taskId: null,
        itemId: null,
        course: assignment.course,
        title: assignment.title,
        referenceAt: iso(referenceMs),
        triggerAt: triggerAt.toISOString(),
        leadMinutes,
        channel: primary,
        channels,
        occurrenceKey: reminderOccurrenceKey({
          owner: record.owner,
          kind: 'deadline',
          assignmentId: assignment.id,
          referenceAt: referenceMs,
          leadMinutes,
        }),
        // 截止提醒是“这一份作业的截止时间”的业务提醒，不随排期周重新生成。
        // 同一用户把同一份作业放进多个 ACTIVE 周计划时仍只保留一条。
        dedupeKey: deadlineDedupeKey({
          owner: record.owner,
          assignmentId: assignment.id,
          referenceAt: referenceMs,
          leadMinutes,
          channel: primary,
        }),
      })
    }
  }

  if (settings.startLeadMinutes !== null) {
    for (const item of record.current?.items ?? []) {
      const referenceMs = new Date(item.start).getTime()
      if (!Number.isFinite(referenceMs) || referenceMs <= nowMs) continue
      const triggerAt = computeReminderTrigger(
        referenceMs,
        settings.startLeadMinutes,
        settings.quietHours,
      )
      result.push({
        owner: record.owner,
        scheduleId: record.id,
        scheduleVersion: record.version,
        kind: 'task_start',
        assignmentId: item.assignmentId,
        taskId: item.taskId,
        itemId: item.id,
        course: item.course,
        title: item.title,
        referenceAt: iso(referenceMs),
        triggerAt: triggerAt.toISOString(),
        leadMinutes: settings.startLeadMinutes,
        channel: primary,
        channels,
        occurrenceKey: reminderOccurrenceKey({
          owner: record.owner,
          kind: 'task_start',
          assignmentId: item.assignmentId,
          itemId: item.id,
          taskId: item.taskId,
          referenceAt: referenceMs,
          leadMinutes: settings.startLeadMinutes,
        }),
        // 任务开始提醒按实际时间块去重；不同周的不同时间块各有自己的提醒。
        dedupeKey: taskStartDedupeKey({
          owner: record.owner,
          itemId: item.id,
          taskId: item.taskId,
          referenceAt: referenceMs,
          leadMinutes: settings.startLeadMinutes,
          channel: primary,
        }),
      })
    }
  }

  return result.sort(
    (a, b) => a.triggerAt.localeCompare(b.triggerAt) || a.dedupeKey.localeCompare(b.dedupeKey),
  )
}
