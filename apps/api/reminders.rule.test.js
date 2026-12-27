import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ReminderSettingsError,
  canonicalReminderDedupeKey,
  computeReminderTrigger,
  deferForQuietHours,
  defaultReminderSettings,
  isInQuietHours,
  normalizeReminderSettings,
  plannedRemindersForSchedule,
} from './reminders/rule.js'

test('提醒规则：默认值、提前量去重排序、通道兜底与非法设置校验', () => {
  const defaults = defaultReminderSettings()
  assert.deepEqual(defaults.leadMinutes, [1440, 60])
  assert.equal(defaults.startLeadMinutes, 10)
  assert.deepEqual(defaults.channels, ['webpush', 'email', 'in_app'])
  assert.equal(defaults.quietHours, null)

  const normalized = normalizeReminderSettings({
    leadMinutes: [60, 1440, 60],
    startLeadMinutes: null,
    channels: ['email', 'in_app', 'email'],
    quietHours: { start: '22:00', end: '08:00', timeZone: 'Asia/Shanghai' },
  })
  assert.deepEqual(normalized.leadMinutes, [1440, 60])
  assert.equal(normalized.startLeadMinutes, null)
  // 应用内角标始终位于最后，是外部通道全部失败后的最终降级。
  assert.deepEqual(normalized.channels, ['email', 'in_app'])
  assert.deepEqual(normalized.quietHours, {
    start: '22:00',
    end: '08:00',
    timeZone: 'Asia/Shanghai',
  })
  assert.throws(
    () => normalizeReminderSettings({ channels: ['sms'] }),
    error => error instanceof ReminderSettingsError,
  )
  assert.throws(
    () => normalizeReminderSettings({ quietHours: { start: '20:00', end: '20:00' } }),
    error => error instanceof ReminderSettingsError,
  )
  assert.throws(
    () => normalizeReminderSettings({ unknown: true }),
    error => error instanceof ReminderSettingsError,
  )
})

test('提醒规则：免打扰时段会顺延到结束，非免打扰时间保持不变', () => {
  const quiet = { start: '22:00', end: '08:00', timeZone: 'Asia/Shanghai' }
  assert.equal(isInQuietHours('2027-02-10T14:30:00.000Z', quiet), true)
  assert.equal(isInQuietHours('2027-02-11T00:00:00.000Z', quiet), false)

  // 北京时间 23:59 的截止前 60 分钟落在 22:59，顺延到次日 08:00。
  assert.equal(
    computeReminderTrigger('2027-02-10T15:59:00.000Z', 60, quiet).toISOString(),
    '2027-02-11T00:00:00.000Z',
  )
  assert.equal(
    computeReminderTrigger('2027-02-10T15:59:00.000Z', 60, null).toISOString(),
    '2027-02-10T14:59:00.000Z',
  )
  // 日间免打扰窗口 12:00–13:30：13:00 触发顺延到 13:30，不跨日。
  assert.equal(
    computeReminderTrigger(
      '2027-02-10T06:00:00.000Z',
      60,
      { start: '12:00', end: '13:30', timeZone: 'Asia/Shanghai' },
    ).toISOString(),
    '2027-02-10T05:30:00.000Z',
  )
})

test('提醒规则：实际补发时正处于免打扰也会顺延到结束', () => {
  const quiet = { start: '22:00', end: '08:00', timeZone: 'Asia/Shanghai' }
  // 原定 21:30 不在免打扰内；23:00 才真正投递时必须顺延到次日 08:00。
  assert.equal(
    deferForQuietHours('2027-02-11T13:30:00.000Z', quiet).toISOString(),
    '2027-02-11T13:30:00.000Z',
  )
  assert.equal(
    deferForQuietHours('2027-02-11T15:00:00.000Z', quiet).toISOString(),
    '2027-02-12T00:00:00.000Z',
  )
  assert.equal(
    deferForQuietHours('2027-02-12T00:00:00.000Z', quiet).toISOString(),
    '2027-02-12T00:00:00.000Z',
  )
})

test('提醒规则：DST 春季前拨和秋季回拨都按真实时区顺延到当地结束时刻', () => {
  const newYork = { start: '22:00', end: '08:00', timeZone: 'America/New_York' }
  assert.equal(isInQuietHours('2027-03-14T03:00:00.000Z', newYork), true)
  // 2027-03-14 纽约春季前拨：22:00 EST 进入免打扰，08:00 EDT = 12:00Z 结束。
  assert.equal(
    deferForQuietHours('2027-03-14T03:00:00.000Z', newYork).toISOString(),
    '2027-03-14T12:00:00.000Z',
  )
  assert.equal(isInQuietHours('2027-03-14T12:00:00.000Z', newYork), false)
  // 2027-11-07 秋季回拨：22:00 EDT 进入免打扰，08:00 EST = 13:00Z 结束。
  assert.equal(
    deferForQuietHours('2027-11-07T02:00:00.000Z', newYork).toISOString(),
    '2027-11-07T13:00:00.000Z',
  )
  assert.equal(isInQuietHours('2027-11-07T13:00:00.000Z', newYork), false)
})

test('提醒规则：只计算未来目标，deadline 与 task_start 均可解释且去重键稳定', () => {
  const record = {
    id: '11111111-1111-4111-8111-111111111111',
    owner: '22222222-2222-4222-8222-222222222222',
    version: 1,
    input: {
      assignments: [
        {
          id: 'a1',
          course: '数据库',
          title: '课程设计',
          dueAt: '2027-02-10T15:59:00.000Z',
        },
      ],
    },
    current: {
      items: [
        {
          id: 'i1',
          taskId: 't1',
          assignmentId: 'a1',
          course: '数据库',
          title: '写设计',
          start: '2027-02-09T01:00:00.000Z',
        },
      ],
    },
  }
  const settings = normalizeReminderSettings({
    leadMinutes: [60],
    startLeadMinutes: 10,
    channels: ['in_app'],
  })
  const planned = plannedRemindersForSchedule(record, settings, '2027-02-08T00:00:00.000Z')
  assert.deepEqual(planned.map(item => item.kind), ['task_start', 'deadline'])
  assert.equal(planned[0].triggerAt, '2027-02-09T00:50:00.000Z')
  assert.equal(planned[1].triggerAt, '2027-02-10T14:59:00.000Z')
  assert.equal(planned[0].channels[0], 'in_app')
  assert.equal(new Set(planned.map(item => item.dedupeKey)).size, 2)
  assert.equal(
    planned.find(item => item.kind === 'deadline').dedupeKey,
    canonicalReminderDedupeKey({
      kind: 'deadline',
      owner_id: record.owner,
      assignment_id: 'a1',
      reference_at: new Date('2027-02-10T15:59:00.000Z'),
      lead_minutes: 60,
      channel: 'in_app',
    }),
  )
  assert.equal(
    planned.find(item => item.kind === 'task_start').dedupeKey,
    canonicalReminderDedupeKey({
      kind: 'task_start',
      owner_id: record.owner,
      item_id: 'i1',
      task_id: 't1',
      reference_at: new Date('2027-02-09T01:00:00.000Z'),
      lead_minutes: 10,
      channel: 'in_app',
    }),
  )
  assert.deepEqual(
    plannedRemindersForSchedule(record, settings, '2027-02-08T00:00:00.000Z'),
    planned,
  )

  const afterStart = plannedRemindersForSchedule(record, settings, '2027-02-09T02:00:00.000Z')
  assert.deepEqual(afterStart.map(item => item.kind), ['deadline'])
  assert.equal(
    plannedRemindersForSchedule(record, settings, '2027-02-10T16:00:00.000Z').length,
    0,
  )

  // 同一作业放入另一周计划：deadline 去重键不包含 schedule id；新的时间块
  // 则因为 start/item id 不同而仍是独立的 task_start 提醒。
  const otherWeek = structuredClone(record)
  otherWeek.id = '33333333-3333-4333-8333-333333333333'
  otherWeek.current.items[0].id = 'i2'
  otherWeek.current.items[0].start = '2027-02-16T01:00:00.000Z'
  const plannedOther = plannedRemindersForSchedule(
    otherWeek,
    settings,
    '2027-02-08T00:00:00.000Z',
  )
  assert.equal(
    planned.find(item => item.kind === 'deadline').dedupeKey,
    plannedOther.find(item => item.kind === 'deadline').dedupeKey,
  )
  assert.notEqual(
    planned.find(item => item.kind === 'task_start').dedupeKey,
    plannedOther.find(item => item.kind === 'task_start').dedupeKey,
  )
})
