import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ScheduleError,
  dayKey,
  generatePlan,
  normalizeScheduleInput,
  parseInstant,
} from './schedules/scheduler.js'
import { MemoryScheduleRepository, ScheduleService } from './schedules/service.js'
import { cloneSampleInput, sampleScheduleInput } from './schedules/sample.js'

const MINUTE_MS = 60_000

function ms(value) {
  return parseInstant(value).getTime()
}

function assertNoOverlap(items) {
  const sorted = [...items].sort((a, b) => ms(a.start) - ms(b.start))
  for (let i = 1; i < sorted.length; i += 1) {
    assert.ok(
      ms(sorted[i].start) >= ms(sorted[i - 1].end),
      `overlap: ${sorted[i - 1].id} / ${sorted[i].id}`,
    )
  }
}

test('固定样例：生成无冲突时间块、保留固定占用并列出缺口', () => {
  const input = cloneSampleInput()
  const normalized = normalizeScheduleInput(input)
  const taskMap = new Map(normalized.tasks.map(task => [task.id, task]))

  const plan = generatePlan(input)
  assert.ok(plan.items.length > 0)
  assertNoOverlap(plan.items)

  for (const item of plan.items) {
    const durationMin = (ms(item.end) - ms(item.start)) / MINUTE_MS
    assert.equal(durationMin, item.minutes)
    assert.ok(item.minutes >= 15 && item.minutes <= 120)
    assert.ok(ms(item.end) <= taskMap.get(item.taskId).dueAtMs)
    assert.ok(typeof item.reason === 'string' && item.reason.length > 0)
    const blockedConflict = normalized.blocked.find(
      blocked => ms(item.start) < blocked.endMs && ms(item.end) > blocked.startMs,
    )
    assert.equal(blockedConflict, undefined, `item ${item.id} overlaps blocked`)
    if (item.confidence === 'unknown') {
      assert.equal(taskMap.get(item.taskId).risk, 'low')
    }
  }

  assert.ok(plan.gaps.length > 0)
  assert.equal(
    plan.gaps.reduce((sum, gap) => sum + gap.remainingMinutes, 0),
    plan.summary.unscheduledMinutes,
  )
  assert.ok(plan.summary.unscheduledMinutes > 0)
  for (const gap of plan.gaps) {
    assert.deepEqual(
      gap.suggestions.map(suggestion => suggestion.type),
      ['defer', 'shorten', 'split', 'drop'],
    )
  }
  // 同一输入重放结果一致（固定样例的可重复性）。
  assert.deepEqual(generatePlan(input), plan)
})

test('固定样例：高风险任务不排进未知时段；低风险任务可以使用碎片时段', () => {
  const plan = generatePlan(cloneSampleInput())
  const unknownItems = plan.items.filter(item => item.confidence === 'unknown')
  assert.ok(unknownItems.length > 0)
  assert.ok(unknownItems.every(item => item.taskId === 't-b-code'))
  assert.ok(!plan.items.some(item => item.taskId === 't-db-design' && item.confidence === 'unknown'))
})

test('容量按置信度与 20% buffer 折算，剩余工时进入缺口', () => {
  const input = {
    now: '2027-03-01T08:00',
    assignments: [
      { id: 'a1', course: '课程', title: '作业', dueAt: '2027-03-02T12:00' },
    ],
    tasks: [
      { id: 't1', assignmentId: 'a1', title: '任务', estimateMin: 100, risk: 'normal' },
    ],
    availability: [
      {
        id: 's1',
        start: '2027-03-01T09:00',
        end: '2027-03-01T10:00',
        confidence: 'confirmed',
        kind: 'block',
      },
    ],
    blocked: [],
  }
  const plan = generatePlan(input)
  assert.equal(plan.items.length, 1)
  assert.equal(plan.items[0].minutes, 48)
  assert.equal(plan.items[0].start, '2027-03-01T01:00:00.000Z')
  assert.equal(plan.items[0].end, '2027-03-01T01:48:00.000Z')
  assert.equal(plan.gaps.length, 1)
  assert.equal(plan.gaps[0].remainingMinutes, 52)
  assert.equal(plan.summary.scheduledMinutes, 48)
  assert.equal(plan.summary.unscheduledMinutes, 52)
})

test('草稿：版本递增、锁定块在重排后保留、旧版本可读', async () => {
  let clock = '2027-02-08T00:00:00.000Z'
  const repository = new MemoryScheduleRepository()
  const service = new ScheduleService({
    repository,
    now: () => new Date(clock),
    idFactory: () => 'sched-test',
  })

  const draft = await service.generate('alice', cloneSampleInput())
  assert.equal(draft.id, 'sched-test')
  assert.equal(draft.status, 'DRAFT')
  assert.equal(draft.version, 1)
  assert.equal(draft.week, '2027-02-08')

  const lockedItem = draft.items.find(item => item.taskId === 't-db-design')
  assert.ok(lockedItem)
  const lockedStart = lockedItem.start
  const lockedEnd = lockedItem.end

  const locked = await service.patch('alice', draft.id, {
    version: 1,
    actions: [{ type: 'lock', itemId: lockedItem.id }],
  })
  assert.equal(locked.version, 2)
  assert.equal(locked.items.find(item => item.id === lockedItem.id).locked, true)

  const replanned = await service.patch('alice', draft.id, {
    version: 2,
    replan: true,
  })
  assert.equal(replanned.version, 3)
  const preserved = replanned.items.find(item => item.id === lockedItem.id)
  assert.ok(preserved)
  assert.equal(preserved.start, lockedStart)
  assert.equal(preserved.end, lockedEnd)
  assert.equal(preserved.locked, true)
  assertNoOverlap(replanned.items)

  const old = service.get('alice', draft.id, { version: 1 })
  assert.equal(old.version, 1)
  assert.equal(old.currentVersion, 3)
  assert.equal(old.items.some(item => item.id === lockedItem.id && item.locked), false)
})

test('草稿：陈旧版本冲突、接受幂等且只改状态、接受后不能再调整', async () => {
  const repository = new MemoryScheduleRepository()
  const service = new ScheduleService({
    repository,
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    idFactory: () => 'sched-accept',
  })
  const draft = await service.generate('alice', cloneSampleInput())
  const firstItem = draft.items[0]

  await assert.rejects(
    () =>
      service.patch('alice', draft.id, {
        version: 99,
        actions: [{ type: 'lock', itemId: firstItem.id }],
      }),
    error => error instanceof ScheduleError && error.code === 'VERSION_CONFLICT' && error.statusCode === 409,
  )
  await assert.rejects(
    () => service.accept('alice', draft.id, { version: 99 }),
    error => error instanceof ScheduleError && error.code === 'VERSION_CONFLICT',
  )

  const accepted = await service.accept('alice', draft.id, { version: 1 })
  assert.equal(accepted.status, 'ACTIVE')
  assert.equal(accepted.version, 1)
  assert.ok(accepted.acceptedAt)
  assert.equal(accepted.items.length, draft.items.length)

  // 同版本重试幂等。
  const acceptedAgain = await service.accept('alice', draft.id, { version: 1 })
  assert.equal(acceptedAgain.status, 'ACTIVE')
  assert.equal(acceptedAgain.acceptedAt, accepted.acceptedAt)

  await assert.rejects(
    () =>
      service.patch('alice', draft.id, {
        version: 1,
        actions: [{ type: 'lock', itemId: firstItem.id }],
      }),
    error => error instanceof ScheduleError && error.code === 'SCHEDULE_NOT_EDITABLE',
  )

  // 不同用户不可见。
  assert.throws(
    () => service.get('bob', draft.id),
    error => error instanceof ScheduleError && error.code === 'SCHEDULE_NOT_FOUND',
  )
  // 同一周只允许一个排期。
  await assert.rejects(
    () => service.generate('alice', cloneSampleInput()),
    error => error instanceof ScheduleError && error.code === 'SCHEDULE_EXISTS',
  )
})

test('草稿：移动校验冲突并只重算缺口，删除后工时回到缺口', async () => {
  const service = new ScheduleService({
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    idFactory: () => 'sched-move',
  })
  const draft = await service.generate('alice', cloneSampleInput())
  const codeItem = draft.items.find(item => item.taskId === 't-b-code')
  assert.ok(codeItem)
  assert.equal(codeItem.minutes, 36)

  await assert.rejects(
    () =>
      service.patch('alice', draft.id, {
        version: 1,
        actions: [{ type: 'move', itemId: codeItem.id, start: '2027-02-08T10:30' }],
      }),
    error => error instanceof ScheduleError && error.code === 'SLOT_CONFLICT' && error.statusCode === 409,
  )
  await assert.rejects(
    () =>
      service.patch('alice', draft.id, {
        version: 1,
        actions: [{ type: 'move', itemId: codeItem.id, start: '2027-02-07T09:00' }],
      }),
    error => error instanceof ScheduleError && error.code === 'PAST_TIME' && error.statusCode === 422,
  )

  const moved = await service.patch('alice', draft.id, {
    version: 1,
    actions: [{ type: 'move', itemId: codeItem.id, start: '2027-02-08T15:12' }],
  })
  assert.equal(moved.version, 2)
  const movedItem = moved.items.find(item => item.id === codeItem.id)
  assert.equal(movedItem.start, '2027-02-08T07:12:00.000Z')
  assert.equal(movedItem.end, '2027-02-08T07:48:00.000Z')
  assert.equal(movedItem.adjusted, true)
  assert.equal(movedItem.confidence, 'inferred')
  assert.equal(moved.summary.unscheduledMinutes, draft.summary.unscheduledMinutes)

  const removed = await service.patch('alice', draft.id, {
    version: 2,
    actions: [{ type: 'remove', itemId: codeItem.id }],
  })
  assert.equal(removed.version, 3)
  assert.equal(removed.items.some(item => item.id === codeItem.id), false)
  assert.equal(removed.gaps.find(gap => gap.taskId === 't-b-code').remainingMinutes, 60)
  assert.equal(removed.summary.unscheduledMinutes, 72)
})

test('草稿：只重算指定日期时保留其它日期的时间块', async () => {
  const service = new ScheduleService({
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    idFactory: () => 'sched-day',
  })
  const draft = await service.generate('alice', cloneSampleInput())
  const reportBefore = draft.items.find(item => item.taskId === 't-a-report')
  assert.ok(reportBefore)

  const patched = await service.patch('alice', draft.id, {
    version: 1,
    replan: { days: [dayKey(reportBefore.start)] },
  })
  const reportAfter = patched.items.find(item => item.id === reportBefore.id)
  assert.ok(reportAfter)
  assert.equal(reportAfter.start, reportBefore.start)
  assert.equal(reportAfter.end, reportBefore.end)
  assert.equal(patched.week, '2027-02-08')
})
