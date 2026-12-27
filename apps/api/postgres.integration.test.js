import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { openDatabase } from './database.js'
import { ReminderService } from './reminders/service.js'
import { PgScheduleRepository } from './schedules/repository.js'
import { ScheduleError } from './schedules/scheduler.js'
import { ScheduleService } from './schedules/service.js'
import { cloneSampleInput } from './schedules/sample.js'

const databaseUrl = process.env.TEST_DATABASE_URL

async function cleanupOwner(database, owner) {
  await database.query(
    `DELETE FROM outbox WHERE aggregate_type = 'reminder'
       AND aggregate_id IN (SELECT id FROM reminders WHERE owner_id = $1)`,
    [owner],
  )
  const { rows: schedules } = await database.query(
    'SELECT id FROM schedules WHERE owner_id = $1',
    [owner],
  )
  for (const schedule of schedules) {
    await database.query(
      `DELETE FROM outbox WHERE aggregate_type = 'schedule' AND aggregate_id = $1`,
      [schedule.id],
    )
  }
  await database.query('DELETE FROM schedules WHERE owner_id = $1', [owner])
  await database.query('DELETE FROM reminder_settings WHERE owner_id = $1', [owner])
}

test(
  'PostgreSQL 16 并发接受：20 个同版本请求恰好 1 个成功，其余 409，ACTIVE 与唯一 Outbox 一致',
  { skip: !databaseUrl && '设置 TEST_DATABASE_URL 后运行真实 PostgreSQL 集成测试' },
  async t => {
    const database = await openDatabase({ databaseUrl })
    const owner = randomUUID()
    t.after(async () => {
      // 仅清理本测试随机 owner 的数据，不触碰开发数据库中的其他记录。
      await cleanupOwner(database, owner)
      await database.close()
    })

    const repository = new PgScheduleRepository(database)
    const service = new ScheduleService({
      repository,
      now: () => new Date('2027-02-08T00:00:00.000Z'),
    })
    const input = cloneSampleInput()
    const assignments = input.assignments.map(assignment => ({
      ...assignment,
      status: 'confirmed',
    }))
    const draft = await service.generate(owner, input, { assignments })

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        service.accept(owner, draft.id, {
          version: 1,
          now: '2027-02-08T01:00:00.000Z',
        }),
      ),
    )
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
    const rejected = results.filter(result => result.status === 'rejected')
    assert.equal(rejected.length, 19)
    for (const result of rejected) {
      assert.ok(result.reason instanceof ScheduleError)
      assert.equal(result.reason.statusCode, 409)
      assert.equal(result.reason.code, 'SCHEDULE_ALREADY_ACCEPTED')
    }
    const record = await repository.get(draft.id)
    assert.equal(record.status, 'ACTIVE')
    assert.equal(record.version, 1)
    assert.ok(record.acceptedAt)
    const { rows } = await database.query(
      `SELECT COUNT(*)::int AS count FROM outbox
       WHERE aggregate_type = 'schedule' AND aggregate_id = $1 AND event_type = 'schedule.accepted'`,
      [draft.id],
    )
    assert.equal(rows[0].count, 1)
    const { rows: version } = await database.query(
      'SELECT version() AS version',
    )
    assert.match(version[0].version, /PostgreSQL 16/)
  },
)

test(
  'PostgreSQL 16 并发：定时扫描已读取旧规则时，设置更新会等待同一 settings 行锁，不能出现 Web Push + Email 双提醒',
  { skip: !databaseUrl && '设置 TEST_DATABASE_URL 后运行真实 PostgreSQL 集成测试' },
  async t => {
    const database = await openDatabase({ databaseUrl })
    const owner = randomUUID()
    t.after(async () => {
      await cleanupOwner(database, owner)
      await database.close()
    })
    const scheduleService = new ScheduleService({
      repository: new PgScheduleRepository(database),
      now: () => new Date('2027-02-08T00:00:00.000Z'),
    })
    const input = cloneSampleInput()
    const assignments = input.assignments.map(assignment => ({
      ...assignment,
      status: 'confirmed',
    }))
    const draft = await scheduleService.generate(owner, input, { assignments })
    await scheduleService.accept(owner, draft.id, {
      version: 1,
      now: '2027-02-08T00:00:00.000Z',
    })

    const reminderService = new ReminderService({
      database,
      now: () => new Date('2027-02-08T00:05:00.000Z'),
    })
    const originalInsert = reminderService.insertPlanned.bind(reminderService)
    let signalEntered
    const entered = new Promise(resolve => {
      signalEntered = resolve
    })
    let releaseScan
    const scanGate = new Promise(resolve => {
      releaseScan = resolve
    })
    reminderService.insertPlanned = async (tx, candidates, createdAt) => {
      // scan 已读取 settings 并据旧 Web Push 规则算出 candidates，但在写库前暂停。
      // 新代码在读取 settings 时已经持有 FOR UPDATE 行锁，更新事务必须等待。
      signalEntered()
      await scanGate
      return originalInsert(tx, candidates, createdAt)
    }

    const scanPromise = reminderService.scan({
      now: new Date('2027-02-08T00:05:00.000Z'),
    })
    await entered
    let updateSettled = false
    const updatePromise = new ReminderService({
      database,
      now: () => new Date('2027-02-08T00:10:00.000Z'),
    })
      .updateSettings(owner, {
        leadMinutes: [60],
        startLeadMinutes: null,
        channels: ['email'],
      })
      .then(result => {
        updateSettled = true
        return result
      })
    await new Promise(resolve => setTimeout(resolve, 250))
    const blockedWhileScanHeld = !updateSettled
    releaseScan()
    await Promise.all([scanPromise, updatePromise])
    assert.equal(
      blockedWhileScanHeld,
      true,
      '设置更新必须等待已读取旧规则的扫描事务释放 settings 行锁',
    )

    const { rows } = await database.query(
      'SELECT * FROM reminders WHERE owner_id = $1 ORDER BY created_at, id',
      [owner],
    )
    const pending = rows.filter(row => row.status === 'PENDING')
    // 两份样例作业的 deadline lead=60 各一条；不能同时存在旧 Web Push 行。
    assert.equal(pending.length, 2)
    assert.ok(pending.every(row => row.kind === 'deadline'))
    assert.ok(pending.every(row => JSON.stringify(row.channels) === JSON.stringify(['email', 'in_app'])))
    assert.equal(new Set(pending.map(row => row.assignment_id)).size, 2)
    assert.ok(rows.filter(row => row.status === 'SUPERSEDED').length > 0)
    const after = await new ReminderService({
      database,
      now: () => new Date('2027-02-08T00:10:00.000Z'),
    }).scan({ now: new Date('2027-02-08T00:10:00.000Z') })
    assert.equal(after.created, 0)
    const finalPending = (await database.query(
      `SELECT * FROM reminders WHERE owner_id = $1 AND status = 'PENDING'`,
      [owner],
    )).rows
    assert.equal(finalPending.length, 2)
    assert.ok(finalPending.every(row => JSON.stringify(row.channels) === JSON.stringify(['email', 'in_app'])))
  },
)

test(
  'PostgreSQL 16 乐观锁：接受先提交后，较早开始的 PATCH 不能覆盖 ACTIVE',
  { skip: !databaseUrl && '设置 TEST_DATABASE_URL 后运行真实 PostgreSQL 集成测试' },
  async t => {
    const database = await openDatabase({ databaseUrl })
    const owner = randomUUID()
    t.after(async () => {
      await cleanupOwner(database, owner)
      await database.close()
    })
    const repository = new PgScheduleRepository(database)
    const service = new ScheduleService({
      repository,
      now: () => new Date('2027-02-08T00:00:00.000Z'),
    })
    const input = cloneSampleInput()
    const assignments = input.assignments.map(assignment => ({
      ...assignment,
      status: 'confirmed',
    }))
    const draft = await service.generate(owner, input, { assignments })
    const item = draft.items.find(candidate => candidate.taskId === 't-db-design')
    assert.ok(item)

    const originalSave = repository.save.bind(repository)
    let enterSave
    const entered = new Promise(resolve => {
      enterSave = resolve
    })
    let releaseSave
    const gate = new Promise(resolve => {
      releaseSave = resolve
    })
    repository.save = async (record, options) => {
      enterSave()
      await gate
      return originalSave(record, options)
    }
    const patchPromise = service.patch(owner, draft.id, {
      version: 1,
      now: '2027-02-08T01:05:00.000Z',
      actions: [{ type: 'lock', itemId: item.id }],
    })
    await entered
    const accepted = await service.accept(owner, draft.id, {
      version: 1,
      now: '2027-02-08T01:01:00.000Z',
    })
    assert.equal(accepted.status, 'ACTIVE')
    releaseSave()
    await assert.rejects(
      () => patchPromise,
      error =>
        error instanceof ScheduleError &&
        error.statusCode === 409 &&
        error.code === 'SCHEDULE_NOT_EDITABLE',
    )
    const finalRecord = await repository.get(draft.id)
    assert.equal(finalRecord.status, 'ACTIVE')
    assert.equal(finalRecord.version, 1)
    assert.equal(finalRecord.history.length, 1)
    const { rows } = await database.query(
      `SELECT COUNT(*)::int AS count FROM outbox
       WHERE aggregate_type = 'schedule' AND aggregate_id = $1 AND event_type = 'schedule.accepted'`,
      [draft.id],
    )
    assert.equal(rows[0].count, 1)
  },
)
