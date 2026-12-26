import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { openDatabase } from './database.js'
import { PgScheduleRepository } from './schedules/repository.js'
import { ScheduleError } from './schedules/scheduler.js'
import { ScheduleService } from './schedules/service.js'
import { cloneSampleInput } from './schedules/sample.js'

function confirmedSample() {
  const input = cloneSampleInput()
  const assignments = input.assignments.map(assignment => ({ ...assignment, status: 'confirmed' }))
  return { input, assignments }
}

async function setup(t) {
  const database = await openDatabase()
  t.after(() => database.close())
  const repository = new PgScheduleRepository(database)
  const service = new ScheduleService({
    repository,
    now: () => new Date('2027-02-08T00:00:00.000Z'),
  })
  const owner = randomUUID()
  const { input, assignments } = confirmedSample()
  const draft = await service.generate(owner, input, { assignments })
  return { database, repository, service, owner, draft }
}

async function outboxRows(database, scheduleId) {
  const { rows } = await database.query(
    `SELECT id, aggregate_type, aggregate_id, event_type, payload, dispatched_at
     FROM outbox WHERE aggregate_type = 'schedule' AND aggregate_id = $1 ORDER BY created_at`,
    [scheduleId],
  )
  return rows
}

test('PGlite 并发接受：20 个同版本请求恰好 1 个成功，其余 409，ACTIVE 与唯一 Outbox 一致', async t => {
  const { database, repository, service, owner, draft } = await setup(t)

  const results = await Promise.allSettled(
    Array.from({ length: 20 }, () =>
      service.accept(owner, draft.id, {
        version: 1,
        now: '2027-02-08T01:00:00.000Z',
      }),
    ),
  )
  const fulfilled = results.filter(result => result.status === 'fulfilled')
  const rejected = results.filter(result => result.status === 'rejected')
  assert.equal(fulfilled.length, 1)
  assert.equal(rejected.length, 19)
  for (const result of rejected) {
    assert.ok(result.reason instanceof ScheduleError)
    assert.equal(result.reason.statusCode, 409)
    assert.equal(result.reason.code, 'SCHEDULE_ALREADY_ACCEPTED')
  }
  assert.equal(fulfilled[0].value.status, 'ACTIVE')

  const finalRecord = await repository.get(draft.id)
  assert.equal(finalRecord.status, 'ACTIVE')
  assert.equal(finalRecord.version, 1)
  assert.ok(finalRecord.acceptedAt)

  const events = await outboxRows(database, draft.id)
  assert.equal(events.length, 1)
  assert.equal(events[0].event_type, 'schedule.accepted')
  assert.equal(events[0].payload.version, 1)

  // 顺序重复提交也不能伪装成功，且不会再次生成 Outbox 事件。
  await assert.rejects(
    () => service.accept(owner, draft.id, { version: 1 }),
    error => error instanceof ScheduleError && error.statusCode === 409,
  )
  assert.equal((await outboxRows(database, draft.id)).length, 1)
})

test('PGlite 并发编辑：同版本只有一个 PATCH 成功，不会生成同一版本的两个快照', async t => {
  const { database, repository, service, owner, draft } = await setup(t)
  const item = draft.items.find(candidate => candidate.taskId === 't-db-design')
  assert.ok(item)

  const results = await Promise.allSettled(
    Array.from({ length: 20 }, () =>
      service.patch(owner, draft.id, {
        version: 1,
        now: '2027-02-08T01:00:00.000Z',
        actions: [{ type: 'lock', itemId: item.id }],
      }),
    ),
  )
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  const rejected = results.filter(result => result.status === 'rejected')
  assert.equal(rejected.length, 19)
  for (const result of rejected) {
    assert.equal(result.reason.statusCode, 409)
    assert.equal(result.reason.code, 'VERSION_CONFLICT')
  }

  const finalRecord = await repository.get(draft.id)
  assert.equal(finalRecord.status, 'DRAFT')
  assert.equal(finalRecord.version, 2)
  assert.equal(finalRecord.history.length, 2)
  assert.deepEqual(
    finalRecord.history.map(snapshot => snapshot.version),
    [1, 2],
  )
  assert.equal((await outboxRows(database, draft.id)).length, 0)
})

test('接受先提交后，较早开始的 PATCH 即使更晚完成保存也不能把 ACTIVE 覆盖回 DRAFT', async t => {
  const { database, repository, service, owner, draft } = await setup(t)
  const item = draft.items.find(candidate => candidate.taskId === 't-db-design')
  assert.ok(item)

  // 精确重现截图时序：PATCH 已读取 v1 并算完 v2，在 save 前暂停；接受先提交；
  // 随后恢复旧 PATCH。它必须被数据库乐观锁拒绝，ACTIVE 与 Outbox 保持成对。
  const originalSave = repository.save.bind(repository)
  let signalEntered
  const enteredSave = new Promise(resolve => {
    signalEntered = resolve
  })
  let releaseSave
  const saveGate = new Promise(resolve => {
    releaseSave = resolve
  })
  repository.save = async (record, options) => {
    signalEntered()
    await saveGate
    return originalSave(record, options)
  }

  const patchPromise = service.patch(owner, draft.id, {
    version: 1,
    now: '2027-02-08T01:05:00.000Z',
    actions: [{ type: 'lock', itemId: item.id }],
  })
  await enteredSave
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
      error.code === 'SCHEDULE_NOT_EDITABLE' &&
      error.details.status === 'ACTIVE',
  )

  const finalRecord = await repository.get(draft.id)
  assert.equal(finalRecord.status, 'ACTIVE')
  assert.equal(finalRecord.version, 1)
  assert.equal(finalRecord.acceptedAt, accepted.acceptedAt)
  assert.equal(finalRecord.history.length, 1)
  const events = await outboxRows(database, draft.id)
  assert.equal(events.length, 1)
  assert.equal(events[0].event_type, 'schedule.accepted')
})
