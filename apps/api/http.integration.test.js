import assert from 'node:assert/strict'
import test from 'node:test'
import { createApp } from './app.js'
import { openDatabase } from './database.js'
import { ReminderService } from './reminders/service.js'

function cookieFrom(response) {
  const value = response.headers['set-cookie']
  const first = Array.isArray(value) ? value[0] : value
  assert.ok(first, '响应应设置 scheduler_owner Cookie')
  return first.split(';')[0]
}

async function prepareAcceptedViaApi(t) {
  const database = await openDatabase()
  const app = createApp(
    { logger: false },
    {
      database,
      now: () => new Date('2027-02-08T00:00:00.000Z'),
    },
  )
  t.after(async () => {
    await app.close()
    await database.close()
  })

  const imported = await app.inject({
    method: 'POST',
    url: '/api/imports',
    payload: { source: 'manual', text: '', useAI: false },
  })
  assert.equal(imported.statusCode, 200, imported.body)
  const cookie = cookieFrom(imported)
  const fields = {
    course: '数据库',
    title: '课程设计',
    deadline_at: '2027-02-10T23:59',
    deliverable: '设计文档',
    constraints: '',
  }
  const confirmed = await app.inject({
    method: 'POST',
    url: `/api/imports/${imported.json().sessionId}/confirm`,
    headers: { cookie },
    payload: { fields },
  })
  assert.equal(confirmed.statusCode, 201, confirmed.body)

  const created = await app.inject({
    method: 'POST',
    url: '/api/schedules',
    headers: { cookie },
    payload: {
      now: '2027-02-08T08:00',
      week: '2027-02-08',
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
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  return { app, database, cookie, draft: created.json() }
}

test('HTTP 全链路：同一 Cookie 贯穿导入/排期，20 次并发接受恰好 1 个 200、19 个 409', async t => {
  const { app, database, cookie, draft } = await prepareAcceptedViaApi(t)
  assert.equal(draft.status, 'DRAFT')
  assert.equal(draft.version, 1)

  const responses = await Promise.all(
    Array.from({ length: 20 }, () =>
      app.inject({
        method: 'POST',
        url: `/api/schedules/${draft.id}/accept`,
        headers: { cookie },
        payload: { version: 1, now: '2027-02-08T00:05:00.000Z' },
      }),
    ),
  )
  const statuses = responses.map(response => response.statusCode).sort((a, b) => a - b)
  assert.deepEqual(statuses, [200, ...Array(19).fill(409)])
  const rejected = responses.filter(response => response.statusCode === 409)
  assert.ok(rejected.every(response => response.json().code === 'SCHEDULE_ALREADY_ACCEPTED'))

  const read = await app.inject({
    url: `/api/schedules/${draft.id}`,
    headers: { cookie },
  })
  assert.equal(read.statusCode, 200, read.body)
  assert.equal(read.json().status, 'ACTIVE')
  assert.equal(read.json().version, 1)
  assert.ok(read.json().acceptedAt)
  const { rows } = await database.query(
    `SELECT COUNT(*)::int AS count FROM outbox
     WHERE aggregate_type = 'schedule' AND aggregate_id = $1 AND event_type = 'schedule.accepted'`,
    [draft.id],
  )
  assert.equal(rows[0].count, 1)

  const reminderService = new ReminderService({ database })
  const before = await app.inject({ url: '/api/reminders', headers: { cookie } })
  assert.deepEqual(before.json(), { reminders: [] })
  const scan = await reminderService.scan({ now: new Date('2027-02-08T00:05:00.000Z') })
  assert.ok(scan.created > 0)
  const after = await app.inject({ url: '/api/reminders', headers: { cookie } })
  assert.equal(after.statusCode, 200, after.body)
  assert.equal(after.json().reminders.length, scan.created)
  assert.ok(after.json().reminders.every(reminder => reminder.scheduleId === draft.id))
})

test('HTTP 提醒接口：设置默认值与校验、确认与静音、owner 隔离', async t => {
  const { app, database, cookie, draft } = await prepareAcceptedViaApi(t)
  await app.inject({
    method: 'POST',
    url: `/api/schedules/${draft.id}/accept`,
    headers: { cookie },
    payload: { version: 1, now: '2027-02-08T00:05:00.000Z' },
  })
  const reminderService = new ReminderService({ database })
  const scan = await reminderService.scan({ now: new Date('2027-02-08T00:05:00.000Z') })
  assert.ok(scan.created >= 2)

  const defaults = await app.inject({ url: '/api/reminder-settings', headers: { cookie } })
  assert.equal(defaults.statusCode, 200, defaults.body)
  assert.deepEqual(defaults.json().channels, ['webpush', 'email', 'in_app'])
  assert.deepEqual(defaults.json().leadMinutes, [1440, 60])

  const invalid = await app.inject({
    method: 'PUT',
    url: '/api/reminder-settings',
    headers: { cookie },
    payload: { channels: ['sms'] },
  })
  assert.equal(invalid.statusCode, 400)
  assert.equal(invalid.json().code, 'VALIDATION_ERROR')

  const updated = await app.inject({
    method: 'PUT',
    url: '/api/reminder-settings',
    headers: { cookie },
    payload: { channels: ['email'], leadMinutes: [30], startLeadMinutes: null },
  })
  assert.equal(updated.statusCode, 200, updated.body)
  assert.deepEqual(updated.json().channels, ['email', 'in_app'])
  assert.equal(updated.json().version, 2)

  const listed = await app.inject({ url: '/api/reminders', headers: { cookie } })
  assert.equal(listed.statusCode, 200, listed.body)
  const reminders = listed.json().reminders
  assert.ok(reminders.length >= 1)
  const target = reminders.find(reminder => reminder.status === 'PENDING')
  assert.ok(target, '规则变更后应仍有新建的 PENDING 提醒可确认/静音')

  const acked = await app.inject({
    method: 'POST',
    url: `/api/reminders/${target.id}/ack`,
    headers: { cookie },
    payload: {},
  })
  assert.equal(acked.statusCode, 200, acked.body)
  assert.ok(acked.json().ackedAt)
  assert.equal(acked.json().status, 'PENDING')

  const muted = await app.inject({
    method: 'POST',
    url: `/api/reminders/${target.id}/mute`,
    headers: { cookie },
    payload: {},
  })
  assert.equal(muted.statusCode, 200, muted.body)
  assert.equal(muted.json().status, 'MUTED')

  const otherBrowser = await app.inject({ url: '/api/reminder-settings' })
  const otherCookie = cookieFrom(otherBrowser)
  const forbiddenAck = await app.inject({
    method: 'POST',
    url: `/api/reminders/${target.id}/ack`,
    headers: { cookie: otherCookie },
    payload: {},
  })
  assert.equal(forbiddenAck.statusCode, 404)
  assert.equal(forbiddenAck.json().code, 'REMINDER_NOT_FOUND')
})
