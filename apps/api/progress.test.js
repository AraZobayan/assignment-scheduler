import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { openDatabase } from './database.js'
import { ProgressService } from './progress/service.js'
import { listCompletedTasks } from './progress/history.js'
import { PgScheduleRepository } from './schedules/repository.js'
import { ScheduleError } from './schedules/scheduler.js'
import { ScheduleService } from './schedules/service.js'

function buildInput({ twoTasks = false, oneSlot = false } = {}) {
  const tasks = twoTasks
    ? [
        {
          id: 't1',
          assignmentId: 'a1',
          title: '数据库设计',
          estimateMin: 120,
          remainingMin: 120,
          risk: 'normal',
          estimateSource: 'rules',
          estimateBasis: '规则估算',
        },
        {
          id: 't2',
          assignmentId: 'a1',
          title: '查询实现',
          estimateMin: 60,
          remainingMin: 60,
          risk: 'normal',
          estimateSource: 'rules',
          estimateBasis: '规则估算',
        },
      ]
    : [
        {
          id: 't1',
          assignmentId: 'a1',
          title: '数据库设计',
          estimateMin: 195,
          remainingMin: 195,
          risk: 'normal',
          estimateSource: 'rules',
          estimateBasis: '规则估算',
        },
      ]
  const assignments = [
    {
      id: 'a1',
      course: '数据库系统',
      title: '课程报告',
      dueAt: '2027-02-20T23:59:00',
      deliverable: 'PDF 文档',
      constraints: '不少于 3000 字',
      status: 'confirmed',
    },
  ]
  return {
    week: '2027-02-08',
    assignments,
    availability: oneSlot
      ? [
          {
            id: 's1',
            start: '2027-02-08T09:00:00',
            end: '2027-02-08T10:00:00',
            confidence: 'confirmed',
          },
        ]
      : [
          {
            id: 's1',
            start: '2027-02-08T09:00:00',
            end: '2027-02-08T11:00:00',
            confidence: 'confirmed',
          },
          {
            id: 's2',
            start: '2027-02-08T11:00:00',
            end: '2027-02-08T13:00:00',
            confidence: 'confirmed',
          },
        ],
    preferences: { bufferRatio: 0, minChunk: 15, maxChunk: 120 },
    tasks,
  }
}

async function setup(t, options = {}) {
  const database = await openDatabase()
  t.after(() => database.close())
  const repository = new PgScheduleRepository(database)
  const scheduleService = new ScheduleService({
    repository,
    listCompletedTasks: owner => listCompletedTasks(database, owner),
    now: () => new Date('2027-02-08T00:50:00.000Z'),
  })
  const progressService = new ProgressService({ database, scheduleRepository: repository })
  const owner = randomUUID()
  const input = buildInput(options)
  const draft = await scheduleService.generate(owner, input, {
    assignments: input.assignments,
  })
  const accepted = await scheduleService.accept(owner, draft.id, {
    version: draft.version,
    now: '2027-02-08T00:55:00.000Z',
  })
  return { database, repository, scheduleService, progressService, owner, draft, accepted }
}

async function expectCode(promise, code, statusCode = 409) {
  await assert.rejects(
    promise,
    error => {
      assert.ok(error instanceof ScheduleError, `应抛出 ScheduleError，实际：${error}`)
      assert.equal(error.code, code)
      assert.equal(error.statusCode, statusCode)
      return true
    },
  )
}

test('学习反馈：累计投入、幂等重提、修改记录与完成任务汇总', async t => {
  const { database, progressService, owner, draft } = await setup(t)
  const [first, second] = draft.items
  assert.equal(first.minutes, 120)
  assert.equal(second.minutes, 75)

  const firstBody = {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 65,
    remainingMinutes: 90,
    status: 'partial',
    now: '2027-02-08T01:30:00.000Z',
  }
  const saved = await progressService.record(owner, draft.id, first.id, firstBody)
  assert.equal(saved.progressVersion, 1)
  assert.equal(saved.tasks[0].actualMinutes, 65)
  assert.equal(saved.tasks[0].remainingMinutes, 90)
  assert.equal(saved.tasks[0].completed, false)
  assert.equal(saved.items[0].feedback.actualMinutes, 65)

  const repeated = await progressService.record(owner, draft.id, first.id, firstBody)
  assert.equal(repeated.progressVersion, 1)
  assert.equal(repeated.tasks[0].actualMinutes, 65)

  const edited = await progressService.record(owner, draft.id, first.id, {
    ...firstBody,
    revision: 1,
    actualMinutes: 60,
  })
  assert.equal(edited.progressVersion, 2)
  assert.equal(edited.tasks[0].actualMinutes, 60)
  assert.equal(edited.tasks[0].remainingMinutes, 90)

  const done = await progressService.record(owner, draft.id, second.id, {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 95,
    remainingMinutes: 0,
    status: 'done',
    now: '2027-02-08T03:05:00.000Z',
  })
  assert.equal(done.progressVersion, 3)
  assert.equal(done.tasks[0].actualMinutes, 155)
  assert.equal(done.tasks[0].remainingMinutes, 0)
  assert.equal(done.tasks[0].completed, true)
  assert.equal(done.tasks[0].effectiveBlockId, second.id)
  assert.equal(done.tasks[0].hasFeedback, true)

  const completed = await listCompletedTasks(database, owner)
  assert.equal(completed.length, 1)
  assert.deepEqual(
    {
      assignmentId: completed[0].assignmentId,
      taskId: completed[0].taskId,
      course: completed[0].course,
      baseEstimateMin: completed[0].baseEstimateMin,
      actualMinutes: completed[0].actualMinutes,
    },
    {
      assignmentId: 'a1',
      taskId: 't1',
      course: '数据库系统',
      baseEstimateMin: 195,
      actualMinutes: 155,
    },
  )
  assert.ok(completed[0].completedAt)

  // 已完成任务再修改其他时间块也必须显式确认；取消则不改变任何记录。
  await expectCode(
    progressService.previewRecovery(owner, draft.id, {
      scheduleVersion: 1,
      progressVersion: 3,
      taskId: 't1',
      remainingMinutes: 90,
      now: '2027-02-08T03:10:00.000Z',
    }),
    'TASK_COMPLETED',
  )
  await expectCode(
    progressService.record(owner, draft.id, second.id, {
      scheduleVersion: 1,
      revision: 1,
      actualMinutes: 100,
      remainingMinutes: 15,
      status: 'partial',
      now: '2027-02-08T03:10:00.000Z',
    }),
    'COMPLETION_CONFIRMATION_REQUIRED',
  )

  const changed = await progressService.record(owner, draft.id, second.id, {
    scheduleVersion: 1,
    revision: 1,
    actualMinutes: 100,
    remainingMinutes: 15,
    status: 'partial',
    confirmCompleted: true,
    now: '2027-02-08T03:10:00.000Z',
  })
  assert.equal(changed.progressVersion, 4)
  assert.equal(changed.tasks[0].actualMinutes, 160)
  assert.equal(changed.tasks[0].remainingMinutes, 15)
  assert.equal(changed.tasks[0].completed, false)
  assert.equal((await listCompletedTasks(database, owner)).length, 0)

  const fetched = await progressService.get(owner, draft.id)
  assert.equal(fetched.progressVersion, 4)
  assert.equal(fetched.scheduleVersion, 1)
  assert.equal(fetched.items[0].feedback.actualMinutes, 60)
  assert.equal(fetched.items[1].feedback.remainingMinutes, 15)
})

test('学习反馈：输入校验、未开始时间块、版本冲突和用户隔离', async t => {
  const { progressService, scheduleService, repository, owner, draft, database } = await setup(t)
  t.after(() => database.close())
  const [first, second] = draft.items
  const base = {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 30,
    remainingMinutes: 60,
    status: 'partial',
    now: '2027-02-08T01:30:00.000Z',
  }

  await expectCode(progressService.record(randomUUID(), draft.id, first.id, base), 'SCHEDULE_NOT_FOUND', 404)
  await expectCode(
    progressService.record(owner, draft.id, 'missing-item', base),
    'ITEM_NOT_FOUND',
    404,
  )
  await expectCode(
    progressService.record(owner, draft.id, first.id, { ...base, status: 'bogus' }),
    'VALIDATION_ERROR',
    400,
  )
  await expectCode(
    progressService.record(owner, draft.id, first.id, { ...base, actualMinutes: 1.5 }),
    'VALIDATION_ERROR',
    400,
  )
  await expectCode(
    progressService.record(owner, draft.id, first.id, { ...base, actualMinutes: 0 }),
    'VALIDATION_ERROR',
    400,
  )
  await expectCode(
    progressService.record(owner, draft.id, first.id, {
      ...base,
      status: 'done',
      actualMinutes: 60,
      remainingMinutes: 5,
    }),
    'VALIDATION_ERROR',
    400,
  )
  await expectCode(
    progressService.record(owner, draft.id, first.id, {
      ...base,
      status: 'skipped',
      actualMinutes: 5,
    }),
    'VALIDATION_ERROR',
    400,
  )
  await expectCode(
    progressService.record(owner, draft.id, first.id, { ...base, remainingMinutes: 481 }),
    'VALIDATION_ERROR',
    400,
  )
  await expectCode(
    progressService.record(owner, draft.id, first.id, { ...base, scheduleVersion: 99 }),
    'VERSION_CONFLICT',
  )
  await expectCode(
    progressService.record(owner, draft.id, first.id, {
      ...base,
      now: '2027-02-08T00:00:00.000Z',
    }),
    'BLOCK_NOT_STARTED',
  )
  await expectCode(
    progressService.record(owner, draft.id, second.id, {
      ...base,
      now: '2027-02-08T01:30:00.000Z',
    }),
    'BLOCK_NOT_STARTED',
  )
  await expectCode(
    progressService.record(owner, draft.id, first.id, { ...base, revision: 1 }),
    'PROGRESS_REVISION_CONFLICT',
  )

  // 草稿可以查看空汇总，但不能记录反馈。
  const draftOwner = randomUUID()
  const input = buildInput()
  const draftRecord = await scheduleService.generate(draftOwner, input, {
    assignments: input.assignments,
  })
  const draftRepoRecord = await repository.get(draftRecord.id)
  await expectCode(
    progressService.record(draftOwner, draftRecord.id, draftRepoRecord.current.items[0].id, {
      ...base,
      now: '2027-02-08T02:00:00.000Z',
    }),
    'SCHEDULE_NOT_ACTIVE',
  )
  const draftSummary = await progressService.get(draftOwner, draftRecord.id)
  assert.equal(draftSummary.items[0].feedback, null)
})

test('按剩余工时重排：扣除未来已排时间，只追加差额，预览不改排期', async t => {
  const database = await openDatabase()
  t.after(() => database.close())
  const repository = new PgScheduleRepository(database)
  const scheduleService = new ScheduleService({ repository })
  const progressService = new ProgressService({ database, scheduleRepository: repository })
  const owner = randomUUID()
  const input = {
    week: '2027-02-08',
    assignments: [
      {
        id: 'a1',
        course: '数据库系统',
        title: '课程报告',
        dueAt: '2027-02-20T23:59:00',
        deliverable: 'PDF 文档',
        constraints: '不少于 3000 字',
        status: 'confirmed',
      },
    ],
    availability: [
      { id: 's1', start: '2027-02-08T09:00:00', end: '2027-02-08T10:00:00', confidence: 'confirmed' },
      { id: 's2', start: '2027-02-08T10:00:00', end: '2027-02-08T10:30:00', confidence: 'confirmed' },
      { id: 's3', start: '2027-02-08T10:30:00', end: '2027-02-08T12:30:00', confidence: 'confirmed' },
    ],
    preferences: { bufferRatio: 0, minChunk: 15, maxChunk: 120 },
    tasks: [
      {
        id: 't1',
        assignmentId: 'a1',
        title: '数据库设计',
        estimateMin: 90,
        remainingMin: 90,
        risk: 'normal',
        estimateSource: 'rules',
        estimateBasis: '规则估算',
      },
    ],
  }
  const draft = await scheduleService.generate(owner, input, { assignments: input.assignments })
  assert.deepEqual(draft.items.map(item => item.minutes), [60, 30])
  await scheduleService.accept(owner, draft.id, {
    version: draft.version,
    now: '2027-02-08T00:55:00.000Z',
  })
  const [first, second] = draft.items

  await progressService.record(owner, draft.id, first.id, {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 65,
    remainingMinutes: 90,
    status: 'partial',
    now: '2027-02-08T01:30:00.000Z',
  })
  const preview = await progressService.previewRecovery(owner, draft.id, {
    scheduleVersion: 1,
    progressVersion: 1,
    taskId: 't1',
    remainingMinutes: 90,
    now: '2027-02-08T01:35:00.000Z',
  })
  assert.equal(preview.scheduleVersion, 1)
  assert.equal(preview.progressVersion, 1)
  assert.deepEqual(preview.removedItemIds, [])
  assert.equal(preview.existingFutureMinutes, 30)
  assert.equal(preview.additionalMinutes, 60)
  assert.equal(preview.items.length, 3)
  assert.equal(preview.items[0].id, first.id)
  assert.equal(preview.items[1].id, second.id)
  assert.equal(preview.items[1].minutes, 30)
  const added = preview.items.find(item => item.id !== first.id && item.id !== second.id)
  assert.ok(added)
  assert.equal(added.minutes, 60)
  assert.equal(new Date(added.start).toISOString(), '2027-02-08T02:30:00.000Z')

  // 预览只是计算，不能修改当前排期。
  const unchanged = await scheduleService.get(owner, draft.id)
  assert.equal(unchanged.currentVersion, 1)
  assert.equal(unchanged.items.length, 2)
  assert.equal(unchanged.items[1].id, second.id)

  // 预览后学习反馈又发生变化：必须拒绝旧预览的确认。
  await progressService.record(owner, draft.id, first.id, {
    scheduleVersion: 1,
    revision: 1,
    actualMinutes: 70,
    remainingMinutes: 85,
    status: 'partial',
    now: '2027-02-08T01:40:00.000Z',
  })
  await expectCode(
    progressService.confirmRecovery(owner, draft.id, {
      scheduleVersion: 1,
      progressVersion: 1,
      taskId: 't1',
      remainingMinutes: 90,
      now: '2027-02-08T01:45:00.000Z',
    }),
    'PROGRESS_CONFLICT',
  )

  const freshPreview = await progressService.previewRecovery(owner, draft.id, {
    scheduleVersion: 1,
    progressVersion: 2,
    taskId: 't1',
    remainingMinutes: 85,
    now: '2027-02-08T01:45:00.000Z',
  })
  const addedFresh = freshPreview.items.find(
    item => item.id !== first.id && item.id !== second.id,
  )
  assert.equal(freshPreview.existingFutureMinutes, 30)
  assert.equal(freshPreview.additionalMinutes, 55)
  assert.equal(addedFresh.minutes, 55)

  const confirmed = await progressService.confirmRecovery(owner, draft.id, {
    scheduleVersion: 1,
    progressVersion: 2,
    taskId: 't1',
    remainingMinutes: 85,
    now: '2027-02-08T01:50:00.000Z',
  })
  assert.equal(confirmed.status, 'ACTIVE')
  assert.equal(confirmed.version, 2)
  assert.equal(confirmed.currentVersion, 2)
  assert.equal(confirmed.progressVersion, 2)
  assert.equal(confirmed.items.length, 3)
  assert.equal(confirmed.items[0].id, first.id)
  assert.equal(confirmed.items[1].id, second.id)
  assert.equal(
    confirmed.items.find(item => item.id !== first.id && item.id !== second.id).minutes,
    55,
  )

  const record = await repository.get(draft.id)
  assert.equal(record.history.length, 2)
  assert.equal(record.input.tasks[0].remainingMin, 85)
  const progress = await progressService.get(owner, draft.id)
  assert.equal(progress.scheduleVersion, 2)
  assert.equal(progress.tasks[0].actualMinutes, 70)
  assert.equal(progress.tasks[0].remainingMinutes, 85)
  assert.equal(progress.tasks[0].completed, false)

  // 过期排期版本再次确认也必须 409。
  await expectCode(
    progressService.confirmRecovery(owner, draft.id, {
      scheduleVersion: 1,
      progressVersion: 2,
      taskId: 't1',
      remainingMinutes: 85,
      now: '2027-02-08T01:55:00.000Z',
    }),
    'VERSION_CONFLICT',
  )
})

test('学习反馈：跨周汇总累计实际、最近记录决定剩余工时和完成状态', async t => {
  const { scheduleService, progressService, owner, draft } = await setup(t, { oneSlot: true })
  assert.equal(draft.items.length, 1)
  assert.equal(draft.items[0].minutes, 60)
  const first = draft.items[0]
  await progressService.record(owner, draft.id, first.id, {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 65,
    remainingMinutes: 90,
    status: 'partial',
    now: '2027-02-08T01:30:00.000Z',
  })

  const base = buildInput()
  const week2Input = {
    ...base,
    week: '2027-02-15',
    assignments: [
      {
        ...base.assignments[0],
        dueAt: '2027-02-20T23:59:00',
      },
    ],
    availability: [
      {
        id: 'w2-1',
        start: '2027-02-15T09:00:00',
        end: '2027-02-15T11:00:00',
        confidence: 'confirmed',
      },
    ],
  }
  const week2 = await scheduleService.generate(owner, week2Input, {
    assignments: week2Input.assignments,
  })
  assert.equal(week2.items.length, 1)
  assert.equal(week2.items[0].minutes, 120)
  await scheduleService.accept(owner, week2.id, {
    version: week2.version,
    now: '2027-02-08T00:55:00.000Z',
  })

  const carried = await progressService.get(owner, week2.id)
  assert.equal(carried.tasks[0].taskId, 't1')
  assert.equal(carried.tasks[0].actualMinutes, 65)
  assert.equal(carried.tasks[0].remainingMinutes, 90)
  assert.equal(carried.tasks[0].hasFeedback, true)

  const next = week2.items[0]
  const updated = await progressService.record(owner, week2.id, next.id, {
    scheduleVersion: week2.version,
    revision: 0,
    actualMinutes: 15,
    remainingMinutes: 75,
    status: 'partial',
    now: '2027-02-15T01:30:00.000Z',
  })
  assert.equal(updated.tasks[0].actualMinutes, 80)
  assert.equal(updated.tasks[0].remainingMinutes, 75)
  assert.equal(updated.items[0].feedback.effective, true)

  // 后补修改第一周的记录会增加累计实际，但不能用较早时间块覆盖第二周的剩余工时。
  const revised = await progressService.record(owner, draft.id, first.id, {
    scheduleVersion: 1,
    revision: 1,
    actualMinutes: 70,
    remainingMinutes: 80,
    status: 'partial',
    now: '2027-02-15T02:00:00.000Z',
  })
  assert.equal(revised.tasks[0].actualMinutes, 85)
  assert.equal(revised.tasks[0].remainingMinutes, 75)
  assert.equal(revised.tasks[0].effectiveScheduleId, week2.id)
})

test('下周生成排期时不再把已完成任务排入', async t => {
  const { progressService, scheduleService, owner, draft, database } = await setup(t, {
    twoTasks: true,
    oneSlot: true,
  })
  const [first] = draft.items
  assert.equal(first.taskId, 't1')
  assert.equal(first.minutes, 60)
  await progressService.record(owner, draft.id, first.id, {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 60,
    remainingMinutes: 0,
    status: 'done',
    now: '2027-02-08T01:05:00.000Z',
  })
  const completed = await listCompletedTasks(database, owner)
  assert.deepEqual(completed.map(task => task.taskId), ['t1'])

  const input = buildInput({ twoTasks: true })
  input.week = '2027-02-15'
  input.assignments[0].dueAt = '2027-02-20T23:59:00'
  input.availability[0].start = '2027-02-15T09:00:00'
  input.availability[0].end = '2027-02-15T11:00:00'
  input.availability[1].start = '2027-02-15T11:00:00'
  input.availability[1].end = '2027-02-15T13:00:00'
  const next = await scheduleService.generate(owner, input, {
    assignments: input.assignments,
  })
  assert.equal(next.week, '2027-02-15')
  assert.ok(next.items.length > 0)
  assert.ok(next.items.every(item => item.taskId === 't2'))
  assert.deepEqual(
    next.estimates.map(task => task.taskId),
    ['t2'],
  )
})
