import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { openDatabase } from './database.js'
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
