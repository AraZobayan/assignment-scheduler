import test from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from './app.js'
import { expandWeek } from './schedules/timetable.js'

const week = '2030-01-07'
const profile = {
  version: 0,
  classes: [{ day: 0, name: '数据库', start: '08:30', end: '10:00' }],
  study: [{ day: 0, start: '08:30', end: '12:15' }],
}

test('周课表在北京时间跨年展开，周日无偏移', () => {
  const { blocked } = expandWeek(
    { ...profile, classes: [{ ...profile.classes[0], day: 6 }] },
    '2026-12-28',
  )
  assert.equal(blocked[0].start, '2027-01-03T08:30+08:00')
})

async function session(t, now = () => new Date(week + 'T00:00Z')) {
  const app = createApp({}, { now })
  t.after(() => app.close())
  const cookie = (await app.inject('/api/assignments')).headers['set-cookie'].split(';')[0]
  async function request(path, method = 'GET', payload, expected = 200, identity = cookie) {
    const response = await app.inject({
      url: '/api/' + path,
      method,
      payload,
      headers: { cookie: identity },
    })
    assert.equal(response.statusCode, expected, response.body)
    return response.json()
  }
  async function add(title, deadline_at = '2030-01-16T20:00') {
    const draft = await request('imports', 'POST', { source: 'manual' })
    await request(
      'imports/' + draft.sessionId + '/confirm',
      'POST',
      {
        fields: {
          course: '交互设计',
          title,
          deliverable: '链接',
          deadline_at,
        },
      },
      201,
    )
  }
  await request('timetable', 'PUT', profile)
  await add('首页原型')
  return { request, add }
}

test('未完成重排先预览再生效，保留原块与历史，拒绝篡改、重复确认和过期任务', async t => {
  let clock = week + 'T00:00Z'
  const { request } = await session(t, () => new Date(clock))
  const plan = await request('schedules', 'POST', { week }, 201)
  const path = 'schedules/' + plan.id
  const url = path + '/recover'
  const body = { version: 1, taskId: plan.estimates[0].taskId, remainingMinutes: 90 }
  await request(url, 'POST', body, 409)
  await request(path + '/accept', 'POST', { version: 1 })
  await request(url, 'POST', body, 404, 'other=user')
  for (const remainingMinutes of [0, -5, 481, 1.5, '10']) {
    await request(url, 'POST', { ...body, remainingMinutes }, 400)
  }
  const covered = await request(url, 'POST', body)
  assert.equal(covered.futureMinutes, 100)
  assert.equal(covered.changed, false)
  await request(url + '/accept', 'POST', { ...body, preview: covered }, 409)
  clock = week + 'T03:00Z'
  const ongoing = await request(url, 'POST', body)
  assert.equal(ongoing.futureMinutes, 40)
  assert.equal(ongoing.extraMinutes, 50)
  clock = week + 'T04:20Z'
  const noRoom = await request(url, 'POST', body)
  assert.equal(noRoom.summary.unscheduledMinutes, 90)
  await request('timetable', 'PUT', { ...profile, version: 1,
    study: [...profile.study, { day: 1, start: '18:30', end: '21:00' }] })
  await request(url + '/accept', 'POST', { ...body, preview: noRoom }, 409)
  const preview = await request(url, 'POST', body)
  assert.equal(preview.futureMinutes, 0)
  assert.equal(preview.summary.scheduledMinutes, 90)
  assert.equal(preview.items[0].start, '2030-01-08T10:30:00.000Z')
  await request(url + '/accept', 'POST', { ...body, preview: { ...preview, items: [] } }, 409)
  assert.equal((await request(path)).version, 1)
  const next = await request(url + '/accept', 'POST', { ...body, preview })
  assert.equal(next.comparison.operation, 'recover')
  assert.equal(next.version, 2)
  assert.deepEqual(next.items, [...plan.items, ...preview.items])
  assert.equal(next.estimates[0].estimateMin, 100)
  assert.equal(next.summary.unscheduledMinutes, 0)
  assert.deepEqual((await request(path + '?version=1')).estimates, plan.estimates)
  await request(url + '/accept', 'POST', { ...body, preview }, 409)
  assert.equal((await request(url, 'POST', { ...body, version: 2 })).changed, false)
  clock = '2030-01-16T12:00Z'
  assert.equal((await request(url, 'POST', { ...body, version: 2 }, 409)).code, 'PAST_DUE')
})

test('跨周承接未完成缺口，累计计划可超过初始估时，旧预览不能重复追加', async t => {
  let clock = week + 'T00:00Z'
  const { request } = await session(t, () => new Date(clock))
  const plan = await request('schedules', 'POST', { week }, 201)
  const path = 'schedules/' + plan.id
  const url = path + '/recover'
  await request(path + '/accept', 'POST', { version: 1 })
  clock = week + 'T04:20Z'
  const body = { version: 1, taskId: plan.estimates[0].taskId, remainingMinutes: 480 }
  const preview = await request(url, 'POST', body)
  const next = await request(url + '/accept', 'POST', { ...body, preview })
  assert.equal(next.summary.unscheduledMinutes, 480)
  assert.equal(next.estimates[0].remainingMin, 580)
  body.version = 2
  body.remainingMinutes = 150
  const stale = await request(url, 'POST', body)
  const later = await request('schedules', 'POST', { week: '2030-01-14' }, 201)
  assert.equal(later.estimates[0].remainingMin, 480)
  await request('schedules/' + later.id + '/accept', 'POST', { version: 1 })
  await request(url + '/accept', 'POST', { ...body, preview: stale }, 409)
  const current = await request(url, 'POST', body)
  assert.equal(current.futureMinutes, 108)
  assert.equal(current.extraMinutes, 42)
  await request(url + '/accept', 'POST', { ...body, preview: current })
  for (const w of [week, '2030-01-14']) {
    assert.equal((await request('schedules?week=' + w)).currentGaps[0].remainingMinutes, 42)
  }
})

test('排期依据展示容量来源，历史版本保留课表、任务和锁定状态', async t => {
  const { request, add } = await session(t)
  const plan = await request('schedules', 'POST', { week }, 201)
  const path = 'schedules/' + plan.id
  const id = plan.items[0].id
  const d = plan.decisions[id]
  assert.deepEqual([d.original.minutes, d.blockedMinutes, d.window.minutes, d.capacityMinutes, d.usedMinutes],
    [225, 90, 135, 108, 100])
  assert.ok(d.beforeDeadline && d.noOverlap)
  const locked = await request(path, 'PATCH', { version: 1, actions: [{ type: 'lock', itemId: id }] })
  assert.equal(locked.comparison.changes[0].kind, 'locked')
  await add('索引分析报告')
  assert.equal((await request(path + '/accept', 'POST', { version: 2 }, 409)).code, 'STALE_ASSIGNMENTS')
  await request('timetable', 'PUT', { ...profile, version: 1,
    study: [...profile.study, { day: 1, start: '14:00', end: '17:00' }] })
  const next = await request(path, 'PATCH', { version: 2, replan: true })
  assert.equal(next.comparison.version, 2)
  assert.equal(next.comparison.summary.scheduledMinutes, 100)
  assert.deepEqual(next.comparison.changes.map(c => c.kind), ['kept', 'added'])
  const old = await request(path + '?version=1')
  assert.equal(old.timetableVersion, 1)
  assert.equal(old.estimates.length, 1)
  assert.deepEqual(old.decisions, plan.decisions)
  assert.equal(old.items[0].locked, false)
})

test('跨周仅扣除生效的分钟数，旧草稿不能重复接受，反复重排不重复扣减', async t => {
  const { request, add } = await session(t)
  await add('过期作业', '2030-01-07T07:59')
  const later = '2030-01-14'
  const first = await request('schedules', 'POST', {
    week, now: '2029-12-01T00:00', availability: [{ start: week + 'T10:00', end: week + 'T11:15', confidence: 'confirmed' }],
  }, 201)
  assert.equal(first.summary.scheduledMinutes, 60)
  assert.equal(first.summary.unscheduledMinutes, 40)
  const second = await request('schedules', 'POST', { week: later }, 201)
  assert.equal(second.summary.scheduledMinutes, 100)
  await request('schedules/' + first.id + '/accept', 'POST', { version: 1 })
  const path = 'schedules/' + second.id
  const stale = await request('schedules?week=' + later)
  assert.equal(stale.stale, true)
  assert.equal(stale.workload[0].reservedMinutes, 60)
  assert.equal((await request(path + '/accept', 'POST', { version: 1 }, 409)).code, 'STALE_ASSIGNMENTS')
  for (const version of [1, 2]) {
    const next = await request(path, 'PATCH', { version, replan: true })
    assert.equal(next.summary.scheduledMinutes, 40)
    assert.equal(next.summary.unscheduledMinutes, 0)
  }
  await request(path + '/accept', 'POST', { version: 3 })
  const previous = await request('schedules?week=' + week)
  assert.deepEqual(previous.currentGaps, [])
  assert.equal(previous.schedule.summary.unscheduledMinutes, 40, '原版本保留当时的缺口')
  assert.equal((await request('schedules?week=2030-01-21')).workload.length, 0)
})

test('跨周并发接受只占用一份工时，不再生成重复计划', async t => {
  const { request } = await session(t)
  const plans = await Promise.all([week, '2030-01-14'].map(date =>
    request('schedules', 'POST', { week: date }, 201)))
  const results = await Promise.allSettled(plans.map(p =>
    request('schedules/' + p.id + '/accept', 'POST', { version: 1 })))
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.match(results.find(r => r.status === 'rejected').reason.message, /STALE_ASSIGNMENTS/)
  const draft = plans[results.findIndex(r => r.status === 'rejected')]
  const view = await request('schedules?week=' + draft.week)
  assert.equal(view.workload[0].minutes, 0)
  const empty = await request('schedules/' + draft.id, 'PATCH', { version: 1, replan: true })
  assert.equal(empty.items.length, 0)
  assert.equal(empty.summary.unscheduledMinutes, 0)
})

test('生效后补排仅填充空余容量，预览可取消，拒绝篡改与重复确认', async t => {
  const { request, add } = await session(t)
  await request('timetable', 'PUT', { ...profile, version: 1,
    study: [...profile.study, { day: 1, start: '14:00', end: '17:00' }] })
  const draft = await request('schedules', 'POST', { week }, 201)
  const path = 'schedules/' + draft.id
  const active = await request(path + '/accept', 'POST', { version: 1 })
  await add('个人原型')
  const preview = await request(path + '/supplement', 'POST', { version: 1 })
  assert.equal(preview.items.length, 1)
  assert.equal(preview.items[0].start, '2030-01-08T06:00:00.000Z')
  assert.equal((await request(path)).version, 1)
  const confirm = path + '/supplement/accept'
  const mismatch = await request(confirm, 'POST', { version: 1, preview: { ...preview, items: [] } }, 409)
  assert.equal(mismatch.code, 'PREVIEW_CHANGED')
  const updated = await request(confirm, 'POST', { version: 1, preview })
  assert.deepEqual(updated.items[0], active.items[0])
  assert.equal(updated.version, 2)
  assert.equal(updated.status, 'ACTIVE')
  assert.deepEqual(updated.comparison.changes.map(c => c.kind), ['added'])
  assert.equal((await request(path + '?version=1')).status, 'ACTIVE')
  await request(confirm, 'POST', { version: 1, preview }, 409)
  await request(path + '/supplement', 'POST', { version: 2 }, 409)
  assert.equal((await request('schedules', 'POST', { week: '2030-01-14' }, 422)).code, 'NO_WEEK_WORK')
})

test('课表校验、身份隔离和跨周避课，即使请求传入空 blocked 也不可占课', async (t) => {
  const { request } = await session(t)
  assert.equal((await request('timetable', 'GET', undefined, 200, '')).classes.length, 0)
  await request('timetable', 'PUT', profile, 409)
  await request(
    'timetable',
    'PUT',
    { ...profile, version: 1, classes: [...profile.classes, ...profile.classes] },
    400,
  )
  for (const date of [week, '2030-01-14']) {
    const plan = await request('schedules', 'POST', { week: date, blocked: [] }, 201)
    assert.equal(plan.items[0].start, date + 'T02:00:00.000Z')
    assert.equal(plan.summary.scheduledMinutes, 100)
    const query = 'schedules?week=' + date
    assert.equal((await request(query)).schedule.id, plan.id)
    assert.equal((await request(query, 'GET', undefined, 200, '')).schedule, null)
    const conflict = await request(
      'schedules/' + plan.id,
      'PATCH',
      {
        version: 1,
        actions: [{ type: 'move', itemId: plan.items[0].id, start: date + 'T09:00' }],
      },
      409,
    )
    assert.equal(conflict.details.blocked, '数据库')
  }
})

test('改课后禁止接受旧草稿，解锁后按新课表重排，并保护已生效计划', async (t) => {
  const { request, add } = await session(t)
  const draft = await request('schedules', 'POST', { week }, 201)
  const path = 'schedules/' + draft.id
  const itemId = draft.items[0].id
  await request(path, 'PATCH', { version: 1, actions: [{ type: 'lock', itemId }] })
  await add('索引分析报告')
  const locked = await request(path, 'PATCH', { version: 2, replan: true, refreshAssignments: true })
  assert.equal(locked.summary.taskCount, 2)
  assert.equal(locked.summary.scheduledMinutes, 100)
  await request('timetable', 'PUT', {
    ...profile,
    version: 1,
    classes: [{ ...profile.classes[0], end: '10:30' }],
  })
  assert.equal((await request(path + '/accept', 'POST', { version: 3 }, 409)).code, 'STALE_TIMETABLE')
  await request(path, 'PATCH', { version: 3, replan: true }, 409)
  await request(path, 'PATCH', { version: 3, actions: [{ type: 'unlock', itemId }] })
  const next = await request(path, 'PATCH', { version: 4, replan: true })
  assert.equal(next.items[0].start, week + 'T02:30:00.000Z')
  assert.equal(next.summary.scheduledMinutes, 84)
  await request(path + '/accept', 'POST', { version: 5 })
  await request(
    'timetable',
    'PUT',
    { ...profile, version: 2, classes: [{ ...profile.classes[0], end: '11:00' }] },
    409,
  )
})
