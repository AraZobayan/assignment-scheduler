import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { DelayedError } from 'bullmq'
import { openDatabase } from '../api/database.js'
import { DATABASE_BACKOFF_TYPE, OutboxRelay } from '../api/outbox/relay.js'
import { DeliveryService } from '../api/reminders/delivery.js'
import { ReminderService } from '../api/reminders/service.js'
import { PgScheduleRepository } from '../api/schedules/repository.js'
import { ScheduleService } from '../api/schedules/service.js'
import { createEventHandler, createRetryBackoff } from './processor.js'

const ACCEPT_NOW = '2027-02-08T00:05:00.000Z'
const SCAN_NOW = new Date('2027-02-08T00:05:00.000Z')
const LAST_TRIGGER = new Date('2027-02-10T14:59:00.000Z')

class FakeQueue {
  constructor() {
    this.jobs = new Map()
    this.addCalls = []
    this.failAdds = 0
    this.promoted = []
  }

  async add(name, data, options = {}) {
    this.addCalls.push({ name, data, options })
    if (this.failAdds > 0) {
      this.failAdds -= 1
      throw new Error('redis unavailable')
    }
    const id = options.jobId ?? randomUUID()
    if (this.jobs.has(id)) return this.jobs.get(id)
    const jobs = this.jobs
    const queue = this
    const job = {
      id,
      name,
      data,
      state: 'waiting',
      async getState() {
        return this.state
      },
      async remove() {
        jobs.delete(id)
      },
      async promote() {
        queue.promoted.push(id)
        this.state = 'waiting'
      },
    }
    jobs.set(id, job)
    return job
  }

  async getJob(id) {
    return this.jobs.get(id) ?? null
  }
}

function createNotifiers(sendImpl) {
  const calls = []
  const notifiers = new Map()
  for (const channel of ['webpush', 'email', 'in_app']) {
    notifiers.set(channel, {
      async send(reminder, context) {
        calls.push({ channel, reminderId: reminder.id, attempt: context.attempt })
        if (sendImpl) return sendImpl(channel, reminder, context)
        return { accepted: true, providerMessageId: `${channel}:${context.attempt}` }
      },
    })
  }
  return { notifiers, calls }
}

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

async function setupActive(t) {
  const database = await openDatabase()
  t.after(() => database.close())
  const owner = randomUUID()
  const scheduleService = new ScheduleService({
    repository: new PgScheduleRepository(database),
    now: () => new Date('2027-02-08T00:00:00.000Z'),
  })
  const input = makeInput()
  const draft = await scheduleService.generate(owner, input, { assignments: input.assignments })
  await scheduleService.accept(owner, draft.id, { version: 1, now: ACCEPT_NOW })
  return {
    database,
    owner,
    draft,
    reminderService: new ReminderService({ database }),
  }
}

test('Outbox 转发与幂等消费：先接受、后建提醒，重复 schedule.accepted/reminder.created 不重复', async t => {
  const { database, draft, reminderService } = await setupActive(t)
  const queue = new FakeQueue()
  const relay = new OutboxRelay({ database, queue, workerId: 'test-relay' })
  const { notifiers, calls } = createNotifiers()
  const delivery = new DeliveryService({ database, notifiers })
  let handlerNow = SCAN_NOW
  const handler = createEventHandler({
    reminderService,
    deliveryService: delivery,
    now: () => handlerNow,
  })

  const accepted = await relay.dispatchPending({ now: SCAN_NOW })
  assert.deepEqual(accepted, { claimed: 1, dispatched: 1, failed: 0 })
  assert.equal(queue.jobs.size, 1)
  const acceptedJob = [...queue.jobs.values()][0]
  assert.equal(acceptedJob.name, 'schedule.accepted')
  assert.equal(acceptedJob.data.scheduleId, draft.id)
  assert.equal((await relay.dispatchPending({ now: SCAN_NOW })).claimed, 0)

  assert.equal((await handler(acceptedJob)).created, 3)
  assert.equal((await handler(acceptedJob)).created, 0)
  assert.equal((await reminderService.list(acceptedJob.data.owner)).length, 3)

  // 到达 task_start 的触发时间才转发这一条；两条 deadline 仍在 Outbox 中等待。
  const due = await relay.dispatchPending({ now: new Date('2027-02-08T00:50:00.000Z') })
  assert.equal(due.dispatched, 1)
  const reminderJob = [...queue.jobs.values()].find(job => job.name === 'reminder.created')
  assert.ok(reminderJob)
  handlerNow = new Date('2027-02-08T00:50:00.000Z')
  const delivered = await handler(reminderJob)
  assert.equal(delivered.status, 'delivered')
  assert.equal(calls.length, 1)
  assert.equal((await handler(reminderJob)).status, 'delivered')
  assert.equal(calls.length, 1)

  const { rows } = await database.query(
    `SELECT COUNT(*)::int AS count FROM outbox WHERE event_type = 'reminder.created'`,
  )
  assert.equal(rows[0].count, 3)
})

test('Outbox 入队失败不置 dispatched_at，租约释放后下一次 tick 可重试', async t => {
  const { database } = await setupActive(t)
  const queue = new FakeQueue()
  queue.failAdds = 1
  const relay = new OutboxRelay({ database, queue, workerId: 'test-relay' })

  const first = await relay.dispatchPending({ now: SCAN_NOW })
  assert.deepEqual(first, { claimed: 1, dispatched: 0, failed: 1 })
  assert.equal(queue.jobs.size, 0)
  const failedRow = (
    await database.query(`SELECT * FROM outbox WHERE event_type = 'schedule.accepted'`)
  ).rows[0]
  assert.equal(failedRow.dispatched_at, null)
  assert.equal(failedRow.locked_at, null)
  assert.equal(failedRow.attempts, 1)
  assert.match(failedRow.last_error, /redis unavailable/)

  // 模拟 Worker 重启：新 relay 实例仍能读取并转发同一条事件。
  const restartedRelay = new OutboxRelay({
    database,
    queue,
    workerId: 'restarted-relay',
    now: () => SCAN_NOW,
  })
  const second = await restartedRelay.dispatchPending()
  assert.deepEqual(second, { claimed: 1, dispatched: 1, failed: 0 })
  assert.equal(queue.jobs.size, 1)
  const row = (
    await database.query(`SELECT * FROM outbox WHERE event_type = 'schedule.accepted'`)
  ).rows[0]
  assert.ok(row.dispatched_at)
  assert.equal(row.last_error, null)
})

test('重启恢复扫描：Redis 清空/任务失败后按 PENDING 业务状态补投，不重复生成提醒', async t => {
  const { database, owner, reminderService } = await setupActive(t)
  const queue = new FakeQueue()
  const relay = new OutboxRelay({ database, queue })
  const { notifiers, calls } = createNotifiers()
  const delivery = new DeliveryService({ database, notifiers })

  await reminderService.scan({ now: SCAN_NOW })
  const forwarded = await relay.dispatchPending({ now: LAST_TRIGGER })
  assert.equal(forwarded.claimed, 4)
  assert.equal(forwarded.dispatched, 4)
  const reminderJobsBefore = [...queue.jobs.values()].filter(job => job.name === 'reminder.created')
  assert.equal(reminderJobsBefore.length, 3)

  // 模拟 Redis 数据全部丢失：一个 job 还在但为 failed，其余 job 直接消失。
  reminderJobsBefore[0].state = 'failed'
  for (const job of reminderJobsBefore.slice(1)) queue.jobs.delete(job.id)
  for (const job of [...queue.jobs.values()]) {
    if (job.name === 'schedule.accepted') queue.jobs.delete(job.id)
  }

  // 用新实例模拟 Worker 进程重启；业务事实来自 reminders，而不是 Redis。
  const restartedReminderService = new ReminderService({ database })
  const restartedDelivery = new DeliveryService({ database, notifiers })
  const restartedRelay = new OutboxRelay({ database, queue, workerId: 'restarted' })
  const recovered = await restartedRelay.recoverDueDeliveries({ now: LAST_TRIGGER })
  assert.deepEqual(recovered, { candidates: 3, requeued: 3, failed: 0 })

  const handler = createEventHandler({
    reminderService: restartedReminderService,
    deliveryService: restartedDelivery,
    now: () => LAST_TRIGGER,
  })
  const pendingJobs = [...queue.jobs.values()].filter(job => job.name === 'reminder.created')
  assert.equal(pendingJobs.length, 3)
  for (const job of pendingJobs) {
    const result = await handler(job)
    assert.equal(result.status, 'delivered')
  }
  assert.equal(calls.length, 3)
  assert.equal(new Set(calls.map(call => call.reminderId)).size, 3)

  const reminders = await restartedReminderService.list(owner)
  assert.equal(reminders.length, 3)
  assert.ok(reminders.every(reminder => reminder.status === 'DELIVERED'))
  const { rows: outbox } = await database.query(
    `SELECT COUNT(*)::int AS count FROM outbox WHERE event_type = 'schedule.accepted'`,
  )
  assert.equal(outbox[0].count, 1)

  // 已投递后恢复扫描不再入队。
  assert.deepEqual(await restartedRelay.recoverDueDeliveries({ now: LAST_TRIGGER }), {
    candidates: 0,
    requeued: 0,
    failed: 0,
  })
})

test('事件处理器：可重试失败会抛出交给 BullMQ 重试，下一次成功后才置 DELIVERED', async t => {
  const { database, owner, reminderService } = await setupActive(t)
  await reminderService.scan({ now: SCAN_NOW })
  const queue = new FakeQueue()
  const relay = new OutboxRelay({ database, queue })
  await relay.dispatchPending({ now: new Date('2027-02-08T00:50:00.000Z') })
  const job = [...queue.jobs.values()].find(candidate => candidate.name === 'reminder.created')
  assert.ok(job)

  let shouldFail = true
  const { notifiers, calls } = createNotifiers(async channel => {
    if (channel === 'webpush' && shouldFail) throw new Error('temporary push outage')
    return { accepted: true, providerMessageId: 'ok-1' }
  })
  const delivery = new DeliveryService({
    database,
    notifiers,
    maxAttempts: 2,
    retryBaseMs: 60_000,
  })
  let handlerNow = new Date('2027-02-08T00:50:00.000Z')
  const handler = createEventHandler({
    reminderService,
    deliveryService: delivery,
    now: () => handlerNow,
  })

  let retryError
  await assert.rejects(
    () => handler(job),
    error => {
      retryError = error
      return (
        error.name === 'ReminderRetryableError' &&
        error.retryAt === '2027-02-08T00:51:00.000Z' &&
        error.retryAfterMs === 60_000
      )
    },
  )
  assert.equal(
    createRetryBackoff()(1, DATABASE_BACKOFF_TYPE, retryError),
    60_000,
    'BullMQ 应采用数据库 next_attempt_at 对应的 60 秒，而不是内置的约 1 秒退避',
  )
  const pending = (await reminderService.list(owner)).find(reminder => reminder.id === job.data.reminderId)
  assert.equal(pending.status, 'PENDING')
  assert.equal(pending.attempts, 1)

  shouldFail = false
  handlerNow = new Date('2027-02-08T00:51:00.000Z')
  const result = await handler(job)
  assert.equal(result.status, 'delivered')
  assert.equal(calls.length, 2)
  assert.equal((await reminderService.list(owner)).find(reminder => reminder.id === job.data.reminderId).status, 'DELIVERED')
})

test('免打扰顺延返回给 BullMQ 的 retryAfterMs 精确等于数据库 next_attempt_at 的间隔', async () => {
  const reminderId = randomUUID()
  const handler = createEventHandler({
    reminderService: { materializeSchedule: async () => ({ created: 0 }) },
    deliveryService: {
      deliver: async () => ({
        status: 'deferred',
        reminderId,
        retryAt: '2027-02-12T00:00:00.000Z',
        reason: 'quiet_hours',
      }),
    },
    now: () => new Date('2027-02-11T15:00:00.000Z'),
  })
  let deferredError
  await assert.rejects(
    () => handler({ name: 'reminder.created', data: { reminderId } }),
    error => {
      deferredError = error
      return error.name === 'ReminderRetryableError' && error.retryAfterMs === 32_400_000
    },
  )
  assert.equal(
    createRetryBackoff()(1, DATABASE_BACKOFF_TYPE, deferredError),
    32_400_000,
  )
})

test('设置更新保留延期提醒：同一 ID/Outbox 更新时间后，恢复扫描提升旧延迟 job 并只投递一次', async t => {
  const database = await openDatabase()
  t.after(() => database.close())
  let nowMs = Date.parse('2027-02-11T13:00:00.000Z')
  const owner = randomUUID()
  const scheduleService = new ScheduleService({
    repository: new PgScheduleRepository(database),
    now: () => new Date(nowMs),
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
    now: () => new Date(nowMs),
  })
  await reminderService.updateSettings(owner, {
    leadMinutes: [145],
    startLeadMinutes: null,
    quietHours: { start: '22:00', end: '08:00', timeZone: 'Asia/Shanghai' },
    channels: ['webpush'],
  })
  const [oldReminder] = await reminderService.list(owner)
  assert.equal(oldReminder.triggerAt, '2027-02-11T13:30:00.000Z')

  const queue = new FakeQueue()
  const relay = new OutboxRelay({ database, queue })
  await relay.dispatchPending({ now: new Date('2027-02-11T13:30:00.000Z') })
  const oldJob = [...queue.jobs.values()].find(job => job.name === 'reminder.created')
  assert.equal(oldJob.data.reminderId, oldReminder.id)
  const { notifiers, calls } = createNotifiers()
  const delivery = new DeliveryService({ database, notifiers })
  const handler = createEventHandler({
    reminderService,
    deliveryService: delivery,
    now: () => new Date(nowMs),
  })

  // 21:30 原定触发；23:00 才执行时被免打扰顺延到次日 08:00。
  nowMs = Date.parse('2027-02-11T15:00:00.000Z')
  await assert.rejects(
    () => handler(oldJob),
    error => error.name === 'ReminderRetryableError' && error.retryAfterMs === 32_400_000,
  )
  oldJob.state = 'delayed'
  assert.equal((await reminderService.list(owner))[0].nextAttemptAt, '2027-02-12T00:00:00.000Z')

  // 23:10 关闭免打扰：保留同一条 PENDING 与旧 Outbox，只把有效待投时间提前。
  nowMs = Date.parse('2027-02-11T15:10:00.000Z')
  await reminderService.updateSettings(owner, { quietHours: null })
  const [rebuilt] = await reminderService.list(owner)
  assert.equal(rebuilt.id, oldReminder.id)
  assert.equal(rebuilt.nextAttemptAt, '2027-02-11T13:30:00.000Z')
  const { rows: oldOutbox } = await database.query(
    `SELECT COUNT(*)::int AS count FROM outbox
     WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
    [oldReminder.id],
  )
  assert.equal(oldOutbox[0].count, 1)

  // 数据库已经到期，恢复扫描把同一个旧 BullMQ 延迟 job 提升，而不是新增第二个。
  const recovered = await relay.recoverDueDeliveries({ now: new Date(nowMs) })
  assert.deepEqual(recovered, { candidates: 1, requeued: 1, failed: 0 })
  assert.deepEqual(queue.promoted, [oldJob.id])
  assert.equal(oldJob.state, 'waiting')
  assert.equal((await handler(oldJob)).status, 'delivered')
  assert.equal(calls.length, 1)
  assert.equal((await handler(oldJob)).status, 'delivered')
  assert.equal(calls.length, 1)
  assert.equal((await reminderService.list(owner)).length, 1)
})

test('旧入队退避的 job 提前执行：数据库未到 next_attempt_at 不调用通道，改为精确 moveToDelayed', async t => {
  const { database, owner, reminderService } = await setupActive(t)
  await reminderService.scan({ now: SCAN_NOW })
  const [target] = await reminderService.list(owner)
  assert.ok(target)

  let shouldSucceed = false
  const { notifiers, calls } = createNotifiers(async () => {
    if (!shouldSucceed) throw new Error('HTTP 503')
    return { accepted: true, providerMessageId: 'push-ok' }
  })
  const delivery = new DeliveryService({
    database,
    notifiers,
    maxAttempts: 3,
    retryBaseMs: 60_000,
  })
  const first = await delivery.deliver(target.id, { now: target.triggerAt })
  assert.equal(first.status, 'retry')
  assert.equal(first.retryAt, '2027-02-08T00:51:00.000Z')
  assert.equal(calls.length, 1)

  const delayed = []
  const legacyJob = {
    id: `legacy-${target.id}`,
    name: 'reminder.created',
    data: { reminderId: target.id },
    // 这是升级前入队任务的实际旧退避配置：内置 exponential，约 1 秒后重试。
    opts: { attempts: 20, backoff: { type: 'exponential', delay: 1000 } },
    async moveToDelayed(timestamp, token) {
      delayed.push({ timestamp, token })
    },
  }
  let handlerNow = new Date('2027-02-08T00:50:01.000Z')
  const handler = createEventHandler({
    reminderService,
    deliveryService: delivery,
    now: () => handlerNow,
  })

  await assert.rejects(
    () => handler(legacyJob, 'legacy-worker-token'),
    error => error instanceof DelayedError,
  )
  assert.equal(calls.length, 1, '旧 job 提前执行时不能再次调用通知网关')
  assert.deepEqual(delayed, [
    { timestamp: Date.parse(first.retryAt), token: 'legacy-worker-token' },
  ])
  const pending = (
    await database.query('SELECT * FROM reminders WHERE id = $1', [target.id])
  ).rows[0]
  assert.equal(pending.status, 'PENDING')
  assert.equal(pending.attempts, 1)
  assert.equal(new Date(pending.next_attempt_at).toISOString(), first.retryAt)
  const logCount = (
    await database.query(
      'SELECT COUNT(*)::int AS count FROM reminder_deliveries WHERE reminder_id = $1',
      [target.id],
    )
  ).rows[0].count
  assert.equal(logCount, 1)

  shouldSucceed = true
  handlerNow = new Date(first.retryAt)
  assert.equal((await handler(legacyJob, 'legacy-worker-token')).status, 'delivered')
  assert.equal(calls.length, 2)
  assert.equal(delayed.length, 1, '到期后直接交付，不再延期')
})
