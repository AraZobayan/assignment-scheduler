import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openDatabase } from './database.js'
import { DeliveryService } from './reminders/delivery.js'
import {
  REMINDER_DEDUPE_MIGRATION,
  runReminderMigrations,
} from './reminders/migrations.js'
import { canonicalReminderDedupeKey } from './reminders/rule.js'
import { ReminderService } from './reminders/service.js'
import { PgScheduleRepository } from './schedules/repository.js'
import { ScheduleService } from './schedules/service.js'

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

function createNotifiers() {
  const calls = []
  const notifiers = new Map()
  for (const channel of ['webpush', 'email', 'in_app']) {
    notifiers.set(channel, {
      async send(reminder, context) {
        calls.push({ channel, reminderId: reminder.id, attempt: context.attempt })
        return { accepted: true, providerMessageId: `${channel}:${context.attempt}` }
      },
    })
  }
  return { notifiers, calls }
}

function legacyDedupeKey(row) {
  const referenceAt =
    row.reference_at instanceof Date
      ? row.reference_at.toISOString()
      : new Date(row.reference_at).toISOString()
  if (row.kind === 'deadline') {
    return [
      'reminder',
      row.schedule_id,
      row.schedule_version,
      'deadline',
      row.assignment_id,
      referenceAt,
      row.lead_minutes,
      row.channel,
    ].join('|')
  }
  return [
    'reminder',
    row.schedule_id,
    row.schedule_version,
    'task_start',
    row.item_id,
    row.task_id,
    referenceAt,
    row.lead_minutes,
    row.channel,
  ].join('|')
}

async function setupSingleDeadline(database) {
  const owner = randomUUID()
  const scheduleService = new ScheduleService({
    repository: new PgScheduleRepository(database),
    now: () => SCAN_NOW,
  })
  const input = makeInput()
  const draft = await scheduleService.generate(owner, input, {
    assignments: input.assignments,
  })
  await scheduleService.accept(owner, draft.id, {
    version: 1,
    now: '2027-02-08T00:05:00.000Z',
  })
  const reminderService = new ReminderService({ database, now: () => SCAN_NOW })
  await reminderService.updateSettings(owner, {
    leadMinutes: [60],
    startLeadMinutes: null,
    channels: ['webpush'],
  })
  const [reminder] = await reminderService.list(owner)
  assert.ok(reminder)
  return { owner, draft, reminder, reminderService }
}

async function insertPendingDuplicate(database, source, dedupeKey) {
  const duplicateId = randomUUID()
  await database.query(
    `INSERT INTO reminders
       (id, owner_id, schedule_id, schedule_version, kind, assignment_id, task_id, item_id,
        course, title, reference_at, trigger_at, lead_minutes, channel, channels, channel_index,
        dedupe_key, status, attempts, next_attempt_at, created_at, updated_at)
     SELECT $1, owner_id, schedule_id, schedule_version + 1, kind, assignment_id, task_id, item_id,
            course, title, reference_at, trigger_at, lead_minutes, channel, channels, 0,
            $3, 'PENDING', 0, trigger_at, now(), now()
       FROM reminders WHERE id = $2`,
    [duplicateId, source.id, dedupeKey],
  )
  await database.query(
    `INSERT INTO outbox
       (id, event_key, aggregate_type, aggregate_id, event_type, payload, available_at, created_at)
     VALUES ($1, $2, 'reminder', $3, 'reminder.created', $4, $5, $5)`,
    [
      randomUUID(),
      `reminder.created:${duplicateId}`,
      duplicateId,
      JSON.stringify({ reminderId: duplicateId }),
      source.triggerAt,
    ],
  )
  return duplicateId
}

test('旧格式 dedupe_key 迁移：旧已投递提醒升级后不生成新 PENDING、不重复投递，旧 Outbox 保持可用', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'assignment-scheduler-migration-'))
  let database = await openDatabase({ directory })
  t.after(async () => {
    if (database) await database.close()
    await rm(directory, { recursive: true, force: true })
  })
  const { owner, reminder } = await setupSingleDeadline(database)
  const { notifiers, calls } = createNotifiers()
  const firstDelivery = new DeliveryService({ database, notifiers })
  const delivered = await firstDelivery.deliver(reminder.id, { now: reminder.triggerAt })
  assert.equal(delivered.status, 'delivered')
  assert.equal(calls.length, 1)

  const oldKey = legacyDedupeKey({
    ...reminder,
    schedule_id: reminder.scheduleId,
    schedule_version: reminder.scheduleVersion,
    reference_at: reminder.referenceAt,
    lead_minutes: reminder.leadMinutes,
  })
  await database.query('UPDATE reminders SET dedupe_key = $1 WHERE id = $2', [
    oldKey,
    reminder.id,
  ])
  await database.query('DELETE FROM schema_migrations WHERE name = $1', [
    REMINDER_DEDUPE_MIGRATION,
  ])
  const { rows: oldOutbox } = await database.query(
    `SELECT event_key, payload FROM outbox
     WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
    [reminder.id],
  )
  assert.equal(oldOutbox.length, 1)

  // 真正关闭并重新打开数据库，模拟部署升级后的第一次启动迁移。
  await database.close()
  database = null
  database = await openDatabase({ directory })
  const { rows } = await database.query('SELECT * FROM reminders WHERE id = $1', [
    reminder.id,
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'DELIVERED')
  assert.equal(rows[0].dedupe_key, canonicalReminderDedupeKey(rows[0]))

  const restartedService = new ReminderService({ database, now: () => SCAN_NOW })
  assert.equal((await restartedService.scan({ now: SCAN_NOW })).created, 0)
  const after = await restartedService.list(owner)
  assert.equal(after.length, 1)
  assert.equal(after[0].status, 'DELIVERED')
  const { rows: outbox } = await database.query(
    `SELECT event_key, payload, dispatched_at FROM outbox
     WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
    [reminder.id],
  )
  assert.equal(outbox.length, 1)
  assert.equal(outbox[0].event_key, `reminder.created:${reminder.id}`)
  assert.equal(outbox[0].payload.reminderId, reminder.id)

  const secondDelivery = new DeliveryService({ database, notifiers })
  assert.equal((await secondDelivery.deliver(reminder.id, { now: reminder.triggerAt })).status, 'delivered')
  assert.equal(calls.length, 1)
  assert.equal((await runReminderMigrations(database)).applied, false)
})

test('旧格式 dedupe_key 迁移：旧 PENDING 保留原 reminder/Outbox，升级后扫描不新增且只投递一次', async t => {
  const database = await openDatabase()
  t.after(() => database.close())
  const { owner, reminder } = await setupSingleDeadline(database)
  const oldKey = legacyDedupeKey({
    ...reminder,
    schedule_id: reminder.scheduleId,
    schedule_version: reminder.scheduleVersion,
    reference_at: reminder.referenceAt,
    lead_minutes: reminder.leadMinutes,
  })
  await database.query('UPDATE reminders SET dedupe_key = $1 WHERE id = $2', [
    oldKey,
    reminder.id,
  ])
  await database.query('DELETE FROM schema_migrations WHERE name = $1', [
    REMINDER_DEDUPE_MIGRATION,
  ])
  const migration = await runReminderMigrations(database)
  assert.equal(migration.applied, true)
  assert.equal(migration.muted, 0)
  assert.ok(migration.changed >= 1)
  assert.equal((await runReminderMigrations(database)).applied, false)

  const { rows } = await database.query('SELECT * FROM reminders WHERE id = $1', [
    reminder.id,
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'PENDING')
  assert.equal(rows[0].dedupe_key, canonicalReminderDedupeKey(rows[0]))
  const { rows: outbox } = await database.query(
    `SELECT event_key, payload FROM outbox
     WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
    [reminder.id],
  )
  assert.equal(outbox.length, 1)
  assert.equal(outbox[0].event_key, `reminder.created:${reminder.id}`)
  assert.equal(outbox[0].payload.reminderId, reminder.id)

  const reminderService = new ReminderService({ database, now: () => SCAN_NOW })
  assert.equal((await reminderService.scan({ now: SCAN_NOW })).created, 0)
  assert.equal((await reminderService.list(owner)).length, 1)
  const { notifiers, calls } = createNotifiers()
  const delivery = new DeliveryService({ database, notifiers })
  assert.equal((await delivery.deliver(reminder.id, { now: reminder.triggerAt })).status, 'delivered')
  assert.equal((await delivery.deliver(reminder.id, { now: reminder.triggerAt })).status, 'delivered')
  assert.equal(calls.length, 1)
})

test('旧重复数据迁移：已投递优先保留，旧 PENDING 重复行置 MUTED，删除其 Outbox 且不再投递', async t => {
  const database = await openDatabase()
  t.after(() => database.close())
  const { owner, reminder } = await setupSingleDeadline(database)
  const { notifiers, calls } = createNotifiers()
  const delivery = new DeliveryService({ database, notifiers })
  assert.equal((await delivery.deliver(reminder.id, { now: reminder.triggerAt })).status, 'delivered')
  await database.query('UPDATE reminders SET dedupe_key = $1 WHERE id = $2', [
    legacyDedupeKey({
      ...reminder,
      schedule_id: reminder.scheduleId,
      schedule_version: reminder.scheduleVersion,
      reference_at: reminder.referenceAt,
      lead_minutes: reminder.leadMinutes,
    }),
    reminder.id,
  ])

  const oldDuplicateKey = legacyDedupeKey({
    ...reminder,
    schedule_id: reminder.scheduleId,
    schedule_version: reminder.scheduleVersion + 1,
    reference_at: reminder.referenceAt,
    lead_minutes: reminder.leadMinutes,
  })
  const duplicateId = await insertPendingDuplicate(database, reminder, oldDuplicateKey)
  await database.query('DELETE FROM schema_migrations WHERE name = $1', [
    REMINDER_DEDUPE_MIGRATION,
  ])
  const migration = await runReminderMigrations(database)
  assert.equal(migration.applied, true)
  assert.equal(migration.muted, 1)
  assert.equal(migration.duplicateGroups, 1)

  const { rows } = await database.query(
    'SELECT id, status, dedupe_key FROM reminders WHERE owner_id = $1 ORDER BY created_at, id',
    [owner],
  )
  assert.equal(rows.length, 2)
  assert.equal(rows.find(row => row.id === reminder.id).status, 'DELIVERED')
  assert.equal(rows.filter(row => row.status === 'PENDING').length, 0)
  const duplicate = rows.find(row => row.id === duplicateId)
  assert.equal(duplicate.status, 'MUTED')
  const { rows: duplicateOutbox } = await database.query(
    `SELECT COUNT(*)::int AS count FROM outbox
     WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
    [duplicateId],
  )
  assert.equal(duplicateOutbox[0].count, 0)

  const reminderService = new ReminderService({ database, now: () => SCAN_NOW })
  assert.equal((await reminderService.scan({ now: SCAN_NOW })).created, 0)
  assert.equal((await reminderService.list(owner)).filter(item => item.status === 'PENDING').length, 0)
  assert.equal((await delivery.deliver(duplicateId, { now: reminder.triggerAt })).status, 'muted')
  assert.equal(calls.length, 1)
})

test('中间版本重复数据迁移：旧 DELIVERED 与新格式 PENDING 碰撞时保留已投递、清理新 PENDING 及 Outbox', async t => {
  const database = await openDatabase()
  t.after(() => database.close())
  const { owner, reminder } = await setupSingleDeadline(database)
  const { notifiers, calls } = createNotifiers()
  const delivery = new DeliveryService({ database, notifiers })
  assert.equal((await delivery.deliver(reminder.id, { now: reminder.triggerAt })).status, 'delivered')
  await database.query('UPDATE reminders SET dedupe_key = $1 WHERE id = $2', [
    legacyDedupeKey({
      ...reminder,
      schedule_id: reminder.scheduleId,
      schedule_version: reminder.scheduleVersion,
      reference_at: reminder.referenceAt,
      lead_minutes: reminder.leadMinutes,
    }),
    reminder.id,
  ])
  const { rows: rawRows } = await database.query('SELECT * FROM reminders WHERE id = $1', [
    reminder.id,
  ])
  const duplicateId = await insertPendingDuplicate(
    database,
    reminder,
    canonicalReminderDedupeKey(rawRows[0]),
  )

  await database.query('DELETE FROM schema_migrations WHERE name = $1', [
    REMINDER_DEDUPE_MIGRATION,
  ])
  const migration = await runReminderMigrations(database)
  assert.equal(migration.applied, true)
  assert.equal(migration.muted, 1)
  assert.equal(migration.duplicateGroups, 1)
  const { rows } = await database.query(
    'SELECT id, status, dedupe_key FROM reminders WHERE owner_id = $1 ORDER BY created_at, id',
    [owner],
  )
  const delivered = rows.find(row => row.id === reminder.id)
  const duplicate = rows.find(row => row.id === duplicateId)
  assert.equal(delivered.status, 'DELIVERED')
  assert.equal(delivered.dedupe_key, canonicalReminderDedupeKey(rawRows[0]))
  assert.equal(duplicate.status, 'MUTED')
  assert.equal(duplicate.dedupe_key, `superseded:${duplicateId}`)
  const { rows: duplicateOutbox } = await database.query(
    `SELECT COUNT(*)::int AS count FROM outbox
     WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
    [duplicateId],
  )
  assert.equal(duplicateOutbox[0].count, 0)

  const reminderService = new ReminderService({ database, now: () => SCAN_NOW })
  assert.equal((await reminderService.scan({ now: SCAN_NOW })).created, 0)
  assert.equal((await reminderService.list(owner)).filter(row => row.status === 'PENDING').length, 0)
  assert.equal((await delivery.deliver(duplicateId, { now: reminder.triggerAt })).status, 'muted')
  assert.equal(calls.length, 1)
})
