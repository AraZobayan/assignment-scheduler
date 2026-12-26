import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { openDatabase } from './database.js'
import { PgScheduleRepository } from './schedules/repository.js'
import { ScheduleService } from './schedules/service.js'
import {
  ChannelError,
  DeliveryService,
} from './reminders/delivery.js'
import { ReminderError, ReminderService } from './reminders/service.js'

const ACCEPT_NOW = '2027-02-08T00:05:00.000Z'
const SCAN_NOW = new Date('2027-02-08T00:05:00.000Z')

function makeInput() {
  return {
    now: '2027-02-08T08:00',
    week: '2027-02-08',
    assignments: [
      {
        id: 'a1',
        course: '数据库',
        title: '课程设计',
        dueAt: '2027-02-10T23:59',
        deliverable: '设计文档',
        constraints: '',
        status: 'confirmed',
      },
    ],
    tasks: [
      { id: 't1', assignmentId: 'a1', title: '写设计', estimateMin: 60, risk: 'normal' },
    ],
    availability: [
      {
        id: 's1',
        start: '2027-02-08T09:00',
        end: '2027-02-08T11:00',
        confidence: 'confirmed',
        source: 'self',
        kind: 'block',
      },
    ],
    blocked: [],
    preferences: { minChunk: 15, maxChunk: 120, bufferRatio: 0.2 },
  }
}

function createNotifiers(handlers = {}) {
  const calls = []
  const notifiers = new Map()
  for (const name of ['webpush', 'email', 'in_app']) {
    notifiers.set(name, {
      async send(reminder, context) {
        calls.push({ channel: name, reminderId: reminder.id, attempt: context.attempt })
        if (handlers[name]) return handlers[name](reminder, context)
        return { accepted: true, providerMessageId: `${name}:${context.attempt}` }
      },
    })
  }
  return { notifiers, calls }
}

async function setup(t, { active = true, settings } = {}) {
  const database = await openDatabase()
  t.after(() => database.close())
  const scheduleService = new ScheduleService({
    repository: new PgScheduleRepository(database),
    now: () => new Date('2027-02-08T00:00:00.000Z'),
  })
  const owner = randomUUID()
  const input = makeInput()
  const draft = await scheduleService.generate(owner, input, { assignments: input.assignments })
  if (active) {
    await scheduleService.accept(owner, draft.id, { version: 1, now: ACCEPT_NOW })
  }
  const reminderService = new ReminderService({ database })
  if (settings) await reminderService.updateSettings(owner, settings)
  return { database, owner, draft, scheduleService, reminderService }
}

async function activateAndScan(t, settings) {
  const context = await setup(t, { settings })
  const scan = await context.reminderService.scan({ now: SCAN_NOW })
  const reminders = await context.reminderService.list(context.owner)
  return { ...context, scan, reminders }
}

test('提醒持久化：DRAFT 不生成，ACTIVE 一次性生成 3 条提醒与 Outbox，重复扫描不重复', async t => {
  const { database, owner, draft, scheduleService, reminderService } = await setup(t, {
    active: false,
  })
  assert.deepEqual(await reminderService.scan({ now: SCAN_NOW }), {
    created: 0,
    scannedSchedules: 0,
  })
  assert.deepEqual(await reminderService.list(owner), [])

  const accepted = await scheduleService.accept(owner, draft.id, {
    version: draft.version,
    now: ACCEPT_NOW,
  })
  assert.equal(accepted.status, 'ACTIVE')

  const first = await reminderService.scan({ now: SCAN_NOW })
  assert.equal(first.scannedSchedules, 1)
  assert.equal(first.created, 3)
  const reminders = await reminderService.list(owner)
  assert.equal(reminders.length, 3)
  assert.deepEqual(
    reminders.map(reminder => reminder.kind),
    ['task_start', 'deadline', 'deadline'],
  )
  assert.deepEqual(
    reminders.map(reminder => reminder.triggerAt),
    [
      '2027-02-08T00:50:00.000Z',
      '2027-02-09T15:59:00.000Z',
      '2027-02-10T14:59:00.000Z',
    ],
  )
  assert.ok(reminders.every(reminder => reminder.status === 'PENDING'))
  assert.ok(reminders.every(reminder => reminder.nextAttemptAt === reminder.triggerAt))
  assert.ok(reminders.every(reminder => reminder.scheduleId === draft.id))

  const second = await reminderService.scan({ now: SCAN_NOW })
  assert.equal(second.created, 0)
  assert.equal((await reminderService.list(owner)).length, 3)

  const { rows: outbox } = await database.query(
    `SELECT event_type, COUNT(*)::int AS count FROM outbox GROUP BY event_type ORDER BY event_type`,
  )
  assert.deepEqual(outbox, [
    { event_type: 'reminder.created', count: 3 },
    { event_type: 'schedule.accepted', count: 1 },
  ])
})

test('提醒设置：默认规则落库、部分更新跨实例持久化、规则变更重算未来提醒', async t => {
  const context = await setup(t, { settings: undefined })
  const first = await context.reminderService.getSettings(context.owner)
  assert.deepEqual(first.leadMinutes, [1440, 60])
  assert.equal(first.startLeadMinutes, 10)
  assert.equal(first.quietHours, null)
  assert.deepEqual(first.channels, ['webpush', 'email', 'in_app'])

  await context.reminderService.scan({ now: SCAN_NOW })
  assert.equal((await context.reminderService.list(context.owner)).length, 3)

  const updated = await context.reminderService.updateSettings(context.owner, {
    leadMinutes: [90],
    startLeadMinutes: null,
    quietHours: { start: '22:00', end: '08:00', timeZone: 'Asia/Shanghai' },
    channels: ['email'],
  })
  assert.equal(updated.version, 2)
  assert.deepEqual(updated.leadMinutes, [90])
  assert.equal(updated.startLeadMinutes, null)
  assert.deepEqual(updated.channels, ['email', 'in_app'])

  const reread = await new ReminderService({ database: context.database }).getSettings(context.owner)
  assert.deepEqual(reread, updated)
  const reminders = await context.reminderService.list(context.owner)
  // 旧 3 条未投递被新规则替代；新规则只剩 1 条顺延到 08:00 的 deadline。
  assert.equal(reminders.length, 1)
  assert.equal(reminders[0].kind, 'deadline')
  assert.equal(reminders[0].leadMinutes, 90)
  assert.equal(reminders[0].triggerAt, '2027-02-11T00:00:00.000Z')
  assert.deepEqual(reminders[0].channels, ['email', 'in_app'])
})

test('投递：主通道成功、重复消费不再发；确认与静音互不混淆', async t => {
  const { database, owner, reminders } = await activateAndScan(t)
  const target = reminders[0]
  const { notifiers, calls } = createNotifiers()
  const delivery = new DeliveryService({ database, notifiers, now: () => SCAN_NOW })

  const delivered = await delivery.deliver(target.id, { now: target.triggerAt })
  assert.equal(delivered.status, 'delivered')
  assert.equal(delivered.deliveredChannel, 'webpush')
  assert.equal(delivered.reminder.status, 'DELIVERED')
  assert.equal(delivered.reminder.attempts, 1)
  assert.equal(calls.length, 1)

  const duplicate = await delivery.deliver(target.id, { now: '2027-02-08T00:55:00.000Z' })
  assert.equal(duplicate.status, 'delivered')
  assert.equal(calls.length, 1)

  const acked = await new ReminderService({ database }).ack(owner, target.id, {
    now: '2027-02-08T00:56:00.000Z',
  })
  assert.ok(acked.ackedAt)
  assert.equal(acked.status, 'DELIVERED')
  await assert.rejects(
    () => new ReminderService({ database }).mute(owner, target.id),
    error => error instanceof ReminderError && error.code === 'REMINDER_NOT_MUTABLE',
  )

  const pending = reminders[1]
  const muted = await new ReminderService({ database }).mute(owner, pending.id)
  assert.equal(muted.status, 'MUTED')
  const skipped = await delivery.deliver(pending.id)
  assert.equal(skipped.status, 'muted')
  assert.equal(calls.length, 1)
  assert.equal((await new ReminderService({ database }).mute(owner, pending.id)).status, 'MUTED')
  await assert.rejects(
    () => new ReminderService({ database }).ack(randomUUID(), pending.id),
    error => error instanceof ReminderError && error.code === 'REMINDER_NOT_FOUND',
  )
})

test('投递：可重试失败按次数重试，耗尽主通道后同次作业降级邮件并记录每次结果', async t => {
  const { database, reminders } = await activateAndScan(t)
  const target = reminders.find(reminder => reminder.kind === 'deadline' && reminder.leadMinutes === 60)
  assert.ok(target)
  const { notifiers, calls } = createNotifiers({
    webpush: async () => {
      throw new Error('push gateway timeout')
    },
    email: async () => ({ accepted: true, providerMessageId: 'mail-1' }),
  })
  const delivery = new DeliveryService({
    database,
    notifiers,
    maxAttempts: 2,
    retryBaseMs: 1000,
  })

  const first = await delivery.deliver(target.id, { now: target.triggerAt })
  assert.equal(first.status, 'retry')
  assert.equal(first.channel, 'webpush')
  assert.equal(first.retryAt, '2027-02-10T14:59:01.000Z')
  assert.deepEqual(calls.map(call => call.channel), ['webpush'])
  const afterFirst = (await new ReminderService({ database }).list(target.owner)).find(
    reminder => reminder.id === target.id,
  )
  assert.equal(afterFirst.status, 'PENDING')
  assert.equal(afterFirst.attempts, 1)
  assert.equal(afterFirst.nextAttemptAt, first.retryAt)

  const second = await delivery.deliver(target.id, { now: first.retryAt })
  assert.equal(second.status, 'fallback_delivered')
  assert.equal(second.deliveredChannel, 'email')
  assert.equal(second.reminder.status, 'FALLBACK_DELIVERED')
  assert.equal(second.reminder.attempts, 3)
  assert.equal(second.reminder.lastError, null)
  assert.deepEqual(calls.map(call => call.channel), ['webpush', 'webpush', 'email'])

  const { rows: logs } = await database.query(
    `SELECT channel, attempt_no, outcome, provider_message_id
     FROM reminder_deliveries WHERE reminder_id = $1 ORDER BY channel, attempt_no`,
    [target.id],
  )
  assert.deepEqual(logs, [
    { channel: 'email', attempt_no: 1, outcome: 'accepted', provider_message_id: 'mail-1' },
    { channel: 'webpush', attempt_no: 1, outcome: 'retryable_failure', provider_message_id: null },
    { channel: 'webpush', attempt_no: 2, outcome: 'retryable_failure', provider_message_id: null },
  ])
  const duplicate = await delivery.deliver(target.id, { now: '2027-02-10T15:05:00.000Z' })
  assert.equal(duplicate.status, 'fallback_delivered')
  assert.equal(calls.length, 3)
})

test('投递：所有通道都失败才进入 FAILED，保留可见错误且不再自动调用通道', async t => {
  const { database, reminders } = await activateAndScan(t, { channels: ['email'] })
  const target = reminders[0]
  assert.deepEqual(target.channels, ['email', 'in_app'])
  const { notifiers, calls } = createNotifiers({
    email: async () => {
      throw new ChannelError('email rejected', { retryable: false, statusCode: 422 })
    },
    in_app: async () => {
      throw new ChannelError('in_app store down', { retryable: false })
    },
  })
  const delivery = new DeliveryService({ database, notifiers, maxAttempts: 3 })
  const failed = await delivery.deliver(target.id, { now: target.triggerAt })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.reminder.status, 'FAILED')
  assert.match(failed.reminder.lastError, /in_app store down/)
  assert.equal(failed.reminder.nextAttemptAt, null)
  assert.deepEqual(calls.map(call => call.channel), ['email', 'in_app'])

  const { rows: logs } = await database.query(
    `SELECT channel, outcome, error FROM reminder_deliveries
     WHERE reminder_id = $1 ORDER BY attempted_at, channel`,
    [target.id],
  )
  assert.equal(logs.length, 2)
  assert.ok(logs.every(log => log.outcome === 'permanent_failure'))
  assert.equal((await delivery.deliver(target.id)).status, 'failed')
  assert.equal(calls.length, 2)
})

test('未配置 Web Push / 邮件时立即降级到应用内，已是 FALLBACK_DELIVERED 而非假装外部送达', async t => {
  const { database, reminders } = await activateAndScan(t)
  const { notifiers, calls } = createNotifiers({
    webpush: async () => {
      throw new ChannelError('webpush 通道未配置', { retryable: false })
    },
    email: async () => {
      throw new ChannelError('email 通道未配置', { retryable: false })
    },
  })
  const delivery = new DeliveryService({ database, notifiers, maxAttempts: 3 })
  const result = await delivery.deliver(reminders[0].id, { now: reminders[0].triggerAt })
  assert.equal(result.status, 'fallback_delivered')
  assert.equal(result.deliveredChannel, 'in_app')
  assert.equal(result.reminder.status, 'FALLBACK_DELIVERED')
  assert.deepEqual(calls.map(call => call.channel), ['webpush', 'email', 'in_app'])
})
