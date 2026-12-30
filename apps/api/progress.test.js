import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { openDatabase } from './database.js'
import { ProgressService } from './progress/service.js'
import { listCompletedTaskKeys, listCompletedTasks } from './progress/history.js'
import { PgScheduleRepository } from './schedules/repository.js'
import { ScheduleError } from './schedules/scheduler.js'
import { ScheduleService } from './schedules/service.js'
import { ruleBaselineMinutes } from './schedules/planner.js'

test('历史样本仅用可信的原始规则基准，不重复放大个性化估时', () => {
  const task = { estimateSource: 'personalized', estimateMin: 140, baseEstimateMin: 100 }
  assert.equal(ruleBaselineMinutes(task), 100)
  assert.equal(ruleBaselineMinutes({ ...task, baseEstimateMin: null }), null)
  assert.equal(ruleBaselineMinutes({ ...task, estimateSource: 'provided' }), null)
  assert.equal(ruleBaselineMinutes({ estimateSource: 'rules', estimateMin: 100 }), 100)
})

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
  let clock = new Date('2027-02-08T00:50:00.000Z')
  const now = () => new Date(clock)
  const scheduleService = new ScheduleService({
    repository,
    listCompletedTaskKeys: (owner, tx) => listCompletedTaskKeys(database, owner, tx),
    now,
  })
  const progressService = new ProgressService({ database, scheduleRepository: repository, now })
  const owner = randomUUID()
  const input = options.input ?? buildInput(options)
  const draft = await scheduleService.generate(owner, input, {
    assignments: input.assignments,
  })
  clock = new Date('2027-02-08T00:55:00.000Z')
  const accepted = await scheduleService.accept(owner, draft.id, {
    version: draft.version,
  })
  return {
    database,
    repository,
    scheduleService,
    progressService,
    owner,
    draft,
    accepted,
    setClock(value) {
      clock = new Date(value)
    },
  }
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
  // 由服务端按字数生成 195 分钟的规则任务，不能依赖请求体自报来源。
  const input = buildInput()
  delete input.tasks
  input.assignments[0].constraints = '不少于 5850 字'
  const { database, progressService, scheduleService, owner, draft, setClock } = await setup(t, { input })
  assert.equal(draft.estimates[0].source, 'rules')
  const [first, second] = draft.items
  assert.equal(first.minutes, 120)
  assert.equal(second.minutes, 75)
  setClock('2027-02-08T01:30:00.000Z')

  const firstBody = {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 65,
    remainingMinutes: 90,
    status: 'partial',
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

  setClock('2027-02-08T03:05:00.000Z')
  const done = await progressService.record(owner, draft.id, second.id, {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 95,
    remainingMinutes: 0,
    status: 'done',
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
      taskId: first.taskId,
      course: '数据库系统',
      baseEstimateMin: 195,
      actualMinutes: 155,
    },
  )
  assert.ok(completed[0].completedAt)

  // 已完成任务再修改其他时间块也必须显式确认；取消则不改变任何记录。
  await expectCode(
    scheduleService.recover(owner, draft.id, {
      version: 1,
      progressVersion: 3,
      taskId: first.taskId,
      remainingMinutes: 90,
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
  const { progressService, scheduleService, repository, owner, draft, database, setClock } = await setup(t)
  t.after(() => database.close())
  const [first, second] = draft.items
  const base = {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 30,
    remainingMinutes: 60,
    status: 'partial',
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
  // 服务器时钟还在 00:55；请求体伪造一个已开始的 now 也不能绕过时间检查。
  await expectCode(
    progressService.record(owner, draft.id, first.id, {
      ...base,
      now: '2027-02-08T01:30:00.000Z',
    }),
    'BLOCK_NOT_STARTED',
  )
  setClock('2027-02-08T01:30:00.000Z')
  await expectCode(
    progressService.record(owner, draft.id, second.id, base),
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
    progressService.record(draftOwner, draftRecord.id, draftRepoRecord.current.items[0].id, base),
    'SCHEDULE_NOT_ACTIVE',
  )
  const draftSummary = await progressService.get(draftOwner, draftRecord.id)
  assert.equal(draftSummary.items[0].feedback, null)
})

test('记录反馈与确认重排均先锁排期行，再写入或锁定任务版本', async t => {
  const { database, progressService, scheduleService, owner, draft, setClock } = await setup(t)
  const transaction = database.transaction.bind(database)
  const locks = []
  // PGlite 串行执行事务。观察实际发出的 SQL 顺序，避免把串行成功当作并发验证。
  t.mock.method(database, 'transaction', callback => transaction(tx => callback({
    query(sql, ...args) {
      if (/FROM schedules\b.*FOR UPDATE/is.test(sql)) locks.push('schedule')
      if (/INSERT INTO task_progress_versions\b/i.test(sql)) locks.push('task')
      return tx.query(sql, ...args)
    },
  })))
  setClock('2027-02-08T03:30:00.000Z')
  const item = draft.items[0]
  const feedback = await progressService.record(owner, draft.id, item.id, {
    scheduleVersion: 1, revision: 0, actualMinutes: 70, remainingMinutes: 120, status: 'partial',
  })
  assert.deepEqual(locks, ['schedule', 'task'])
  locks.length = 0
  const request = {
    version: 1, taskId: item.taskId, remainingMinutes: 120, progressVersion: feedback.progressVersion,
  }
  const preview = await scheduleService.recover(owner, draft.id, request)
  await scheduleService.recover(owner, draft.id, { ...request, preview }, true)
  assert.deepEqual(locks, ['schedule', 'task'])
})

test('按剩余工时重排：扣除未来已排时间，只追加差额，预览不改排期', async t => {
  const database = await openDatabase()
  t.after(() => database.close())
  const repository = new PgScheduleRepository(database)
  let clock = new Date('2027-02-08T00:50:00.000Z')
  const now = () => new Date(clock)
  const scheduleService = new ScheduleService({
    repository,
    listCompletedTaskKeys: (owner, tx) => listCompletedTaskKeys(database, owner, tx),
    now,
  })
  const progressService = new ProgressService({ database, scheduleRepository: repository, now })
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
  clock = new Date('2027-02-08T00:55:00.000Z')
  await scheduleService.accept(owner, draft.id, { version: draft.version })
  const [first, second] = draft.items
  clock = new Date('2027-02-08T01:30:00.000Z')

  await progressService.record(owner, draft.id, first.id, {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 65,
    remainingMinutes: 90,
    status: 'partial',
  })
  clock = new Date('2027-02-08T01:35:00.000Z')
  const preview = await scheduleService.recover(owner, draft.id, {
    version: 1,
    progressVersion: 1,
    taskId: 't1',
    remainingMinutes: 90,
  })
  assert.equal(preview.version, 1)
  assert.equal(preview.progressVersion, 1)
  assert.equal(preview.futureMinutes, 55)
  assert.equal(preview.extraMinutes, 35)
  assert.equal(preview.items.length, 1)
  const added = preview.items[0]
  assert.equal(added.minutes, 35)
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
  })
  await expectCode(
    scheduleService.recover(owner, draft.id, {
      version: 1,
      progressVersion: 1,
      taskId: 't1',
      remainingMinutes: 90,
      preview,
    }, true),
    'PROGRESS_CONFLICT',
  )

  clock = new Date('2027-02-08T01:45:00.000Z')
  const freshPreview = await scheduleService.recover(owner, draft.id, {
    version: 1,
    progressVersion: 2,
    taskId: 't1',
    remainingMinutes: 85,
  })
  assert.equal(freshPreview.futureMinutes, 45)
  assert.equal(freshPreview.extraMinutes, 40)
  assert.equal(freshPreview.items[0].minutes, 40)

  const confirmed = await scheduleService.recover(owner, draft.id, {
    version: 1,
    progressVersion: 2,
    taskId: 't1',
    remainingMinutes: 85,
    preview: freshPreview,
  }, true)
  assert.equal(confirmed.status, 'ACTIVE')
  assert.equal(confirmed.version, 2)
  assert.equal(confirmed.currentVersion, 2)
  assert.equal(confirmed.progressVersion, 2)
  assert.equal(confirmed.items.length, 3)
  assert.equal(confirmed.items[0].id, first.id)
  assert.equal(confirmed.items[1].id, second.id)
  assert.equal(
    confirmed.items.find(item => item.id !== first.id && item.id !== second.id).minutes,
    40,
  )

  const record = await repository.get(draft.id)
  assert.equal(record.history.length, 2)
  assert.equal(record.input.tasks[0].initialMin, 130)
  assert.equal(record.input.tasks[0].demandVersion, 1)
  const progress = await progressService.get(owner, draft.id)
  assert.equal(progress.scheduleVersion, 2)
  assert.equal(progress.tasks[0].actualMinutes, 70)
  assert.equal(progress.tasks[0].remainingMinutes, 85)
  assert.equal(progress.tasks[0].completed, false)

  // 过期排期版本再次确认也必须 409。
  await expectCode(
    scheduleService.recover(owner, draft.id, {
      version: 1,
      progressVersion: 2,
      taskId: 't1',
      remainingMinutes: 85,
      preview: freshPreview,
    }, true),
    'VERSION_CONFLICT',
  )
})

test('学习反馈：跨周汇总累计实际、最近记录决定剩余工时和完成状态', async t => {
  const { scheduleService, progressService, owner, draft, setClock } = await setup(t, { oneSlot: true })
  assert.equal(draft.items.length, 1)
  assert.equal(draft.items[0].minutes, 60)
  const first = draft.items[0]
  setClock('2027-02-08T01:30:00.000Z')
  await progressService.record(owner, draft.id, first.id, {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 65,
    remainingMinutes: 90,
    status: 'partial',
  })
  const staleWeek1Preview = await scheduleService.recover(owner, draft.id, {
    version: 1,
    progressVersion: 1,
    taskId: 't1',
    remainingMinutes: 90,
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
  await scheduleService.accept(owner, week2.id, { version: week2.version })

  const carried = await progressService.get(owner, week2.id)
  assert.equal(carried.tasks[0].taskId, 't1')
  assert.equal(carried.tasks[0].actualMinutes, 65)
  assert.equal(carried.tasks[0].remainingMinutes, 90)
  assert.equal(carried.tasks[0].hasFeedback, true)

  const next = week2.items[0]
  setClock('2027-02-15T01:30:00.000Z')
  const updated = await progressService.record(owner, week2.id, next.id, {
    scheduleVersion: week2.version,
    revision: 0,
    actualMinutes: 15,
    remainingMinutes: 75,
    status: 'partial',
  })
  assert.equal(updated.tasks[0].actualMinutes, 80)
  assert.equal(updated.tasks[0].remainingMinutes, 75)
  assert.equal(updated.items[0].feedback.effective, true)

  // 第二周修改了同一任务的学习反馈后，第一周的旧重排预览也不能再确认。
  // 第一周的周级 progressVersion 没有变化，必须依靠任务级进度版本来发现。
  await expectCode(
    scheduleService.recover(owner, draft.id, {
      version: 1,
      progressVersion: 1,
      taskId: 't1',
      remainingMinutes: 90,
      preview: staleWeek1Preview,
    }, true),
    'PROGRESS_CONFLICT',
  )

  // 后补修改第一周的记录会增加累计实际，但不能用较早时间块覆盖第二周的剩余工时。
  setClock('2027-02-15T02:00:00.000Z')
  const revised = await progressService.record(owner, draft.id, first.id, {
    scheduleVersion: 1,
    revision: 1,
    actualMinutes: 70,
    remainingMinutes: 80,
    status: 'partial',
  })
  assert.equal(revised.tasks[0].actualMinutes, 85)
  assert.equal(revised.tasks[0].remainingMinutes, 75)
  assert.equal(revised.tasks[0].effectiveScheduleId, week2.id)
})

test('下周生成排期时不再把已完成任务排入', async t => {
  const { progressService, scheduleService, owner, draft, database, setClock } = await setup(t, {
    twoTasks: true,
    oneSlot: true,
  })
  const [first] = draft.items
  assert.equal(first.taskId, 't1')
  assert.equal(first.minutes, 60)
  setClock('2027-02-08T01:05:00.000Z')
  await progressService.record(owner, draft.id, first.id, {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 60,
    remainingMinutes: 0,
    status: 'done',
  })
  // 手填的 t1 声称来源为 rules，仍然只能用于过滤已完成任务。
  assert.equal(draft.estimates[0].source, 'provided')
  assert.deepEqual(await listCompletedTasks(database, owner), [])
  assert.deepEqual((await listCompletedTaskKeys(database, owner)).map(task => task.taskId), ['t1'])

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

test('已完成任务在所有排期入口统一过滤：周查询、部分/全量重排、接受与下一周生成', async t => {
  const input = buildInput({ twoTasks: true, oneSlot: true })
  const { scheduleService, progressService, owner, draft, setClock } = await setup(t, { input })

  const week2Input = {
    ...buildInput({ twoTasks: true, oneSlot: true }),
    week: '2027-02-15',
    availability: [
      {
        id: 'w2-1',
        start: '2027-02-15T09:00:00',
        end: '2027-02-15T11:00:00',
        confidence: 'confirmed',
      },
    ],
  }
  week2Input.assignments[0].dueAt = '2027-02-20T23:59:00'
  const week2 = await scheduleService.generate(owner, week2Input, {
    assignments: week2Input.assignments,
  })
  assert.ok(week2.items.some(item => item.taskId === 't1'))

  setClock('2027-02-08T01:05:00.000Z')
  await progressService.record(owner, draft.id, draft.items[0].id, {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 60,
    remainingMinutes: 0,
    status: 'done',
  })

  const workload = await scheduleService.workload(
    owner, input.week, Date.parse('2027-02-08T01:05:00.000Z'), input.assignments, input.tasks,
  )
  assert.deepEqual(workload.tasks.map(task => task.id), ['t2'])
  const view = await scheduleService.weekView(owner, input.week, input.assignments)
  assert.ok((view.currentGaps ?? []).every(gap => gap.taskId !== 't1'))

  const partial = await scheduleService.patch(owner, week2.id, {
    version: week2.version,
    replan: { days: ['2027-02-15'] },
  })
  assert.ok(!partial.items.some(item => item.taskId === 't1'))
  assert.ok(partial.items.some(item => item.taskId === 't2'))
  assert.deepEqual(partial.estimates.map(task => task.taskId), ['t2'])

  const full = await scheduleService.patch(owner, week2.id, {
    version: partial.version,
    replan: true,
  })
  assert.ok(!full.items.some(item => item.taskId === 't1'))
  assert.ok(full.items.some(item => item.taskId === 't2'))
  assert.deepEqual(full.estimates.map(task => task.taskId), ['t2'])

  const accepted = await scheduleService.accept(owner, week2.id, { version: full.version })
  assert.equal(accepted.status, 'ACTIVE')
  assert.ok(!accepted.items.some(item => item.taskId === 't1'))
})

test('反馈剩余工时超过原估时：确认保留重排需求后，下周生成不丢失 initialMin/demandVersion', async t => {
  const single = buildInput({ oneSlot: false })
  const input = {
    ...single,
    availability: [
      {
        id: 's1',
        start: '2027-02-08T09:00:00',
        end: '2027-02-08T11:00:00',
        confidence: 'confirmed',
      },
    ],
    tasks: [{ ...single.tasks[0], estimateMin: 100, remainingMin: 100 }],
  }
  const { scheduleService, progressService, repository, owner, draft, setClock } = await setup(t, { input })
  assert.equal(draft.items.length, 1)
  assert.equal(draft.items[0].minutes, 100)

  setClock('2027-02-08T04:00:00.000Z')
  const saved = await progressService.record(owner, draft.id, draft.items[0].id, {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 300,
    remainingMinutes: 180,
    status: 'partial',
  })
  assert.equal(saved.tasks[0].remainingMinutes, 180)

  const body = { version: 1, progressVersion: 1, taskId: 't1', remainingMinutes: 180 }
  const preview = await scheduleService.recover(owner, draft.id, body)
  assert.equal(preview.futureMinutes, 0)
  assert.equal(preview.extraMinutes, 180)
  assert.equal(preview.summary.unscheduledMinutes, 180)
  const confirmed = await scheduleService.recover(owner, draft.id, { ...body, preview }, true)
  assert.equal(confirmed.version, 2)
  assert.ok(confirmed.gaps.some(gap => gap.taskId === 't1' && gap.remainingMinutes === 180))
  const stored = await repository.get(draft.id)
  assert.equal(stored.input.tasks[0].initialMin, 280)
  assert.equal(stored.input.tasks[0].remainingMin, 280)
  assert.equal(stored.input.tasks[0].demandVersion, 1)

  // 客户端下周仍然只发送原估时。服务端必须保留本周确认过的 280/180 需求。
  const nextWeekInput = {
    ...input,
    week: '2027-02-15',
    availability: [
      { id: 'w2-1', start: '2027-02-15T09:00:00', end: '2027-02-15T11:00:00', confidence: 'confirmed' },
      { id: 'w2-2', start: '2027-02-15T11:00:00', end: '2027-02-15T13:00:00', confidence: 'confirmed' },
    ],
    tasks: [single.tasks[0]],
  }
  const next = await scheduleService.generate(owner, nextWeekInput, {
    assignments: nextWeekInput.assignments,
  })
  assert.equal(next.week, '2027-02-15')
  assert.ok(next.items.every(item => item.taskId === 't1'))
  assert.equal(next.items.reduce((sum, item) => sum + item.minutes, 0), 180)
  const estimate = next.estimates.find(task => task.taskId === 't1')
  assert.equal(estimate.remainingMin, 180)
})

test('历史样本严格认可规则基线：手工估时任务完成后不再排期，也不进入 listCompletedTasks', async t => {
  const base = buildInput({ oneSlot: true })
  const input = {
    ...base,
    tasks: [
      {
        ...base.tasks[0],
        estimateMin: 100,
        remainingMin: 60,
        estimateSource: 'provided',
        estimateBasis: '手工估时',
        baseEstimateMin: 100,
      },
    ],
  }
  const { scheduleService, progressService, owner, draft, database, setClock } = await setup(t, { input })
  assert.equal(draft.items[0].minutes, 60)

  setClock('2027-02-08T01:05:00.000Z')
  await progressService.record(owner, draft.id, draft.items[0].id, {
    scheduleVersion: 1,
    revision: 0,
    actualMinutes: 60,
    remainingMinutes: 0,
    status: 'done',
  })

  // 无论客户端怎么伪造 baseEstimateMin，手工估时都不能进入历史样本。
  assert.deepEqual(await listCompletedTasks(database, owner), [])
  const keys = await listCompletedTaskKeys(database, owner)
  assert.deepEqual(keys.map(task => task.taskId), ['t1'])

  const workload = await scheduleService.workload(
    owner, input.week, Date.parse('2027-02-08T01:05:00.000Z'), input.assignments, input.tasks,
  )
  assert.deepEqual(workload.tasks, [])

  const nextWeekInput = {
    ...input,
    week: '2027-02-15',
    assignments: [{ ...base.assignments[0], dueAt: '2027-02-20T23:59:00' }],
    availability: [
      {
        id: 'w2-1',
        start: '2027-02-15T09:00:00',
        end: '2027-02-15T11:00:00',
        confidence: 'confirmed',
      },
    ],
    tasks: [{ ...input.tasks[0], remainingMin: 40, baseEstimateMin: 100 }],
  }
  await expectCode(
    scheduleService.generate(owner, nextWeekInput, { assignments: nextWeekInput.assignments }),
    'NO_WEEK_WORK',
    422,
  )
})

test('真实进度查询：规则 100 → 个性化 140 → 反馈还需 90 → 完成入历史，基准仍为 100 且同一任务只有一条样本', async t => {
  const database = await openDatabase()
  t.after(() => database.close())
  const repository = new PgScheduleRepository(database)
  let clock = new Date('2027-03-01T00:00:00.000Z')
  const now = () => new Date(clock)
  const scheduleService = new ScheduleService({
    repository,
    now,
    listCompletedTasks,
    historyDatabase: database,
    listCompletedTaskKeys: (owner, tx) => listCompletedTaskKeys(database, owner, tx),
  })
  const progressService = new ProgressService({ database, scheduleRepository: repository, now })
  const owner = randomUUID()
  const preferences = { bufferRatio: 0, minChunk: 15, maxChunk: 120 }
  const assignment = (id, title = '首页原型') => ({
    id, course: '交互设计', title, dueAt: '2027-03-20T23:59:00',
    deliverable: 'Figma 原型', constraints: '', status: 'confirmed',
  })

  // 用真实的 schedule/progress 写入三条已完成样本：基准 100，实际 120/150/140。
  const seedAssignments = [assignment('old-a'), assignment('old-b'), assignment('old-c')]
  const seedDraft = await scheduleService.generate(owner, {
    week: '2027-03-01',
    availability: [{ start: '2027-03-01T09:00', end: '2027-03-01T18:00', confidence: 'confirmed' }],
    preferences,
  }, { assignments: seedAssignments })
  assert.deepEqual(seedDraft.estimates.map(e => e.estimateMin), [100, 100, 100])
  await scheduleService.accept(owner, seedDraft.id, { version: seedDraft.version })
  clock = new Date('2027-03-01T12:00:00.000Z')
  for (const [index, actualMinutes] of [120, 150, 140].entries()) {
    const task = seedDraft.estimates[index]
    const item = seedDraft.items.find(row => row.taskId === task.taskId)
    await progressService.record(owner, seedDraft.id, item.id, {
      scheduleVersion: seedDraft.version,
      revision: 0,
      actualMinutes,
      remainingMinutes: 0,
      status: 'done',
    })
  }
  const seeded = await listCompletedTasks(database, owner)
  assert.equal(seeded.length, 3)
  assert.ok(seeded.every(row => row.baseEstimateMin === 100))

  // 同一份真实历史让新任务从规则 100 得到个性化 140。
  clock = new Date('2027-03-08T00:00:00.000Z')
  const target = assignment('target')
  const draft = await scheduleService.generate(owner, {
    week: '2027-03-08',
    usePersonalized: true,
    availability: [{ start: '2027-03-08T09:00', end: '2027-03-08T10:00', confidence: 'confirmed' }],
    preferences,
  }, { assignments: [target] })
  const targetTask = draft.estimates[0]
  assert.equal(targetTask.estimateMin, 140)
  assert.equal(targetTask.baseEstimateMin, 100)
  assert.equal(targetTask.estimateSource, 'personalized')
  assert.equal(targetTask.sampleCount, 3)
  assert.equal(draft.summary.scheduledMinutes, 60)
  await scheduleService.accept(owner, draft.id, { version: draft.version })

  clock = new Date('2027-03-08T01:20:00.000Z')
  const partial = await progressService.record(owner, draft.id, draft.items[0].id, {
    scheduleVersion: draft.version,
    revision: 0,
    actualMinutes: 65,
    remainingMinutes: 90,
    status: 'partial',
  })
  assert.equal(partial.tasks[0].actualMinutes, 65)
  assert.equal(partial.tasks[0].remainingMinutes, 90)

  // 完成后入历史：同一任务的基准仍来自原始规则 100，而不是个性化的 140。
  const done = await progressService.record(owner, draft.id, draft.items[0].id, {
    scheduleVersion: draft.version,
    revision: 1,
    actualMinutes: 65,
    remainingMinutes: 0,
    status: 'done',
  })
  assert.equal(done.tasks[0].completed, true)
  const completed = await listCompletedTasks(database, owner)
  const targetRows = completed.filter(row => row.assignmentId === 'target')
  assert.equal(targetRows.length, 1)
  assert.equal(targetRows[0].baseEstimateMin, 100)
  assert.equal(targetRows[0].actualMinutes, 65)
  const targetKeys = (await listCompletedTaskKeys(database, owner))
    .filter(key => key.assignmentId === 'target')
  assert.equal(targetKeys.length, 1)
  const stored = await repository.get(draft.id)
  assert.equal(stored.input.tasks[0].baseEstimateMin, 100)
  assert.equal(stored.input.tasks[0].estimateMin, 140)
})

test('用例 06 回归：已投入 65、还需 90、未来已有 30 时只追加 60', async t => {
  const database = await openDatabase()
  t.after(() => database.close())
  const repository = new PgScheduleRepository(database)
  let clock = new Date('2027-02-14T00:50:00.000Z') // 周日 08:50（北京时间）
  const now = () => new Date(clock)
  const scheduleService = new ScheduleService({
    repository,
    now,
    listCompletedTaskKeys: (owner, tx) => listCompletedTaskKeys(database, owner, tx),
  })
  const progressService = new ProgressService({ database, scheduleRepository: repository, now })
  const owner = randomUUID()
  const assignment = {
    id: 'demo-06', course: '数据库系统', title: 'SQL 查询优化',
    dueAt: '2027-02-14T21:00:00+08:00', deliverable: '分析报告', constraints: '10页',
    status: 'confirmed',
  }
  const draft = await scheduleService.generate(owner, {
    week: '2027-02-08',
    availability: [
      { id: 'progress-1', start: '2027-02-14T09:00', end: '2027-02-14T09:40', confidence: 'confirmed' },
      { id: 'progress-2', start: '2027-02-14T09:40', end: '2027-02-14T10:50', confidence: 'confirmed' },
      { id: 'progress-3', start: '2027-02-14T11:00', end: '2027-02-14T12:00', confidence: 'confirmed' },
    ],
    preferences: { minChunk: 15, maxChunk: 60, bufferRatio: 0 },
  }, { assignments: [assignment] })
  assert.equal(draft.estimates[0].estimateMin, 100)
  assert.equal(draft.summary.scheduledMinutes, 100)
  assert.deepEqual(
    [...draft.items].sort((a, b) => Date.parse(a.start) - Date.parse(b.start)).map(item => item.minutes),
    [40, 60],
  )
  await scheduleService.accept(owner, draft.id, { version: draft.version })

  clock = new Date('2027-02-14T02:10:00.000Z') // 周日 10:10（北京时间）
  const saved = await progressService.record(owner, draft.id, draft.items[0].id, {
    scheduleVersion: draft.version,
    revision: 0,
    actualMinutes: 65,
    remainingMinutes: 90,
    status: 'partial',
  })
  assert.equal(saved.tasks[0].actualMinutes, 65)
  assert.equal(saved.tasks[0].remainingMinutes, 90)

  const body = {
    version: 1,
    progressVersion: 1,
    taskId: draft.estimates[0].taskId,
    remainingMinutes: 90,
  }
  const preview = await scheduleService.recover(owner, draft.id, body)
  assert.equal(preview.futureMinutes, 30, '09:40–10:40 的时间块还剩 30 分钟可用')
  assert.equal(preview.extraMinutes, 60)
  assert.equal(preview.changed, true)
  assert.equal(preview.items.length, 1)
  assert.equal(preview.items[0].minutes, 60)

  const confirmed = await scheduleService.recover(owner, draft.id, { ...body, preview }, true)
  assert.equal(confirmed.version, 2)
  assert.equal(confirmed.status, 'ACTIVE')
  assert.equal(confirmed.items.length, 3)
  assert.equal(
    confirmed.items.filter(item => item.taskId === draft.estimates[0].taskId)
      .reduce((sum, item) => sum + item.minutes, 0),
    160,
  )
})
