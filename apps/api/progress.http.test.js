import assert from 'node:assert/strict'
import test from 'node:test'
import { createApp } from './app.js'
import { openDatabase } from './database.js'

function cookieFrom(response) {
  const value = response.headers['set-cookie']
  const first = Array.isArray(value) ? value[0] : value
  assert.ok(first, '响应应设置 scheduler_owner Cookie')
  return first.split(';')[0]
}

test('HTTP 学习反馈与按剩余工时重排：记录、重复提交和旧版本冲突', async t => {
  const database = await openDatabase()
  let clock = new Date('2027-02-08T00:00:00.000Z')
  const app = createApp(
    { logger: false },
    {
      database,
      now: () => new Date(clock),
    },
  )
  t.after(async () => {
    await app.close()
    await database.close()
  })

  const health = await app.inject({ url: '/api/health' })
  assert.equal(health.statusCode, 200)

  const imported = await app.inject({
    method: 'POST',
    url: '/api/imports',
    payload: { source: 'manual', text: '', useAI: false },
  })
  assert.equal(imported.statusCode, 200, imported.body)
  const cookie = cookieFrom(imported)

  const confirmed = await app.inject({
    method: 'POST',
    url: `/api/imports/${imported.json().sessionId}/confirm`,
    headers: { cookie },
    payload: {
      fields: {
        course: '数据库系统',
        title: '课程设计',
        deadline_at: '2027-02-10T23:59',
        deliverable: '设计文档',
        constraints: '',
      },
    },
  })
  assert.equal(confirmed.statusCode, 201, confirmed.body)

  const assignmentResponse = await app.inject({
    url: '/api/assignments',
    headers: { cookie },
  })
  assert.equal(assignmentResponse.statusCode, 200, assignmentResponse.body)
  const assignmentId = assignmentResponse.json().assignments[0].id

  const created = await app.inject({
    method: 'POST',
    url: '/api/schedules',
    headers: { cookie },
    payload: {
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
        {
          id: 's2',
          start: '2027-02-08T11:00',
          end: '2027-02-08T13:00',
          confidence: 'confirmed',
          source: 'self',
          kind: 'block',
        },
        {
          id: 's3',
          start: '2027-02-08T13:00',
          end: '2027-02-08T15:00',
          confidence: 'confirmed',
          source: 'self',
          kind: 'block',
        },
      ],
      preferences: { minChunk: 15, maxChunk: 120, bufferRatio: 0 },
      tasks: [
        {
          id: 't1',
          assignmentId,
          course: '数据库系统',
          title: '课程设计',
          estimateMin: 195,
          remainingMin: 195,
          risk: 'normal',
          estimateSource: 'rules',
          estimateBasis: '规则估算',
          baseEstimateMin: 195,
        },
      ],
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const draft = created.json()
  assert.equal(draft.items.length, 2)
  // 即使请求体声称是规则估时，也不能把手工输入写成可信历史基准。
  assert.equal(draft.estimates[0].source, 'provided')
  assert.equal(draft.estimates[0].basis, '手工估时')
  assert.equal(draft.estimates[0].baseEstimateMin, null)
  const [first, second] = draft.items

  clock = new Date('2027-02-08T00:05:00.000Z')
  const accepted = await app.inject({
    method: 'POST',
    url: `/api/schedules/${draft.id}/accept`,
    headers: { cookie },
    payload: { version: draft.version },
  })
  assert.equal(accepted.statusCode, 200, accepted.body)

  const before = await app.inject({
    url: `/api/schedules/${draft.id}/progress`,
    headers: { cookie },
  })
  assert.equal(before.statusCode, 200, before.body)
  assert.equal(before.json().progressVersion, 0)
  assert.equal(before.json().items[0].feedback, null)

  const firstFeedback = {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 65,
    remainingMinutes: 240,
    status: 'partial',
  }
  // 服务器时钟仍是 00:05Z，客户端不能通过请求体 now 提前记录尚未开始的时间块。
  const premature = await app.inject({
    method: 'PUT',
    url: `/api/schedules/${draft.id}/items/${first.id}/progress`,
    headers: { cookie },
    payload: { ...firstFeedback, now: '2027-02-08T01:30:00.000Z' },
  })
  assert.equal(premature.statusCode, 409, premature.body)
  assert.equal(premature.json().code, 'BLOCK_NOT_STARTED')

  clock = new Date('2027-02-08T01:30:00.000Z')
  const saved = await app.inject({
    method: 'PUT',
    url: `/api/schedules/${draft.id}/items/${first.id}/progress`,
    headers: { cookie },
    payload: firstFeedback,
  })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(saved.json().progressVersion, 1)
  assert.equal(saved.json().tasks[0].actualMinutes, 65)
  assert.equal(saved.json().tasks[0].remainingMinutes, 240)
  assert.equal(saved.json().items[0].feedback.actualMinutes, 65)

  const repeated = await app.inject({
    method: 'PUT',
    url: `/api/schedules/${draft.id}/items/${first.id}/progress`,
    headers: { cookie },
    payload: firstFeedback,
  })
  assert.equal(repeated.statusCode, 200, repeated.body)
  assert.equal(repeated.json().progressVersion, 1)
  assert.equal(repeated.json().tasks[0].actualMinutes, 65)

  const preview = await app.inject({
    method: 'POST',
    url: `/api/schedules/${draft.id}/recover`,
    headers: { cookie },
    payload: {
      version: 1,
      progressVersion: 1,
      taskId: 't1',
      remainingMinutes: 240,
    },
  })
  assert.equal(preview.statusCode, 200, preview.body)
  assert.equal(preview.json().futureMinutes, 165)
  assert.equal(preview.json().extraMinutes, 75)
  assert.equal(preview.json().items.length, 2)
  assert.equal(preview.json().changed, true)

  const confirmedRecovery = await app.inject({
    method: 'POST',
    url: `/api/schedules/${draft.id}/recover/accept`,
    headers: { cookie },
    payload: {
      version: 1,
      progressVersion: 1,
      taskId: 't1',
      remainingMinutes: 240,
      preview: preview.json(),
    },
  })
  assert.equal(confirmedRecovery.statusCode, 200, confirmedRecovery.body)
  assert.equal(confirmedRecovery.json().version, 2)
  assert.equal(confirmedRecovery.json().items.length, 4)

  const staleRecovery = await app.inject({
    method: 'POST',
    url: `/api/schedules/${draft.id}/recover/accept`,
    headers: { cookie },
    payload: {
      version: 1,
      progressVersion: 1,
      taskId: 't1',
      remainingMinutes: 240,
      preview: preview.json(),
    },
  })
  assert.equal(staleRecovery.statusCode, 409)
  assert.equal(staleRecovery.json().code, 'VERSION_CONFLICT')

  const progress = await app.inject({
    url: `/api/schedules/${draft.id}/progress`,
    headers: { cookie },
  })
  assert.equal(progress.statusCode, 200, progress.body)
  assert.equal(progress.json().scheduleVersion, 2)
  assert.equal(progress.json().tasks[0].actualMinutes, 65)

  const otherBrowser = await app.inject({ url: '/api/health' })
  const otherCookie = cookieFrom(otherBrowser)
  const isolated = await app.inject({
    url: `/api/schedules/${draft.id}/progress`,
    headers: { cookie: otherCookie },
  })
  assert.equal(isolated.statusCode, 404)
})
