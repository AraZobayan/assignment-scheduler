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

const confirmedSampleAssignments = async () => cloneSampleInput().assignments

test('未完成重排保留锁定块和其他任务，部分排入受缓冲限制，并发确认只发布一次', async () => {
  const repository = new MemoryScheduleRepository()
  const service = new ScheduleService({
    repository, now: () => new Date('2030-01-07T00:00Z'),
    listAssignments: async () => [
      { id: 'a', title: '原型', course: '设计', status: 'confirmed', dueAt: '2030-01-07T20:00' },
    ],
  })
  const input = {
    week: '2030-01-07',
    availability: [{ start: '2030-01-07T09:00', end: '2030-01-07T11:30', confidence: 'confirmed' }],
    tasks: ['t1', 't2'].map(id => ({ id, assignmentId: 'a', estimateMin: 40 })),
  }
  await assert.rejects(service.generate('user', {
    ...input, tasks: [{ ...input.tasks[0], demandVersion: 1, initialMin: 900, remainingMin: 900 }],
  }), { code: 'VALIDATION_ERROR' })
  const plan = await service.generate('user', input)
  const { id } = plan
  await service.patch('user', id, { version: 1, actions: [{ type: 'lock', itemId: plan.items[0].id }] })
  const active = await service.accept('user', id, { version: 2 })
  const body = { version: 2, taskId: 't1', remainingMinutes: 130 }
  const preview = await service.recover('user', id, body)
  assert.equal(preview.futureMinutes, 40)
  assert.equal(preview.summary.scheduledMinutes, 40)
  assert.equal(preview.summary.unscheduledMinutes, 50)
  assert.equal(repository.outbox.length, 1)
  const accept = () => service.recover('user', id, { ...body, preview }, true)
  const results = await Promise.allSettled([accept(), accept()])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'VERSION_CONFLICT')
  const next = await service.get('user', id)
  assert.deepEqual(next.items.slice(0, 2), active.items)
  assertNoOverlap(next.items)
  assert.equal(next.summary.scheduledMinutes, 120)
  assert.equal(next.gaps[0].remainingMinutes, 50)
  assert.equal(repository.outbox.length, 2)
})

test('移动时遵守目标时段单块上限，延长时不能超过任务总需求', async () => {
  const service = new ScheduleService({
    now: () => new Date('2030-01-07T00:00Z'),
    listAssignments: async () => [
      { id: 'a', title: '原型', course: '设计', status: 'confirmed', dueAt: '2030-01-07T20:00' },
    ],
  })
  const draft = await service.generate('alice', {
    week: '2030-01-07',
    availability: [
      { start: '2030-01-07T09:00', end: '2030-01-07T11:00', confidence: 'confirmed' },
      { start: '2030-01-07T14:00', end: '2030-01-07T16:00', confidence: 'confirmed', maxBlock: 30 },
    ],
    tasks: [{ id: 't', assignmentId: 'a', estimateMin: 60 }],
  })
  const move = (start, end) => service.patch('alice', draft.id, {
    version: 1, actions: [{ type: 'move', itemId: draft.items[0].id, start, end }],
  })
  await assert.rejects(move('2030-01-07T14:00'), { code: 'ITEM_TOO_LONG' })
  await assert.rejects(move('2030-01-07T09:00', '2030-01-07T10:15'), { code: 'OVERBOOKED' })
  const valid = await move('2030-01-07T14:00', '2030-01-07T14:30')
  assert.equal(valid.version, 2)
  assert.equal(valid.summary.unscheduledMinutes, 30)
})

test('同一任务连续拆块，尽量不留下小于最短块的尾数，也不挤占缓冲', () => {
  const slot = (start, end) => ({
    start: '2030-01-07T' + start, end: '2030-01-07T' + end, confidence: 'confirmed',
  })
  const plan = (estimateMin, ...availability) => generatePlan({
    now: '2030-01-07T08:00', week: '2030-01-07',
    assignments: [{ id: 'a', course: '数据库', title: '实验', dueAt: '2030-01-08T08:00' }],
    tasks: [{ id: 't', assignmentId: 'a', estimateMin }], availability,
  })
  const long = plan(180, slot('18:00', '22:00'))
  assert.deepEqual(long.items.map(i => i.minutes), [120, 60])
  assertNoOverlap(long.items)
  assert.equal(long.summary.unscheduledMinutes, 0)
  const a = slot('09:00', '11:00')
  const b = slot('13:00', '15:00')
  assert.deepEqual(plan(100, a, b).items.map(i => i.minutes), [85, 15])
  assert.deepEqual(plan(130, slot('18:00', '22:00')).items.map(i => i.minutes), [115, 15])
  assert.equal(plan(100, a).summary.unscheduledMinutes, 4)
  assert.equal(plan(200, slot('18:00', '22:00')).summary.scheduledMinutes, 192)
})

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
    listAssignments: confirmedSampleAssignments,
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

  const old = await service.get('alice', draft.id, { version: 1 })
  assert.equal(old.version, 1)
  assert.equal(old.currentVersion, 3)
  assert.equal(old.items.some(item => item.id === lockedItem.id && item.locked), false)
})

test('草稿：陈旧版本冲突、接受只成功一次、接受后不能再调整', async () => {
  const repository = new MemoryScheduleRepository()
  const service = new ScheduleService({
    repository,
    listAssignments: confirmedSampleAssignments,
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

  // 设计 D10：同一个版本只有一次接受成功，重复请求必须 409。
  await assert.rejects(
    () => service.accept('alice', draft.id, { version: 1 }),
    error =>
      error instanceof ScheduleError &&
      error.code === 'SCHEDULE_ALREADY_ACCEPTED' &&
      error.statusCode === 409 &&
      error.details.currentVersion === 1,
  )

  await assert.rejects(
    () =>
      service.patch('alice', draft.id, {
        version: 1,
        actions: [{ type: 'lock', itemId: firstItem.id }],
      }),
    error => error instanceof ScheduleError && error.code === 'SCHEDULE_NOT_EDITABLE',
  )

  // 不同用户不可见。
  await assert.rejects(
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
    listAssignments: confirmedSampleAssignments,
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
    listAssignments: confirmedSampleAssignments,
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

test('排期周：只使用所选周内时段，周外的 scopeDays/移动/固定块均被拒绝', async () => {
  const input = {
    now: '2027-01-04T08:00',
    week: '2027-01-04',
    assignments: [
      {
        id: 'a1',
        course: '课程',
        title: '设计作业',
        dueAt: '2027-01-25T23:59',
        deliverable: '设计文档',
        constraints: '',
      },
    ],
    tasks: [
      { id: 't1', assignmentId: 'a1', title: '任务', estimateMin: 60, risk: 'normal' },
    ],
    availability: [
      {
        id: 'inside',
        start: '2027-01-04T09:00',
        end: '2027-01-04T11:00',
        confidence: 'confirmed',
        kind: 'block',
      },
      {
        id: 'outside',
        start: '2027-01-21T09:00',
        end: '2027-01-21T11:00',
        confidence: 'confirmed',
        kind: 'block',
      },
    ],
    blocked: [],
  }
  const normalized = normalizeScheduleInput({ ...input, week: '2027-01-07' })
  assert.equal(normalized.week, '2027-01-04')
  assert.equal(new Date(normalized.weekStartMs).toISOString(), '2027-01-03T16:00:00.000Z')
  assert.equal(new Date(normalized.weekEndMs).toISOString(), '2027-01-10T16:00:00.000Z')

  const plan = generatePlan(input)
  assert.ok(plan.items.length > 0)
  assert.ok(plan.items.every(item => dayKey(item.start) === '2027-01-04'))
  assert.ok(plan.items.every(item => dayKey(item.end) === '2027-01-04'))

  assert.throws(
    () => normalizeScheduleInput({ ...input, scopeDays: ['2027-01-21'] }),
    error =>
      error instanceof ScheduleError &&
      error.code === 'OUTSIDE_WEEK' &&
      error.statusCode === 422,
  )

  assert.throws(
    () =>
      generatePlan({
        ...input,
        fixedItems: [
          {
            id: 'fixed-outside',
            taskId: 't1',
            start: '2027-01-21T09:00',
            end: '2027-01-21T10:00',
            locked: true,
          },
        ],
      }),
    error => error instanceof ScheduleError && error.code === 'FIXED_ITEM_OUTSIDE_WEEK',
  )

  const service = new ScheduleService({
    listAssignments: confirmedSampleAssignments,
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    idFactory: () => 'sched-week',
  })
  const draft = await service.generate('alice', cloneSampleInput())
  const codeItem = draft.items.find(item => item.taskId === 't-b-code')
  assert.ok(codeItem)
  await assert.rejects(
    () =>
      service.patch('alice', draft.id, {
        version: 1,
        actions: [
          {
            type: 'move',
            itemId: codeItem.id,
            start: '2027-02-15T09:00',
          },
        ],
      }),
    error =>
      error instanceof ScheduleError &&
      error.code === 'OUTSIDE_WEEK' &&
      error.statusCode === 422,
  )
})

test('草稿：手动移动后自动锁定，重排不会回到原时间', async () => {
  const service = new ScheduleService({
    listAssignments: confirmedSampleAssignments,
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    idFactory: () => 'sched-auto-lock',
  })
  const draft = await service.generate('alice', cloneSampleInput())
  const codeItem = draft.items.find(item => item.taskId === 't-b-code')
  assert.ok(codeItem)

  const moved = await service.patch('alice', draft.id, {
    version: 1,
    actions: [
      {
        type: 'move',
        itemId: codeItem.id,
        start: '2027-02-08T15:12',
      },
    ],
  })
  const movedItem = moved.items.find(item => item.id === codeItem.id)
  assert.equal(movedItem.adjusted, true)
  assert.equal(movedItem.locked, true)
  assert.match(movedItem.reason, /^手动调整并固定：/)
  assert.equal(moved.comparison.changes.find(c => c.after?.id === codeItem.id).kind, 'moved')

  const replanned = await service.patch('alice', draft.id, {
    version: 2,
    replan: true,
  })
  const after = replanned.items.find(item => item.id === codeItem.id)
  assert.ok(after)
  assert.equal(after.start, movedItem.start)
  assert.equal(after.end, movedItem.end)
  assert.equal(after.locked, true)
  const unlocked = await service.patch('alice', draft.id, {
    version: 3, actions: [{ type: 'unlock', itemId: after.id }],
  })
  assert.equal(unlocked.comparison.changes[0].kind, 'unlocked')
  assert.match(unlocked.items.find(i => i.id === after.id).reason, /解锁/)
})

test('草稿：请求体里的未入库作业不能绕过确认，只使用服务端已确认作业', async () => {
  const input = cloneSampleInput()
  const fakeAssignment = {
    ...input.assignments[0],
    id: 'fake-unaudited',
    title: '未入库的假作业',
    status: 'confirmed',
  }

  const noSource = new ScheduleService({
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    idFactory: () => 'sched-no-source',
  })
  await assert.rejects(
    () => noSource.generate('alice', input),
    error => error instanceof ScheduleError && error.code === 'ASSIGNMENTS_UNAVAILABLE',
  )

  const onlyUnconfirmed = new ScheduleService({
    listAssignments: async () => [{ ...fakeAssignment, status: 'pending' }],
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    idFactory: () => 'sched-unconfirmed',
  })
  await assert.rejects(
    () => onlyUnconfirmed.generate('alice', input),
    error => error instanceof ScheduleError && error.code === 'NO_ASSIGNMENTS',
  )

  const serverAssignment = {
    id: 'server-a',
    course: '数据库',
    title: '课程设计',
    dueAt: '2027-02-10T23:59',
    deliverable: '设计文档',
    constraints: '',
    status: 'confirmed',
  }
  const service = new ScheduleService({
    listAssignments: async () => [serverAssignment],
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    idFactory: () => 'sched-trusted',
  })
  const { tasks: _ignoredTasks, assignments: _fakeAssignments, ...base } = input
  const draft = await service.generate('alice', {
    ...base,
    assignments: [fakeAssignment],
  })
  assert.ok(draft.estimates.length >= 1)
  assert.ok(draft.estimates.every(item => item.assignmentId === 'server-a'))
  assert.ok(draft.items.every(item => item.assignmentId === 'server-a'))
  assert.ok(!draft.items.some(item => item.assignmentId === 'fake-unaudited'))
  assert.ok(draft.estimates.every(item => item.source === 'rules' && item.basis.includes('规则估算')))
})

test('任务估时：缺省任务按规则拆解且估时可解释，显式任务必须提供 estimateMin', async () => {
  const assignments = [
    {
      id: 'a-lab',
      course: '软件工程',
      title: '实验二',
      dueAt: '2027-02-12T15:30',
      deliverable: '实验报告与源代码',
      constraints: '',
      status: 'confirmed',
    },
    {
      id: 'a-exercise',
      course: '数学',
      title: '习题册',
      dueAt: '2027-02-12T23:59',
      deliverable: '完成 30 道习题',
      constraints: '',
      status: 'confirmed',
    },
  ]
  const service = new ScheduleService({
    listAssignments: async () => assignments,
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    idFactory: () => 'sched-estimate',
  })
  const input = cloneSampleInput()
  const draft = await service.generate('alice', {
    now: input.now,
    week: input.week,
    availability: input.availability,
    blocked: input.blocked,
    preferences: input.preferences,
  })
  const totals = new Map()
  for (const estimate of draft.estimates) {
    assert.equal(estimate.source, 'rules')
    assert.ok(estimate.basis.includes('规则估算'))
    totals.set(
      estimate.assignmentId,
      (totals.get(estimate.assignmentId) ?? 0) + estimate.estimateMin,
    )
  }
  assert.notEqual(totals.get('a-lab'), 120)
  assert.notEqual(totals.get('a-exercise'), 120)
  assert.notEqual(totals.get('a-lab'), totals.get('a-exercise'))

  assert.throws(
    () =>
      normalizeScheduleInput({
        ...cloneSampleInput(),
        tasks: [
          {
            id: 'missing-estimate',
            assignmentId: 'a-softeng',
            title: '没有估时的任务',
          },
        ],
      }),
    error => error instanceof ScheduleError && error.code === 'VALIDATION_ERROR',
  )
})

test('排期周：提前一周排期，移动和重排仍沿用草稿保存的周', async () => {
  const assignment = {
    id: 'a-next-week',
    course: '软件工程',
    title: '下周作业',
    dueAt: '2027-01-18T23:59',
    deliverable: '设计文档',
    constraints: '',
    status: 'confirmed',
  }
  const service = new ScheduleService({
    listAssignments: async () => [assignment],
    now: () => new Date('2027-01-07T00:00:00.000Z'),
    idFactory: () => 'sched-cross-week',
  })
  const draft = await service.generate('alice', {
    week: '2027-01-14',
    tasks: [
      {
        id: 't-next',
        assignmentId: 'a-next-week',
        title: '完成任务',
        estimateMin: 60,
        risk: 'normal',
      },
    ],
    availability: [
      {
        id: 'this-week',
        start: '2027-01-07T09:00',
        end: '2027-01-07T11:00',
        confidence: 'confirmed',
        kind: 'block',
      },
      {
        id: 'next-week-am',
        start: '2027-01-12T09:00',
        end: '2027-01-12T11:00',
        confidence: 'confirmed',
        kind: 'block',
      },
      {
        id: 'next-week-pm',
        start: '2027-01-14T14:00',
        end: '2027-01-14T16:00',
        confidence: 'confirmed',
        kind: 'block',
      },
    ],
    blocked: [],
  })
  assert.equal(draft.week, '2027-01-11')
  assert.equal(draft.items.length, 1)
  assert.equal(dayKey(draft.items[0].start), '2027-01-12')
  const itemId = draft.items[0].id

  // 当前日期还在 1 月 7 日所在周，但草稿属于 1 月 14 日所在周。
  const moved = await service.patch('alice', draft.id, {
    version: 1,
    actions: [{ type: 'move', itemId, start: '2027-01-14T14:00' }],
  })
  const movedItem = moved.items.find(item => item.id === itemId)
  assert.equal(dayKey(movedItem.start), '2027-01-14')
  assert.equal(movedItem.locked, true)

  const replanned = await service.patch('alice', draft.id, {
    version: 2,
    replan: true,
  })
  assert.equal(replanned.week, '2027-01-11')
  assert.equal(replanned.items.find(item => item.id === itemId).start, movedItem.start)
  assert.ok(
    replanned.items.every(
      item => dayKey(item.start) >= '2027-01-11' && dayKey(item.start) <= '2027-01-17',
    ),
  )

  const accepted = await service.accept('alice', draft.id, { version: 3 })
  assert.equal(accepted.status, 'ACTIVE')
  assert.equal(accepted.week, '2027-01-11')
  assert.ok(
    accepted.items.every(
      item => dayKey(item.start) >= '2027-01-11' && dayKey(item.start) <= '2027-01-17',
    ),
  )
})

test('任务覆盖：空任务列表或只提供部分作业任务时会补齐所有已确认作业', async () => {
  const assignments = cloneSampleInput().assignments
  const base = {
    now: '2027-02-08T08:00',
    week: '2027-02-08',
    availability: cloneSampleInput().availability,
    blocked: cloneSampleInput().blocked,
    preferences: cloneSampleInput().preferences,
  }
  const assignmentIds = ['a-db', 'a-softeng']

  const emptyService = new ScheduleService({
    listAssignments: async () => assignments,
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    idFactory: () => 'sched-empty-tasks',
  })
  const empty = await emptyService.generate('alice', { ...base, tasks: [] })
  assert.ok(empty.items.length > 0)
  assert.deepEqual(
    [...new Set(empty.estimates.map(item => item.assignmentId))].sort(),
    assignmentIds,
  )
  assert.ok(empty.estimates.every(item => item.source === 'rules'))

  const partialService = new ScheduleService({
    listAssignments: async () => assignments,
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    idFactory: () => 'sched-partial-tasks',
  })
  const partial = await partialService.generate('alice', {
    ...base,
    tasks: [cloneSampleInput().tasks[0]],
  })
  assert.ok(partial.items.length > 0)
  assert.deepEqual(
    [...new Set(partial.estimates.map(item => item.assignmentId))].sort(),
    assignmentIds,
  )
  assert.ok(
    partial.estimates
      .filter(item => item.assignmentId === 'a-softeng')
      .every(item => item.source === 'rules'),
  )
  assert.ok(
    partial.estimates.some(
      item => item.assignmentId === 'a-db' && item.source === 'provided',
    ),
  )
})
