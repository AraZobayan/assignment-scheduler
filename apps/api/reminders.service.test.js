import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { openDatabase } from './database.js'
import { PgScheduleRepository } from './schedules/repository.js'
import { ScheduleService } from './schedules/service.js'
import {
  ChannelError,
  DeliveryService,
  createHttpNotifiers,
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

test('提醒设置：默认规则落库、部分更新跨实例持久化、规则变更增量替换提醒', async t => {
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
  const allReminders = await context.reminderService.list(context.owner)
  const pending = allReminders.filter(reminder => reminder.status === 'PENDING')
  // 旧 3 条因规则不再生效而保留为 SUPERSEDED 历史；新规则只多出 1 条顺延到 08:00 的 deadline。
  assert.equal(allReminders.length, 4)
  assert.equal(allReminders.filter(reminder => reminder.status === 'SUPERSEDED').length, 3)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].kind, 'deadline')
  assert.equal(pending[0].leadMinutes, 90)
  assert.equal(pending[0].triggerAt, '2027-02-11T00:00:00.000Z')
  assert.deepEqual(pending[0].channels, ['email', 'in_app'])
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

test('提醒去重：同一份作业进入两个不同周生效计划，相同截止提醒只生成和投递一次', async t => {
  const database = await openDatabase()
  t.after(() => database.close())
  const scheduleService = new ScheduleService({
    repository: new PgScheduleRepository(database),
    now: () => new Date('2027-02-08T00:00:00.000Z'),
  })
  const owner = randomUUID()
  const base = makeInput()
  const assignment = { ...base.assignments[0], dueAt: '2027-02-20T23:59' }
  const assignments = [assignment]
  const inputFor = (week, start, end) => ({
    ...base,
    week,
    assignments,
    tasks: [{ ...base.tasks[0], id: 't-shared', assignmentId: 'a1', estimateMin: 192 }],
    availability: [
      {
        id: `slot-${week}`,
        start,
        end,
        confidence: 'confirmed',
        source: 'self',
        kind: 'block',
      },
    ],
  })
  const first = await scheduleService.generate(
    owner,
    inputFor('2027-02-08', '2027-02-09T09:00', '2027-02-09T11:00'),
    { assignments },
  )
  assert.equal(first.summary.unscheduledMinutes, 96)
  await scheduleService.accept(owner, first.id, { version: 1, now: ACCEPT_NOW })
  const second = await scheduleService.generate(
    owner,
    inputFor('2027-02-15', '2027-02-16T09:00', '2027-02-16T11:00'),
    { assignments },
  )
  assert.equal(second.summary.scheduledMinutes, 96)
  assert.equal(second.summary.unscheduledMinutes, 0)
  await scheduleService.accept(owner, second.id, { version: 1, now: ACCEPT_NOW })
  const reminderService = new ReminderService({ database })
  await reminderService.scan({ now: new Date('2027-02-08T00:05:00.000Z') })
  await reminderService.scan({ now: new Date('2027-02-08T00:05:00.000Z') })

  const reminders = await reminderService.list(owner)
  const deadlines = reminders.filter(reminder => reminder.kind === 'deadline')
  const taskStarts = reminders.filter(reminder => reminder.kind === 'task_start')
  assert.equal(deadlines.length, 2, '两条提前量规则各一条，不因跨周排期复制')
  assert.deepEqual(deadlines.map(reminder => reminder.leadMinutes).sort((a, b) => b - a), [1440, 60])
  for (const leadMinutes of [1440, 60]) {
    const matching = deadlines.filter(reminder => reminder.leadMinutes === leadMinutes)
    assert.equal(matching.length, 1)
    assert.equal(matching[0].assignmentId, 'a1')
  }
  assert.equal(taskStarts.length, 2, '不同周的两个实际时间块各自提醒')
  assert.equal(new Set(taskStarts.map(reminder => reminder.scheduleId)).size, 2)
  assert.equal((await reminderService.materializeSchedule(second.id, new Date('2027-02-08T00:05:00.000Z'))).created, 0)

  const { notifiers, calls } = createNotifiers()
  const delivery = new DeliveryService({ database, notifiers })
  for (const reminder of deadlines) {
    const result = await delivery.deliver(reminder.id, { now: reminder.triggerAt })
    assert.equal(result.status, 'delivered')
  }
  assert.equal(calls.length, 2, '两条截止规则各成功投递一次')
  assert.equal(new Set(calls.map(call => call.reminderId)).size, 2)
})

test('免打扰在真正投递时生效：21:30 的提醒延迟到 23:00 执行仍顺延至次日 08:00', async t => {
  const database = await openDatabase()
  t.after(() => database.close())
  const scheduleService = new ScheduleService({
    repository: new PgScheduleRepository(database),
    now: () => new Date('2027-02-11T13:00:00.000Z'),
  })
  const owner = randomUUID()
  const input = makeInput()
  input.now = '2027-02-11T21:00'
  input.assignments[0].dueAt = '2027-02-11T21:30'
  input.tasks[0] = { ...input.tasks[0], estimateMin: 5 }
  input.availability = [
    {
      id: 'late-evening',
      start: '2027-02-11T21:10',
      end: '2027-02-11T21:25',
      confidence: 'confirmed',
      source: 'self',
      kind: 'block',
    },
  ]
  const draft = await scheduleService.generate(owner, input, {
    assignments: input.assignments,
  })
  await scheduleService.accept(owner, draft.id, { version: 1, now: '2027-02-11T13:00:00.000Z' })
  const reminderService = new ReminderService({
    database,
    now: () => new Date('2027-02-11T13:00:00.000Z'),
  })
  await reminderService.updateSettings(owner, {
    leadMinutes: [0],
    startLeadMinutes: null,
    quietHours: { start: '22:00', end: '08:00', timeZone: 'Asia/Shanghai' },
    channels: ['webpush'],
  })
  const reminders = await reminderService.list(owner)
  assert.equal(reminders.length, 1)
  assert.equal(reminders[0].triggerAt, '2027-02-11T13:30:00.000Z')
  assert.equal(reminders[0].status, 'PENDING')

  const { notifiers, calls } = createNotifiers()
  const delivery = new DeliveryService({ database, notifiers })
  const deferred = await delivery.deliver(reminders[0].id, { now: '2027-02-11T15:00:00.000Z' })
  assert.equal(deferred.status, 'deferred')
  assert.equal(deferred.reason, 'quiet_hours')
  assert.equal(deferred.retryAt, '2027-02-12T00:00:00.000Z')
  assert.equal(deferred.reminder.status, 'PENDING')
  assert.equal(deferred.reminder.nextAttemptAt, deferred.retryAt)
  assert.equal(deferred.reminder.attempts, 0)
  assert.equal(calls.length, 0)

  const delivered = await delivery.deliver(reminders[0].id, { now: deferred.retryAt })
  assert.equal(delivered.status, 'delivered')
  assert.equal(delivered.deliveredChannel, 'webpush')
  assert.equal(calls.length, 1)
})

test('通知网关脱敏：只发送白名单展示字段，不包含 owner 或排期内部标识', async t => {
  const { database, owner, reminders } = await activateAndScan(t)
  const target = reminders[0]
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body), headers: init.headers })
    return Response.json({ id: 'gateway-message-1' })
  }
  const notifiers = createHttpNotifiers({
    env: { REMINDER_WEBPUSH_URL: 'https://notify.invalid/webpush' },
    fetchImpl,
  })
  const delivery = new DeliveryService({ database, notifiers })
  const result = await delivery.deliver(target.id, { now: target.triggerAt })
  assert.equal(result.status, 'delivered')
  assert.equal(requests.length, 1)
  const body = requests[0].body
  assert.equal(body.reminder.owner, undefined)
  assert.equal(body.owner, undefined)
  assert.equal(body.reminder.scheduleId, undefined)
  assert.equal(JSON.stringify(body).includes(owner), false)
  assert.deepEqual(
    Object.keys(body.reminder).sort(),
    [
      'assignmentId',
      'course',
      'id',
      'itemId',
      'kind',
      'leadMinutes',
      'referenceAt',
      'taskId',
      'title',
      'triggerAt',
    ],
  )
  assert.equal(requests[0].headers['idempotency-key'], `${target.id}:webpush`)
})

async function setupDeferredDeadline(t) {
  const database = await openDatabase()
  t.after(() => database.close())
  let clockMs = Date.parse('2027-02-11T13:00:00.000Z')
  const owner = randomUUID()
  const scheduleService = new ScheduleService({
    repository: new PgScheduleRepository(database),
    now: () => new Date(clockMs),
  })
  const input = makeInput()
  input.now = '2027-02-11T21:00'
  input.assignments[0].dueAt = '2027-02-11T23:55'
  input.tasks[0] = { ...input.tasks[0], estimateMin: 5 }
  input.availability = [
    {
      id: 'before-deadline',
      start: '2027-02-11T21:10',
      end: '2027-02-11T21:25',
      confidence: 'confirmed',
      source: 'self',
      kind: 'block',
    },
  ]
  const draft = await scheduleService.generate(owner, input, {
    assignments: input.assignments,
  })
  await scheduleService.accept(owner, draft.id, { version: 1 })
  const reminderService = new ReminderService({
    database,
    now: () => new Date(clockMs),
  })
  await reminderService.updateSettings(owner, {
    leadMinutes: [145],
    startLeadMinutes: null,
    quietHours: { start: '22:00', end: '08:00', timeZone: 'Asia/Shanghai' },
    channels: ['webpush'],
  })
  const before = await reminderService.list(owner)
  assert.equal(before.length, 1)
  assert.equal(before[0].triggerAt, '2027-02-11T13:30:00.000Z')
  const { notifiers, calls } = createNotifiers()
  const delivery = new DeliveryService({ database, notifiers })
  const deferred = await delivery.deliver(before[0].id, {
    now: '2027-02-11T15:00:00.000Z',
  })
  assert.equal(deferred.status, 'deferred')
  assert.equal(deferred.retryAt, '2027-02-12T00:00:00.000Z')
  assert.equal(calls.length, 0)
  return {
    database,
    owner,
    reminderService,
    delivery,
    calls,
    before: before[0],
    setNow: value => {
      clockMs = Date.parse(value)
    },
  }
}

test('延期提醒增量更新：关闭免打扰保留同一提醒 ID/Outbox，只把有效待投时间提前', async t => {
  const context = await setupDeferredDeadline(t)
  context.setNow('2027-02-11T15:10:00.000Z')
  const updated = await context.reminderService.updateSettings(context.owner, {
    quietHours: null,
  })
  assert.equal(updated.quietHours, null)
  const reminders = await context.reminderService.list(context.owner)
  assert.equal(reminders.length, 1)
  assert.equal(reminders[0].id, context.before.id)
  assert.equal(reminders[0].triggerAt, '2027-02-11T13:30:00.000Z')
  assert.equal(
    reminders[0].nextAttemptAt,
    '2027-02-11T13:30:00.000Z',
    '重建后的有效待投时间是原定触发时刻，不再保留旧规则的次日 08:00',
  )
  assert.equal(reminders[0].status, 'PENDING')
  const { rows: oldOutbox } = await context.database.query(
    `SELECT event_key, dispatched_at, available_at FROM outbox
     WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
    [context.before.id],
  )
  assert.equal(oldOutbox.length, 1)
  assert.equal(oldOutbox[0].event_key, `reminder.created:${context.before.id}`)

  const delivered = await context.delivery.deliver(reminders[0].id, {
    now: '2027-02-11T15:10:00.000Z',
  })
  assert.equal(delivered.status, 'delivered')
  assert.equal(context.calls.length, 1)
})

test('延期提醒增量更新：修改提前量/通道停用旧行并保留历史，新规则只生成一条 PENDING', async t => {
  const context = await setupDeferredDeadline(t)
  context.setNow('2027-02-11T15:10:00.000Z')
  await context.reminderService.updateSettings(context.owner, {
    quietHours: null,
    leadMinutes: [10],
    channels: ['email'],
  })
  const reminders = await context.reminderService.list(context.owner)
  const pending = reminders.filter(reminder => reminder.status === 'PENDING')
  const old = reminders.find(reminder => reminder.id === context.before.id)
  assert.equal(reminders.length, 2)
  assert.equal(pending.length, 1)
  assert.notEqual(pending[0].id, context.before.id)
  assert.equal(old.status, 'SUPERSEDED')
  assert.equal(pending[0].leadMinutes, 10)
  assert.deepEqual(pending[0].channels, ['email', 'in_app'])
  assert.equal(pending[0].triggerAt, '2027-02-11T15:45:00.000Z')
  assert.equal(pending[0].nextAttemptAt, pending[0].triggerAt)

  const { rows: oldOutbox } = await context.database.query(
    `SELECT COUNT(*)::int AS count FROM outbox
     WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
    [context.before.id],
  )
  assert.equal(oldOutbox[0].count, 0)
  const delivered = await context.delivery.deliver(pending[0].id, {
    now: pending[0].triggerAt,
  })
  assert.equal(delivered.status, 'delivered')
  assert.equal(delivered.deliveredChannel, 'email')
  assert.equal(context.calls.length, 1)
  assert.equal(context.calls[0].channel, 'email')
})

test('设置更新不打断在途提醒：修改任务开始提前量时，投递中的截止提醒不被删除且只成功一次', async t => {
  const { database, owner, reminders } = await activateAndScan(t)
  const target = reminders.find(
    reminder => reminder.kind === 'deadline' && reminder.leadMinutes === 60,
  )
  const oldTaskStart = reminders.find(reminder => reminder.kind === 'task_start')
  assert.ok(target)
  assert.ok(oldTaskStart)

  let releaseSend
  const sendGate = new Promise(resolve => {
    releaseSend = resolve
  })
  let signalEntered
  const sendEntered = new Promise(resolve => {
    signalEntered = resolve
  })
  const { notifiers, calls } = createNotifiers({
    webpush: async reminder => {
      if (reminder.id === target.id) {
        signalEntered()
        await sendGate
      }
      return { accepted: true, providerMessageId: 'push-ok' }
    },
  })
  const delivery = new DeliveryService({ database, notifiers })
  const pendingDelivery = delivery.deliver(target.id, { now: target.triggerAt })
  await sendEntered

  const before = (
    await database.query('SELECT * FROM reminders WHERE id = $1', [target.id])
  ).rows[0]
  assert.equal(before.status, 'PENDING')
  assert.ok(new Date(before.lease_until).getTime() > Date.parse(target.triggerAt))

  const updateNow = Date.parse('2027-02-08T00:10:00.000Z')
  const settingsService = new ReminderService({
    database,
    now: () => new Date(updateNow),
  })
  await settingsService.updateSettings(owner, { startLeadMinutes: 20 })

  const during = await new ReminderService({ database }).list(owner)
  const sameDeadline = during.find(reminder => reminder.id === target.id)
  assert.ok(sameDeadline, '正在投递的截止提醒必须保留原记录')
  assert.equal(sameDeadline.status, 'PENDING')
  assert.ok(sameDeadline.nextAttemptAt)
  const matchingDeadlines = during.filter(
    reminder =>
      reminder.kind === 'deadline' &&
      reminder.assignmentId === target.assignmentId &&
      reminder.leadMinutes === 60 &&
      reminder.status !== 'MUTED' &&
      reminder.status !== 'SUPERSEDED',
  )
  assert.equal(matchingDeadlines.length, 1)
  assert.equal(matchingDeadlines[0].id, target.id)

  const oldTaskAfter = during.find(reminder => reminder.id === oldTaskStart.id)
  assert.equal(oldTaskAfter.status, 'SUPERSEDED')
  const newTaskStarts = during.filter(
    reminder => reminder.kind === 'task_start' && reminder.status === 'PENDING',
  )
  assert.ok(newTaskStarts.length > 0)
  assert.ok(newTaskStarts.every(reminder => reminder.leadMinutes === 20))
  const { rows: outbox } = await database.query(
    `SELECT COUNT(*)::int AS count FROM outbox
     WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
    [target.id],
  )
  assert.equal(outbox[0].count, 1)

  releaseSend()
  const delivered = await pendingDelivery
  assert.equal(delivered.status, 'delivered')
  assert.equal(calls.length, 1)
  const after = (await new ReminderService({ database }).list(owner)).find(
    reminder => reminder.id === target.id,
  )
  assert.equal(after.status, 'DELIVERED')
  assert.equal(after.attempts, 1)
  const { rows: logs } = await database.query(
    `SELECT COUNT(*)::int AS count FROM reminder_deliveries
     WHERE reminder_id = $1 AND outcome = 'accepted'`,
    [target.id],
  )
  assert.equal(logs[0].count, 1)
})

test('设置增量对账：只改任务开始提前量时，截止提醒保留原 ID、失败日志、attempts 与重试时间', async t => {
  const { database, owner, reminders } = await activateAndScan(t)
  const target = reminders.find(
    reminder => reminder.kind === 'deadline' && reminder.leadMinutes === 60,
  )
  assert.ok(target)

  let shouldFail = true
  const { notifiers, calls } = createNotifiers({
    webpush: async reminder => {
      if (reminder.id === target.id && shouldFail) throw new Error('temporary HTTP 503')
      return { accepted: true, providerMessageId: 'push-ok' }
    },
  })
  const delivery = new DeliveryService({
    database,
    notifiers,
    retryBaseMs: 60_000,
  })
  const first = await delivery.deliver(target.id, { now: target.triggerAt })
  assert.equal(first.status, 'retry')
  assert.equal(calls.length, 1)
  const before = (
    await database.query('SELECT * FROM reminders WHERE id = $1', [target.id])
  ).rows[0]
  assert.equal(before.attempts, 1)
  assert.ok(before.next_attempt_at)
  const beforeLogs = (
    await database.query(
      'SELECT COUNT(*)::int AS count FROM reminder_deliveries WHERE reminder_id = $1',
      [target.id],
    )
  ).rows[0].count
  assert.equal(beforeLogs, 1)

  const settingsService = new ReminderService({
    database,
    now: () => new Date('2027-02-08T00:10:00.000Z'),
  })
  await settingsService.updateSettings(owner, { startLeadMinutes: 20 })

  const afterRow = (
    await database.query('SELECT * FROM reminders WHERE id = $1', [target.id])
  ).rows[0]
  assert.ok(afterRow, '原截止提醒 ID 必须保留')
  assert.equal(afterRow.status, 'PENDING')
  assert.equal(afterRow.attempts, 1)
  assert.equal(afterRow.next_attempt_at.getTime(), before.next_attempt_at.getTime())
  assert.equal(afterRow.last_error, before.last_error)
  const afterLogs = (
    await database.query(
      'SELECT COUNT(*)::int AS count FROM reminder_deliveries WHERE reminder_id = $1',
      [target.id],
    )
  ).rows[0].count
  assert.equal(afterLogs, 1)

  const remindersAfter = await new ReminderService({ database }).list(owner)
  assert.equal(
    remindersAfter.filter(
      reminder =>
        reminder.kind === 'deadline' &&
        reminder.assignmentId === target.assignmentId &&
        reminder.leadMinutes === 60 &&
        reminder.status !== 'MUTED' &&
        reminder.status !== 'SUPERSEDED',
    ).length,
    1,
  )
  const { rows: outbox } = await database.query(
    `SELECT COUNT(*)::int AS count FROM outbox
     WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
    [target.id],
  )
  assert.equal(outbox[0].count, 1)

  shouldFail = false
  const delivered = await delivery.deliver(target.id, {
    now: before.next_attempt_at.toISOString(),
  })
  assert.equal(delivered.status, 'delivered')
  assert.equal(delivered.reminder.attempts, 2)
  assert.equal(calls.length, 2)
  const { rows: outcomes } = await database.query(
    `SELECT outcome, COUNT(*)::int AS count FROM reminder_deliveries
     WHERE reminder_id = $1 GROUP BY outcome ORDER BY outcome`,
    [target.id],
  )
  assert.deepEqual(outcomes, [
    { outcome: 'accepted', count: 1 },
    { outcome: 'retryable_failure', count: 1 },
  ])
})

test('规则关闭后重新启用：SUPERSEDED 提醒恢复为 PENDING 并重建 Outbox，主动静音的 MUTED 不恢复', async t => {
  const { database, owner, reminders } = await activateAndScan(t)
  const original24 = reminders.find(
    reminder => reminder.kind === 'deadline' && reminder.leadMinutes === 1440,
  )
  const originalTaskStart = reminders.find(reminder => reminder.kind === 'task_start')
  assert.ok(original24)
  assert.ok(originalTaskStart)
  const updateNow = new Date('2027-02-08T00:10:00.000Z')
  const settingsService = new ReminderService({
    database,
    now: () => updateNow,
  })

  // 24h → 1h：24h 提醒是规则停用（SUPERSEDED），不是用户静音。
  await settingsService.updateSettings(owner, { leadMinutes: [60] })
  let list = await settingsService.list(owner)
  let retired24 = list.find(reminder => reminder.id === original24.id)
  assert.equal(retired24.status, 'SUPERSEDED')
  const outboxCount = async reminderId =>
    (
      await database.query(
        `SELECT COUNT(*)::int AS count FROM outbox
         WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
        [reminderId],
      )
    ).rows[0].count
  assert.equal(await outboxCount(original24.id), 0)

  // 1h → 24h：恢复原 reminder 记录和可投递 Outbox。
  await settingsService.updateSettings(owner, { leadMinutes: [1440] })
  list = await settingsService.list(owner)
  const revived24 = list.find(reminder => reminder.id === original24.id)
  assert.equal(revived24.status, 'PENDING')
  assert.equal(revived24.leadMinutes, 1440)
  assert.equal(await outboxCount(original24.id), 1)
  assert.equal(
    list.filter(
      reminder =>
        reminder.kind === 'deadline' &&
        reminder.leadMinutes === 1440 &&
        reminder.status === 'PENDING',
    ).length,
    1,
  )

  // 任务开始提醒同样可关闭后重新启用，并保留原 reminder ID。
  await settingsService.updateSettings(owner, { startLeadMinutes: null })
  list = await settingsService.list(owner)
  assert.equal(list.find(reminder => reminder.id === originalTaskStart.id).status, 'SUPERSEDED')
  assert.equal(await outboxCount(originalTaskStart.id), 0)
  await settingsService.updateSettings(owner, { startLeadMinutes: 10 })
  list = await settingsService.list(owner)
  const revivedTask = list.find(reminder => reminder.id === originalTaskStart.id)
  assert.equal(revivedTask.status, 'PENDING')
  assert.equal(revivedTask.leadMinutes, 10)
  assert.equal(await outboxCount(originalTaskStart.id), 1)
  assert.equal((await settingsService.scan({ now: updateNow })).created, 0)

  // 用户主动静音仍是 MUTED；规则关闭再开启不能把用户静音覆盖回 PENDING。
  await settingsService.mute(owner, revived24.id)
  await settingsService.updateSettings(owner, { leadMinutes: [60] })
  await settingsService.updateSettings(owner, { leadMinutes: [1440] })
  list = await settingsService.list(owner)
  assert.equal(list.find(reminder => reminder.id === original24.id).status, 'MUTED')
  assert.equal(
    list.filter(
      reminder =>
        reminder.kind === 'deadline' &&
        reminder.leadMinutes === 1440 &&
        reminder.status === 'PENDING',
    ).length,
    0,
  )
  assert.equal((await settingsService.scan({ now: updateNow })).created, 0)
})

test('投递失败后应用最新通道：Web Push 在途时改为仅 Email，下一次重试使用 Email 并成功', async t => {
  const { database, owner, reminders } = await activateAndScan(t)
  const target = reminders.find(
    reminder => reminder.kind === 'deadline' && reminder.leadMinutes === 60,
  )
  assert.ok(target)
  let releaseSend
  const sendGate = new Promise(resolve => {
    releaseSend = resolve
  })
  let signalEntered
  const sendEntered = new Promise(resolve => {
    signalEntered = resolve
  })
  const { notifiers, calls } = createNotifiers({
    webpush: async reminder => {
      if (reminder.id === target.id) {
        signalEntered()
        await sendGate
        throw new Error('webpush failed after policy changed')
      }
      return { accepted: true, providerMessageId: 'push-ok' }
    },
  })
  const delivery = new DeliveryService({
    database,
    notifiers,
    maxAttempts: 3,
    retryBaseMs: 60_000,
  })
  const firstPromise = delivery.deliver(target.id, { now: target.triggerAt })
  await sendEntered

  const settingsService = new ReminderService({
    database,
    now: () => new Date(Date.parse(target.triggerAt) + 1000),
  })
  await settingsService.updateSettings(owner, { channels: ['email'] })
  const during = (
    await database.query('SELECT * FROM reminders WHERE id = $1', [target.id])
  ).rows[0]
  assert.equal(during.status, 'PENDING')
  assert.equal(during.channel, 'email')
  assert.deepEqual(during.channels, ['email', 'in_app'])

  releaseSend()
  const first = await firstPromise
  assert.equal(first.status, 'retry')
  assert.equal(first.channel, 'webpush')
  assert.equal(first.retryAt, '2027-02-10T15:00:00.000Z')
  assert.deepEqual(calls.map(call => call.channel), ['webpush'])

  const afterFailure = (await settingsService.list(owner)).find(
    reminder => reminder.id === target.id,
  )
  assert.equal(afterFailure.status, 'PENDING')
  assert.equal(afterFailure.attempts, 1)
  assert.deepEqual(afterFailure.channels, ['email', 'in_app'])
  assert.equal(afterFailure.retryAt, first.retryAt)
  assert.equal(afterFailure.nextAttemptAt, first.retryAt)

  const early = await delivery.deliver(target.id, {
    now: new Date(Date.parse(target.triggerAt) + 2000).toISOString(),
  })
  assert.equal(early.status, 'deferred')
  assert.equal(early.reason, 'retry_not_due')
  assert.equal(calls.length, 1)

  const second = await delivery.deliver(target.id, { now: first.retryAt })
  assert.equal(second.status, 'delivered')
  assert.equal(second.deliveredChannel, 'email')
  assert.deepEqual(calls.map(call => call.channel), ['webpush', 'email'])
})

test('失败重试遇到免打扰后：关闭免打扰立即清除 quiet_until 并按 retry_at 重新到期', async t => {
  const database = await openDatabase()
  t.after(() => database.close())
  const owner = randomUUID()
  const scheduleService = new ScheduleService({
    repository: new PgScheduleRepository(database),
    now: () => new Date('2027-02-08T00:00:00.000Z'),
  })
  const input = makeInput()
  input.assignments[0].dueAt = '2027-02-11T23:59'
  const draft = await scheduleService.generate(owner, input, {
    assignments: input.assignments,
  })
  await scheduleService.accept(owner, draft.id, { version: 1 })
  let clockMs = Date.parse('2027-02-11T13:00:00.000Z')
  const reminderService = new ReminderService({
    database,
    now: () => new Date(clockMs),
  })
  await reminderService.updateSettings(owner, {
    leadMinutes: [120],
    startLeadMinutes: null,
    quietHours: { start: '22:00', end: '08:00', timeZone: 'Asia/Shanghai' },
    channels: ['webpush'],
  })
  const [reminder] = await reminderService.list(owner)
  assert.equal(reminder.triggerAt, '2027-02-11T13:59:00.000Z')

  let shouldSucceed = false
  const { notifiers, calls } = createNotifiers({
    webpush: async () => {
      if (!shouldSucceed) throw new Error('first attempt HTTP 503')
      return { accepted: true, providerMessageId: 'push-ok' }
    },
  })
  const delivery = new DeliveryService({
    database,
    notifiers,
    maxAttempts: 3,
    retryBaseMs: 60_000,
  })
  const first = await delivery.deliver(reminder.id, { now: reminder.triggerAt })
  assert.equal(first.status, 'retry')
  assert.equal(first.retryAt, '2027-02-11T14:00:00.000Z')
  assert.equal(calls.length, 1)

  const deferred = await delivery.deliver(reminder.id, {
    now: '2027-02-11T14:00:00.000Z',
  })
  assert.equal(deferred.status, 'deferred')
  assert.equal(deferred.reason, 'quiet_hours')
  assert.equal(deferred.retryAt, '2027-02-12T00:00:00.000Z')
  assert.equal(calls.length, 1)
  const deferredRow = (
    await database.query('SELECT * FROM reminders WHERE id = $1', [reminder.id])
  ).rows[0]
  assert.equal(deferredRow.attempts, 1)
  assert.equal(new Date(deferredRow.retry_at).toISOString(), '2027-02-11T14:00:00.000Z')
  assert.equal(new Date(deferredRow.quiet_until).toISOString(), '2027-02-12T00:00:00.000Z')
  assert.equal(new Date(deferredRow.next_attempt_at).toISOString(), '2027-02-12T00:00:00.000Z')

  clockMs = Date.parse('2027-02-11T14:05:00.000Z')
  await reminderService.updateSettings(owner, { quietHours: null })
  const [afterUpdate] = await reminderService.list(owner)
  assert.equal(afterUpdate.status, 'PENDING')
  assert.equal(afterUpdate.attempts, 1)
  assert.equal(afterUpdate.retryAt, '2027-02-11T14:00:00.000Z')
  assert.equal(afterUpdate.quietUntil, null)
  assert.equal(afterUpdate.nextAttemptAt, '2027-02-11T14:05:00.000Z')

  shouldSucceed = true
  const delivered = await delivery.deliver(reminder.id, {
    now: '2027-02-11T14:05:00.000Z',
  })
  assert.equal(delivered.status, 'delivered')
  assert.equal(calls.length, 2)
})

test('关闭在途任务提醒后，失败只记一次，旧任务不能重试或降级', async t => {
  const { database, owner, reminderService, reminders } = await activateAndScan(t)
  const task = reminders.find(r => r.kind === 'task_start')
  reminderService.now = () => new Date(task.triggerAt)
  const { calls, notifiers } = createNotifiers({
    async webpush() {
      await reminderService.updateSettings(owner, { startLeadMinutes: null })
      throw new Error('503')
    },
  })
  const delivery = new DeliveryService({ database, notifiers })
  const result = await delivery.deliver(task.id, { now: task.triggerAt })
  assert.equal(result.status, 'superseded')
  assert.equal(result.reminder.attempts, 1)
  assert.equal((await delivery.deliver(task.id, { now: task.referenceAt })).status, 'superseded')
  assert.equal(calls.length, 1)
  const events = await database.query('SELECT id FROM outbox WHERE aggregate_id = $1', [task.id])
  assert.equal(events.rows.length, 0)
  const logs = await database.query('SELECT outcome FROM reminder_deliveries WHERE reminder_id = $1', [task.id])
  assert.deepEqual(logs.rows, [{ outcome: 'retryable_failure' }])
})

test('已选择备用邮件后改为仅站内，下一次发送重新读取策略', async t => {
  const { database, owner, reminderService, reminders } = await activateAndScan(t)
  const target = reminders.find(r => r.kind === 'deadline')
  reminderService.now = () => new Date(target.triggerAt)
  const { calls, notifiers } = createNotifiers({
    async webpush() { throw new ChannelError('410', { retryable: false }) },
  })
  class SwitchBeforeFallback extends DeliveryService {
    async recordFailure(...args) {
      const result = await super.recordFailure(...args)
      await reminderService.updateSettings(owner, { channels: ['in_app'] })
      return result
    }
  }
  const delivery = new SwitchBeforeFallback({ database, notifiers })
  const result = await delivery.deliver(target.id, { now: target.triggerAt })
  assert.equal(result.deliveredChannel, 'in_app')
  assert.deepEqual(calls.map(call => call.channel), ['webpush', 'in_app'])
})
