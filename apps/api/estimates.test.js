import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PERSONALIZED_ESTIMATE_CONFIG,
  personalizeEstimate,
} from './schedules/estimates.js'
import { planTasksForAssignments } from './schedules/planner.js'
import { MemoryScheduleRepository, ScheduleService } from './schedules/service.js'
import { sameWorkload } from './schedules/workload.js'
import { replay } from '../../eval/personalized-estimate-replay.mjs'

const COURSE = '交互设计'
const AS_OF = '2030-02-01T00:00:00.000Z'
const WEEK = '2030-01-07'
const NOW = '2030-01-07T00:00:00.000Z'
const AVAILABILITY = [{ start: '2030-01-07T09:00', end: '2030-01-07T18:00', confidence: 'confirmed' }]

function sampleHistory() {
  return [120, 150, 140].map((actualMinutes, index) => ({
    assignmentId: `old-assignment-${index + 1}`,
    taskId: `old-task-${index + 1}`,
    course: COURSE,
    baseEstimateMin: 100,
    actualMinutes,
    completedAt: `2030-01-0${index + 1}T11:00:00.000Z`,
  }))
}

function newAssignment(overrides = {}) {
  return {
    id: 'a-new',
    course: COURSE,
    title: '首页原型',
    dueAt: '2030-01-12T23:59',
    deliverable: 'Figma 原型',
    constraints: '',
    status: 'confirmed',
    ...overrides,
  }
}

function createService({
  history = sampleHistory(),
  assignments = [newAssignment()],
  listCompletedTasks = async () => history,
  now = NOW,
  repository = new MemoryScheduleRepository(),
} = {}) {
  const service = new ScheduleService({
    repository,
    now: () => new Date(now),
    listAssignments: async () => assignments,
    ...(listCompletedTasks ? { listCompletedTasks } : {}),
  })
  return { service, repository, assignments }
}

test('personalizeEstimate：同课程三次样本得 1.40 中位比并四舍五入到 5 分钟', () => {
  const result = personalizeEstimate(100, `  ${COURSE}  `, sampleHistory(), { asOf: AS_OF })
  assert.equal(result.baseEstimateMin, 100)
  assert.equal(result.estimateMin, 140)
  assert.equal(result.sampleCount, 3)
  assert.equal(result.factor, 1.4)
  assert.equal(result.estimateSource, 'personalized')
  assert.equal(result.fallbackReason, null)
  assert.equal(result.minimumSampleCount, 3)
  assert.equal(result.estimateBasis, '交互设计 · 近 3 次用时中位比 1.40 · 规则 100 分钟 → 采用 140 分钟')
  assert.equal(planTasksForAssignments([newAssignment()])[0].estimateMin, 100, '演示基准应由规则 planner 产生')
})

test('personalizeEstimate：其他课程、他人、手工、未完成和缺失/非正数记录不改变结果', () => {
  const rows = [
    ...sampleHistory(),
    {
      assignmentId: 'other-course', taskId: 'other-course-task', course: '数据库',
      baseEstimateMin: 100, actualMinutes: 900, completedAt: '2030-02-01T11:00:00.000Z',
    },
    {
      assignmentId: 'other-user', taskId: 'other-user-task', course: COURSE, ownerId: 'bob',
      baseEstimateMin: 100, actualMinutes: 900, completedAt: '2030-02-02T11:00:00.000Z',
    },
    {
      assignmentId: 'manual', taskId: 'manual-task', course: COURSE, estimateSource: 'provided',
      baseEstimateMin: 100, actualMinutes: 900, completedAt: '2030-02-03T11:00:00.000Z',
    },
    {
      assignmentId: 'partial', taskId: 'partial-task', course: COURSE, status: 'partial',
      baseEstimateMin: 100, actualMinutes: 900, completedAt: '2030-02-04T11:00:00.000Z',
    },
    {
      assignmentId: 'zero-base', taskId: 'zero-base-task', course: COURSE,
      baseEstimateMin: 0, actualMinutes: 100, completedAt: '2030-02-05T11:00:00.000Z',
    },
    {
      assignmentId: 'zero-actual', taskId: 'zero-actual-task', course: COURSE,
      baseEstimateMin: 100, actualMinutes: 0, completedAt: '2030-02-06T11:00:00.000Z',
    },
    {
      assignmentId: 'negative', taskId: 'negative-task', course: COURSE,
      baseEstimateMin: -1, actualMinutes: -5, completedAt: '2030-02-07T11:00:00.000Z',
    },
    {
      assignmentId: 'missing-actual', taskId: 'missing-actual-task', course: COURSE,
      baseEstimateMin: 100, completedAt: '2030-02-08T11:00:00.000Z',
    },
    {
      assignmentId: 'missing-base', taskId: 'missing-base-task', course: COURSE,
      actualMinutes: 100, completedAt: '2030-02-09T11:00:00.000Z',
    },
  ]
  const result = personalizeEstimate(100, COURSE, rows, { ownerId: 'alice', asOf: AS_OF })
  assert.equal(result.estimateMin, 140)
  assert.equal(result.sampleCount, 3)
  assert.equal(result.factor, 1.4)
  assert.equal(result.estimateSource, 'personalized')
})

test('personalizeEstimate：0/2 条回退规则并注明样本不足，3 条才提供建议', () => {
  const all = sampleHistory()
  const empty = personalizeEstimate(100, COURSE, [], { asOf: AS_OF })
  assert.equal(empty.estimateMin, 100)
  assert.equal(empty.sampleCount, 0)
  assert.equal(empty.factor, 1)
  assert.equal(empty.estimateSource, 'rules')
  assert.equal(empty.fallbackReason, 'insufficient_samples')
  assert.match(empty.estimateBasis, /已有 0 条完成记录，满 3 条后提供建议/)

  const two = personalizeEstimate(100, COURSE, all.slice(0, 2), { asOf: AS_OF })
  assert.equal(two.estimateMin, 100)
  assert.equal(two.sampleCount, 2)
  assert.equal(two.factor, 1)
  assert.equal(two.estimateSource, 'rules')
  assert.equal(two.fallbackReason, 'insufficient_samples')
  assert.match(two.estimateBasis, /已有 2 条完成记录，满 3 条后提供建议/)

  const three = personalizeEstimate(100, COURSE, [...all.slice(0, 2), {
    ...all[2],
    taskId: 'another-task',
    actualMinutes: 140,
  }], { asOf: AS_OF })
  assert.equal(three.estimateMin, 140)
  assert.equal(three.sampleCount, 3)
  assert.equal(three.estimateSource, 'personalized')
  assert.equal(three.fallbackReason, null)
})

test('personalizeEstimate：偶数样本取中间两项平均，并就近取整到 5 分钟', () => {
  const history = [100, 120, 150, 160].map((actualMinutes, index) => ({
    assignmentId: `a-${index}`, taskId: `t-${index}`, course: COURSE,
    baseEstimateMin: 100, actualMinutes, completedAt: `2030-01-0${index + 1}T11:00:00.000Z`,
  }))
  const even = personalizeEstimate(100, COURSE, history, { asOf: AS_OF })
  assert.equal(even.sampleCount, 4)
  assert.equal(even.factor, 1.35)
  assert.equal(even.estimateMin, 135)

  // 101 × 1.4 = 141.4，就近取整到 140；不是按整数分钟原样返回。
  const rounded = personalizeEstimate(101, COURSE, sampleHistory(), { asOf: AS_OF })
  assert.equal(rounded.factor, 1.4)
  assert.equal(rounded.estimateMin, 140)
})

test('personalizeEstimate：极端耗时夹在 0.75–1.75，单项限制 15–480 分钟', () => {
  const low = Array.from({ length: 3 }, (_, index) => ({
    assignmentId: `low-a-${index}`, taskId: `low-t-${index}`, course: COURSE,
    baseEstimateMin: 100, actualMinutes: 10, completedAt: `2030-01-0${index + 1}T11:00:00.000Z`,
  }))
  const high = Array.from({ length: 3 }, (_, index) => ({
    assignmentId: `high-a-${index}`, taskId: `high-t-${index}`, course: COURSE,
    baseEstimateMin: 100, actualMinutes: 1000, completedAt: `2030-01-0${index + 1}T11:00:00.000Z`,
  }))
  const lowResult = personalizeEstimate(100, COURSE, low, { asOf: AS_OF })
  assert.equal(lowResult.factor, 0.75)
  assert.equal(lowResult.estimateMin, 75)
  const highResult = personalizeEstimate(100, COURSE, high, { asOf: AS_OF })
  assert.equal(highResult.factor, 1.75)
  assert.equal(highResult.estimateMin, 175)
  assert.equal(personalizeEstimate(15, COURSE, low, { asOf: AS_OF }).estimateMin, 15)
  assert.equal(personalizeEstimate(480, COURSE, high, { asOf: AS_OF }).estimateMin, 480)
})

test('personalizeEstimate：重复任务只取最近一次有效完成，当前任务/作业和异常记录会过滤', () => {
  const history = [
    // t1 较早的重复记录实际耗时 900；最新完成的 t1 是 120。
    {
      assignmentId: 'past', taskId: 't1', course: COURSE, baseEstimateMin: 100,
      actualMinutes: 900, completedAt: '2030-01-01T11:00:00.000Z', ownerId: 'alice',
    },
    {
      assignmentId: 'past', taskId: 't1', course: COURSE, baseEstimateMin: 100,
      actualMinutes: 120, completedAt: '2030-01-04T11:00:00.000Z', ownerId: 'alice',
    },
    {
      assignmentId: 'past', taskId: 't2', course: COURSE, baseEstimateMin: 100,
      actualMinutes: 150, completedAt: '2030-01-02T11:00:00.000Z', ownerId: 'alice',
    },
    // 更晚但未完成的同名重复记录不能覆盖 t2 的有效完成样本。
    {
      assignmentId: 'past', taskId: 't2', course: COURSE, baseEstimateMin: 100,
      actualMinutes: 900, completedAt: '2030-01-10T11:00:00.000Z', status: 'partial', ownerId: 'alice',
    },
    {
      assignmentId: 'past', taskId: 't3', course: COURSE, baseEstimateMin: 100,
      actualMinutes: 140, completedAt: '2030-01-03T11:00:00.000Z', ownerId: 'alice',
    },
    {
      assignmentId: 'another', taskId: 'current-task', course: COURSE, baseEstimateMin: 100,
      actualMinutes: 900, completedAt: '2030-01-11T11:00:00.000Z', ownerId: 'alice',
    },
    {
      assignmentId: 'current-assignment', taskId: 'another-task', course: COURSE, baseEstimateMin: 100,
      actualMinutes: 900, completedAt: '2030-01-12T11:00:00.000Z', ownerId: 'alice',
    },
    {
      assignmentId: 'bob', taskId: 'bob-task', course: COURSE, baseEstimateMin: 100,
      actualMinutes: 900, completedAt: '2030-01-13T11:00:00.000Z', ownerId: 'bob',
    },
    {
      assignmentId: 'skipped', taskId: 'skipped-task', course: COURSE, baseEstimateMin: 100,
      actualMinutes: 0, completedAt: '2030-01-14T11:00:00.000Z', status: 'skipped', ownerId: 'alice',
    },
  ]
  const result = personalizeEstimate(100, COURSE, history, {
    ownerId: 'alice',
    currentTaskId: 'current-task',
    currentAssignmentId: 'current-assignment',
    asOf: AS_OF,
  })
  assert.equal(result.sampleCount, 3)
  assert.equal(result.factor, 1.4)
  assert.equal(result.estimateMin, 140)
})

test('personalizeEstimate：只取最近 10 个不同任务，较旧记录不参与中位数', () => {
  const history = []
  for (let index = 0; index < 10; index += 1) {
    history.push({
      assignmentId: `recent-a-${index}`, taskId: `recent-t-${index}`, course: COURSE,
      baseEstimateMin: 100, actualMinutes: 150,
      completedAt: `2030-01-${String(20 - index).padStart(2, '0')}T11:00:00.000Z`,
    })
  }
  for (let index = 0; index < 10; index += 1) {
    history.push({
      assignmentId: `old-a-${index}`, taskId: `old-t-${index}`, course: COURSE,
      baseEstimateMin: 100, actualMinutes: 100,
      completedAt: `2029-12-${String(20 - index).padStart(2, '0')}T11:00:00.000Z`,
    })
  }
  const result = personalizeEstimate(100, COURSE, history, { asOf: AS_OF })
  assert.equal(result.sampleCount, PERSONALIZED_ESTIMATE_CONFIG.recentTaskLimit)
  assert.equal(result.factor, 1.5)
  assert.equal(result.estimateMin, 150)
})

test('个性化参数集中定义且冻结，避免把首版默认值当成实测最优', () => {
  assert.ok(Object.isFrozen(PERSONALIZED_ESTIMATE_CONFIG))
  assert.deepEqual({ ...PERSONALIZED_ESTIMATE_CONFIG }, {
    minimumSamples: 3,
    recentTaskLimit: 10,
    minFactor: 0.75,
    maxFactor: 1.75,
    roundToMinutes: 5,
    minTaskMinutes: 15,
    maxTaskMinutes: 480,
  })
})

test('服务端：默认关闭使用规则；客户端伪造的系数、样本数、来源与历史统计被忽略', async () => {
  let calls = 0
  const { service } = createService({
    listCompletedTasks: async () => {
      calls += 1
      return sampleHistory()
    },
  })
  const manualTask = {
    id: 'manual-task',
    demandSource: 'feedback',
    demandVersion: 8,
    assignmentId: 'a-new',
    title: '手工拆分',
    estimateMin: 60,
    remainingMin: 60,
    risk: 'normal',
    factor: 9,
    sampleCount: 999,
    baseEstimateMin: 1,
    estimateSource: 'personalized',
    estimateBasis: '客户端伪造的依据',
  }
  const draft = await service.generate('alice', {
    week: WEEK,
    availability: AVAILABILITY,
    tasks: [manualTask],
    factor: 9,
    sampleCount: 999,
    history: sampleHistory(),
  })
  assert.equal(calls, 0, 'usePersonalized 默认关闭时不应读取历史')
  assert.equal(draft.usePersonalized, false)
  assert.equal(draft.estimates.length, 1)
  assert.equal(draft.estimates[0].estimateMin, 60)
  assert.equal(draft.estimates[0].baseEstimateMin, null)
  assert.equal(draft.estimates[0].sampleCount, 0)
  assert.equal(draft.estimates[0].factor, 1)
  assert.equal(draft.estimates[0].estimateSource, 'provided')
  assert.equal(draft.estimates[0].estimateBasis, '手工估时')
  const stored = service.repository.get(draft.id).input.tasks[0]
  assert.equal(stored.demandSource, 'provided')
  assert.equal(stored.demandVersion, 0)
  assert.equal(draft.estimates[0].fallbackReason, null)

  const second = createService({ listCompletedTasks: null })
  const ruleDraft = await second.service.generate('alice', { week: WEEK, availability: AVAILABILITY })
  assert.equal(ruleDraft.estimates[0].estimateMin, 100)
  assert.equal(ruleDraft.estimates[0].estimateSource, 'rules')
  assert.equal(ruleDraft.estimates[0].sampleCount, 0)
  assert.equal(ruleDraft.estimates[0].fallbackReason, 'disabled')
})

test('服务端：启发式开关开启时按 owner 读取一次历史，预览与生成一致', async () => {
  let calls = 0
  const owners = []
  const { service, repository } = createService({
    listCompletedTasks: async owner => {
      calls += 1
      owners.push(owner)
      return sampleHistory()
    },
  })
  const unconfirmed = newAssignment({ id: 'a-unconfirmed', status: 'unconfirmed' })
  const past = newAssignment({ id: 'a-past', dueAt: '2030-01-06T23:59' })
  const preview = await service.estimates('alice', WEEK, {
    assignments: [newAssignment(), unconfirmed, past],
  })
  assert.equal(calls, 1)
  assert.deepEqual(owners, ['alice'])
  assert.equal(preview.week, WEEK)
  assert.equal(preview.minimumSampleCount, 3)
  assert.equal(preview.historyUnavailable, false)
  assert.equal(preview.usePersonalized, null)
  assert.equal(preview.changed, false)
  assert.equal(preview.estimates.length, 1)
  assert.deepEqual(
    {
      assignmentId: preview.estimates[0].assignmentId,
      taskId: preview.estimates[0].taskId,
      baseEstimateMin: preview.estimates[0].baseEstimateMin,
      estimateMin: preview.estimates[0].estimateMin,
      sampleCount: preview.estimates[0].sampleCount,
      factor: preview.estimates[0].factor,
      estimateSource: preview.estimates[0].estimateSource,
      fallbackReason: preview.estimates[0].fallbackReason,
    },
    {
      assignmentId: 'a-new',
      taskId: 'auto-a-new-1',
      baseEstimateMin: 100,
      estimateMin: 140,
      sampleCount: 3,
      factor: 1.4,
      estimateSource: 'personalized',
      fallbackReason: null,
    },
  )
  assert.match(preview.estimates[0].estimateBasis, /近 3 次用时中位比 1\.40/)
  assert.ok(!JSON.stringify(preview).includes('old-task-1'), '预览不应泄露原始完成记录')

  const draft = await service.generate('alice', {
    week: WEEK,
    availability: AVAILABILITY,
    usePersonalized: true,
  })
  assert.equal(calls, 2, '预览和生成各读取一次历史')
  assert.ok(repository.get(draft.id))
  assert.equal(draft.usePersonalized, true)
  const estimate = draft.estimates[0]
  assert.equal(estimate.baseEstimateMin, 100)
  assert.equal(estimate.estimateMin, 140)
  assert.equal(estimate.sampleCount, 3)
  assert.equal(estimate.factor, 1.4)
  assert.equal(estimate.estimateSource, 'personalized')
  assert.equal(estimate.source, 'personalized')
  assert.equal(estimate.fallbackReason, null)
  assert.equal(estimate.estimateBasis, preview.estimates[0].estimateBasis)
  assert.equal(draft.summary.scheduledMinutes, 140)
  assert.equal(draft.summary.unscheduledMinutes, 0)

  const stored = repository.get(draft.id).input
  assert.equal(stored.usePersonalized, true)
  assert.equal(stored.tasks[0].baseEstimateMin, 100)
  assert.equal(stored.tasks[0].estimateMin, 140)
  assert.equal(stored.tasks[0].sampleCount, 3)
  assert.equal(stored.tasks[0].factor, 1.4)
  assert.equal(stored.tasks[0].estimateSource, 'personalized')
  assert.ok(stored.tasks[0].estimateBasis)
})

test('服务端：历史按 owner 隔离，另一个用户的记录不会影响本人估时', async () => {
  const original = sampleHistory()
  const { service } = createService({
    listCompletedTasks: async owner => owner === 'bob'
      ? original.map(row => ({ ...row, ownerId: 'bob', actualMinutes: 900 }))
      : [],
  })
  const bob = await service.generate('bob', { week: WEEK, availability: AVAILABILITY, usePersonalized: true })
  assert.equal(bob.estimates[0].estimateMin, 175)
  assert.equal(bob.estimates[0].sampleCount, 3)

  const otherRepository = new MemoryScheduleRepository()
  const { service: aliceService } = createService({
    repository: otherRepository,
    listCompletedTasks: async owner => owner === 'bob'
      ? original.map(row => ({ ...row, ownerId: 'bob', actualMinutes: 900 }))
      : [],
  })
  const alice = await aliceService.generate('alice', {
    week: WEEK, availability: AVAILABILITY, usePersonalized: true,
  })
  assert.equal(alice.estimates[0].estimateMin, 100)
  assert.equal(alice.estimates[0].sampleCount, 0)
  assert.equal(alice.estimates[0].estimateSource, 'rules')
  assert.equal(alice.estimates[0].fallbackReason, 'insufficient_samples')
})

test('服务端：0/2/3 条有效样本与查询失败时均能生成，失败明确回退规则', async () => {
  for (const count of [0, 2, 3]) {
    const { service } = createService({
      history: sampleHistory().slice(0, count),
    })
    const draft = await service.generate('alice', {
      week: WEEK, availability: AVAILABILITY, usePersonalized: true,
    })
    const estimate = draft.estimates[0]
    assert.equal(estimate.baseEstimateMin, 100)
    assert.equal(estimate.sampleCount, count)
    if (count < 3) {
      assert.equal(estimate.estimateMin, 100)
      assert.equal(estimate.factor, 1)
      assert.equal(estimate.estimateSource, 'rules')
      assert.equal(estimate.fallbackReason, 'insufficient_samples')
      if (count === 2) assert.match(estimate.estimateBasis, /已有 2 条完成记录，满 3 条后提供建议/)
    } else {
      assert.equal(estimate.estimateMin, 140)
      assert.equal(estimate.factor, 1.4)
      assert.equal(estimate.estimateSource, 'personalized')
    }
  }

  let failingCalls = 0
  const { service: failing } = createService({
    listCompletedTasks: async () => {
      failingCalls += 1
      throw new Error('历史查询暂时失败')
    },
  })
  const preview = await failing.estimates('alice', WEEK, { assignments: [newAssignment()] })
  assert.equal(preview.historyUnavailable, true)
  assert.equal(preview.estimates[0].estimateSource, 'rules')
  assert.equal(preview.estimates[0].estimateMin, 100)
  assert.equal(preview.estimates[0].fallbackReason, 'history_unavailable')
  const fallbackDraft = await failing.generate('alice', {
    week: WEEK, availability: AVAILABILITY, usePersonalized: true,
  })
  assert.equal(failingCalls, 2)
  assert.equal(fallbackDraft.estimates[0].estimateMin, 100)
  assert.equal(fallbackDraft.estimates[0].estimateSource, 'rules')
  assert.equal(fallbackDraft.estimates[0].fallbackReason, 'history_unavailable')
  assert.match(fallbackDraft.estimates[0].estimateBasis, /回退规则估时/)

  const { service: noProvider } = createService({ listCompletedTasks: null })
  const noProviderPreview = await noProvider.estimates('alice', WEEK, { assignments: [newAssignment()] })
  assert.equal(noProviderPreview.historyUnavailable, true)
  assert.equal(noProviderPreview.estimates[0].fallbackReason, 'history_unavailable')
})

test('服务端：反复重排仍为 140，新历史不改草稿或旧版本快照，只用于接受前最新值比较', async () => {
  const history = sampleHistory()
  const { service, repository } = createService({ history })
  const draft = await service.generate('alice', {
    week: WEEK, availability: AVAILABILITY, usePersonalized: true,
  })
  assert.equal(draft.estimates[0].estimateMin, 140)

  const replanned = await service.patch('alice', draft.id, { version: 1, replan: true })
  assert.equal(replanned.version, 2)
  assert.equal(replanned.estimates[0].estimateMin, 140)
  assert.equal(replanned.estimates[0].baseEstimateMin, 100)
  assert.equal(replanned.estimates[0].factor, 1.4)
  assert.equal(replanned.estimates[0].sampleCount, 3)

  history.push({
    assignmentId: 'old-assignment-4', taskId: 'old-task-4', course: COURSE,
    baseEstimateMin: 100, actualMinutes: 160, completedAt: '2030-01-04T11:00:00.000Z',
  })
  const latest = await service.estimates('alice', WEEK, { assignments: [newAssignment()] })
  assert.equal(latest.changed, true)
  assert.equal(latest.usePersonalized, true)
  assert.equal(latest.estimates[0].estimateMin, 145)
  assert.equal(latest.estimates[0].sampleCount, 4)
  assert.equal(latest.estimates[0].factor, 1.45)

  const oldVersion = await service.get('alice', draft.id, { version: 1 })
  assert.equal(oldVersion.estimates[0].estimateMin, 140)
  assert.equal(oldVersion.estimates[0].sampleCount, 3)
  assert.equal(oldVersion.estimates[0].factor, 1.4)
  const currentBeforeReplan = await service.get('alice', draft.id)
  assert.equal(currentBeforeReplan.estimates[0].estimateMin, 140)
  assert.ok(repository.get(draft.id))

  const again = await service.patch('alice', draft.id, { version: 2, replan: true })
  assert.equal(again.version, 3)
  assert.equal(again.estimates[0].estimateMin, 140)
  assert.equal(again.estimates[0].sampleCount, 3)
  assert.equal(again.estimates[0].factor, 1.4)

  const active = await service.accept('alice', draft.id, { version: 3 })
  assert.equal(active.status, 'ACTIVE')
  assert.equal(active.estimates[0].estimateMin, 140)
  const frozenV1 = await service.get('alice', draft.id, { version: 1 })
  assert.equal(frozenV1.estimates[0].estimateMin, 140)
  assert.equal(frozenV1.estimates[0].estimateBasis, oldVersion.estimates[0].estimateBasis)
})

test('服务端：还需 90 分钟时按 90 更新需求，沿用 140 的快照且不再次乘系数', async () => {
  const history = sampleHistory()
  const { service, repository } = createService({ history })
  const limited = [{ start: '2030-01-07T09:00', end: '2030-01-07T10:15', confidence: 'confirmed' }]
  const draft = await service.generate('alice', {
    week: WEEK, availability: limited, usePersonalized: true,
  })
  assert.equal(draft.estimates[0].estimateMin, 140)
  assert.equal(draft.summary.scheduledMinutes, 60)
  assert.equal(draft.summary.unscheduledMinutes, 80)

  const active = await service.accept('alice', draft.id, { version: 1 })
  assert.equal(active.status, 'ACTIVE')

  // 新历史使最新建议变成 1.45 倍，但未完成重排应严格使用学生确认的“还需 90 分钟”。
  history.push({
    assignmentId: 'old-assignment-4', taskId: 'old-task-4', course: COURSE,
    baseEstimateMin: 100, actualMinutes: 190, completedAt: '2030-01-04T11:00:00.000Z',
  })
  const preview = await service.recover('alice', draft.id, {
    version: 1, taskId: active.estimates[0].taskId, remainingMinutes: 90,
  })
  assert.equal(preview.remainingMinutes, 90)
  assert.equal(preview.futureMinutes, 60)
  assert.equal(preview.extraMinutes, 30)
  assert.equal(preview.changed, true)
  assert.equal(preview.summary.unscheduledMinutes, 30)

  const recovered = await service.recover('alice', draft.id, {
    version: 1, taskId: active.estimates[0].taskId, remainingMinutes: 90, preview,
  }, true)
  assert.equal(recovered.version, 2)
  assert.equal(recovered.summary.scheduledMinutes, 60)
  assert.equal(recovered.summary.unscheduledMinutes, 30)
  assert.equal(recovered.summary.scheduledMinutes + recovered.summary.unscheduledMinutes, 90)
  assert.equal(recovered.estimates[0].estimateMin, 140)
  assert.equal(recovered.estimates[0].baseEstimateMin, 100)
  assert.equal(recovered.estimates[0].sampleCount, 3)
  assert.equal(recovered.estimates[0].factor, 1.4)
  assert.equal(recovered.estimates[0].estimateSource, 'personalized')

  const raw = repository.get(draft.id)
  assert.equal(raw.input.tasks[0].initialMin, 90)
  assert.equal(raw.input.tasks[0].remainingMin, 90)
  assert.equal(raw.input.tasks[0].demandVersion, 1)
  assert.equal(raw.input.tasks[0].demandSource, 'feedback')
  assert.equal(raw.input.tasks[0].estimateMin, 140)
  assert.equal(raw.input.tasks[0].baseEstimateMin, 100)
  assert.equal(raw.input.tasks[0].sampleCount, 3)
})

test('服务端：补排只给新作业个性化，沿用原快照与 usePersonalized 偏好', async () => {
  let calls = 0
  const assignments = [newAssignment()]
  const { service, repository } = createService({
    assignments,
    listCompletedTasks: async () => {
      calls += 1
      return sampleHistory()
    },
  })
  const draft = await service.generate('alice', {
    week: WEEK, availability: AVAILABILITY, usePersonalized: true,
  })
  await service.accept('alice', draft.id, { version: 1 })

  assignments.push(newAssignment({ id: 'a-new-2' }))
  calls = 0
  const view = await service.weekView('alice', WEEK, assignments)
  assert.equal(calls, 1)
  assert.equal(view.workload.find(row => row.id === 'a-new-2').minutes, 140)
  assert.equal(view.workload.find(row => row.id === 'a-new').minutes, 140)

  calls = 0
  const pending = await service.estimates('alice', WEEK, { assignments })
  assert.equal(calls, 1)
  assert.equal(pending.estimates.length, 1)
  assert.equal(pending.estimates[0].assignmentId, 'a-new-2')
  assert.equal(pending.estimates[0].estimateMin, 140)
  assert.equal(pending.estimates[0].estimateSource, 'personalized')

  calls = 0
  const preview = await service.supplement('alice', draft.id, { version: 1 }, assignments, false)
  assert.equal(calls, 1)
  assert.deepEqual(preview.assignmentIds, ['a-new-2'])
  assert.equal(preview.summary.scheduledMinutes, 140)
  assert.equal(preview.summary.unscheduledMinutes, 0)

  const after = await service.supplement('alice', draft.id, {
    version: 1, preview,
  }, assignments, true)
  assert.equal(calls, 2, '补排预览与确认各自读取一次历史，且每次请求只读一次')
  assert.equal(after.version, 2)
  assert.equal(after.status, 'ACTIVE')
  const estimates = after.estimates.filter(item => item.assignmentId === 'a-new-2')
  assert.equal(estimates.length, 1)
  assert.equal(estimates[0].estimateMin, 140)
  assert.equal(estimates[0].baseEstimateMin, 100)
  assert.equal(estimates[0].factor, 1.4)
  assert.equal(estimates[0].sampleCount, 3)
  assert.equal(estimates[0].estimateSource, 'personalized')
  assert.equal(after.estimates.find(item => item.assignmentId === 'a-new').estimateMin, 140)
  assert.equal(repository.get(draft.id).input.usePersonalized, true)
})

test('personalizeEstimate：说明区分原始中位比 3.00 与上限系数 1.75，不把上限写成中位比', () => {
  const history = Array.from({ length: 3 }, (_, index) => ({
    assignmentId: `capped-a-${index}`, taskId: `capped-t-${index}`, course: COURSE,
    baseEstimateMin: 100, actualMinutes: 300, completedAt: `2030-01-0${index + 1}T11:00:00.000Z`,
  }))
  const capped = personalizeEstimate(100, COURSE, history, { asOf: AS_OF })
  assert.equal(capped.medianRatio, 3)
  assert.equal(capped.factor, 1.75)
  assert.equal(capped.estimateMin, 175)
  assert.equal(
    capped.estimateBasis,
    '交互设计 · 近 3 次用时中位比 3.00，按上限采用 1.75，100 分钟调整为 175 分钟',
  )

  const lowHistory = history.map(row => ({ ...row, actualMinutes: 10 }))
  const floored = personalizeEstimate(100, COURSE, lowHistory, { asOf: AS_OF })
  assert.equal(floored.medianRatio, 0.1)
  assert.equal(floored.factor, 0.75)
  assert.equal(floored.estimateMin, 75)
  assert.equal(
    floored.estimateBasis,
    '交互设计 · 近 3 次用时中位比 0.10，按下限采用 0.75，100 分钟调整为 75 分钟',
  )
})

test('personalizeEstimate：缺失/非法/晚于统计时点的完成时间先剔除，再去重、取最近 10 条并判断满 3 条', () => {
  const valid = sampleHistory()
  const dirty = [
    ...valid,
    {
      assignmentId: 'missing-time', taskId: 'missing-time-task', course: COURSE,
      baseEstimateMin: 100, actualMinutes: 900,
    },
    {
      assignmentId: 'invalid-time', taskId: 'invalid-time-task', course: COURSE,
      baseEstimateMin: 100, actualMinutes: 900, completedAt: 'not-a-date',
    },
    {
      assignmentId: 'future-time', taskId: 'future-time-task', course: COURSE,
      baseEstimateMin: 100, actualMinutes: 900, completedAt: '2030-02-02T00:00:00.000Z',
    },
  ]
  const result = personalizeEstimate(100, COURSE, dirty, { asOf: AS_OF })
  assert.equal(result.sampleCount, 3)
  assert.equal(result.factor, 1.4)
  assert.equal(result.estimateMin, 140)

  // 剔除后只剩 2 条有效样本，必须回退规则，不能拿缺时间/未来时间的记录凑数。
  const onlyTwoValid = personalizeEstimate(100, COURSE, [
    valid[0], valid[1], dirty[3], dirty[4], dirty[5],
  ], { asOf: AS_OF })
  assert.equal(onlyTwoValid.sampleCount, 2)
  assert.equal(onlyTwoValid.factor, 1)
  assert.equal(onlyTwoValid.estimateSource, 'rules')
  assert.equal(onlyTwoValid.fallbackReason, 'insufficient_samples')

  // 同一任务较新的记录若晚于统计时点，先剔除后仍应保留较早的有效完成样本。
  const shadowed = [
    ...valid,
    { ...valid[0], actualMinutes: 900, completedAt: '2030-02-02T00:00:00.000Z' },
  ]
  const deduped = personalizeEstimate(100, COURSE, shadowed, { asOf: AS_OF })
  assert.equal(deduped.sampleCount, 3)
  assert.equal(deduped.factor, 1.4)
  assert.equal(deduped.estimateMin, 140)

  // 先剔除无效记录再取最近 10 条：无效的未来记录不能把有效样本挤出窗口。
  const tenValid = Array.from({ length: 10 }, (_, index) => ({
    assignmentId: `window-a-${index}`, taskId: `window-t-${index}`, course: COURSE,
    baseEstimateMin: 100, actualMinutes: 150,
    completedAt: `2030-01-${String(10 + index).padStart(2, '0')}T11:00:00.000Z`,
  }))
  const futureNoise = Array.from({ length: 5 }, (_, index) => ({
    assignmentId: `future-a-${index}`, taskId: `future-t-${index}`, course: COURSE,
    baseEstimateMin: 100, actualMinutes: 900,
    completedAt: `2030-02-${String(10 + index).padStart(2, '0')}T11:00:00.000Z`,
  }))
  const windowed = personalizeEstimate(100, COURSE, [...tenValid, ...futureNoise], { asOf: AS_OF })
  assert.equal(windowed.sampleCount, 10)
  assert.equal(windowed.factor, 1.5)
  assert.equal(windowed.estimateMin, 150)
})

test('服务端：晚于当前时钟的“完成记录”不会影响本次个性化建议', async () => {
  const history = [
    ...sampleHistory(),
    {
      assignmentId: 'future', taskId: 'future-task', course: COURSE,
      baseEstimateMin: 100, actualMinutes: 900, completedAt: '2030-01-08T11:00:00.000Z',
    },
  ]
  const { service } = createService({ history })
  const draft = await service.generate('alice', {
    week: WEEK, availability: AVAILABILITY, usePersonalized: true,
  })
  assert.equal(draft.estimates[0].estimateMin, 140)
  assert.equal(draft.estimates[0].factor, 1.4)
  assert.equal(draft.estimates[0].sampleCount, 3)
  assert.equal(draft.estimates[0].medianRatio, 1.4)
})

test('服务端：最新 140→145 时普通重排保留原快照，主动采纳从规则基准重算并保留锁定块', async () => {
  const history = sampleHistory()
  const { service, repository } = createService({ history })
  const draft = await service.generate('alice', {
    week: WEEK, availability: AVAILABILITY, usePersonalized: true,
  })
  assert.equal(draft.estimates[0].estimateMin, 140)
  const locked = await service.patch('alice', draft.id, {
    version: draft.version,
    actions: [{ type: 'lock', itemId: draft.items[0].id }],
  })
  assert.equal(locked.version, 2)
  assert.ok(locked.items.find(item => item.id === draft.items[0].id)?.locked)

  history.push({
    assignmentId: 'old-assignment-4', taskId: 'old-task-4', course: COURSE,
    baseEstimateMin: 100, actualMinutes: 160, completedAt: '2030-01-04T11:00:00.000Z',
  })
  const latest = await service.estimates('alice', WEEK, { assignments: [newAssignment()] })
  assert.equal(latest.changed, true)
  assert.equal(latest.estimates[0].estimateMin, 145)
  assert.equal(latest.estimates[0].sampleCount, 4)

  // 普通全周重排保持原快照 140。
  const ordinary = await service.patch('alice', draft.id, { version: 2, replan: true })
  assert.equal(ordinary.version, 3)
  assert.equal(ordinary.estimates[0].estimateMin, 140)
  assert.equal(ordinary.estimates[0].factor, 1.4)
  assert.equal(ordinary.estimates[0].sampleCount, 3)
  assert.ok(ordinary.items.some(item => item.locked))

  // 主动采纳：从规则基准 100 重算到 145（不是在 140 上再乘 1.45），并保留锁定块。
  const adopted = await service.patch('alice', draft.id, {
    version: ordinary.version, replan: true, adoptEstimates: true,
  })
  assert.equal(adopted.version, 4)
  assert.equal(adopted.estimates[0].estimateMin, 145)
  assert.equal(adopted.estimates[0].baseEstimateMin, 100)
  assert.equal(adopted.estimates[0].factor, 1.45)
  assert.equal(adopted.estimates[0].medianRatio, 1.45)
  assert.equal(adopted.estimates[0].sampleCount, 4)
  assert.equal(adopted.estimates[0].estimateSource, 'personalized')
  assert.ok(adopted.items.some(item => item.locked))
  assert.equal(adopted.summary.scheduledMinutes, 145)
  assert.equal(adopted.summary.unscheduledMinutes, 0)
  const stored = repository.get(draft.id).input.tasks[0]
  assert.equal(stored.estimateMin, 145)
  assert.equal(stored.baseEstimateMin, 100)
  assert.equal(stored.initialMin, 145)
  assert.equal(stored.demandVersion, 1)

  const after = await service.estimates('alice', WEEK, { assignments: [newAssignment()] })
  assert.equal(after.changed, false)
  const active = await service.accept('alice', draft.id, { version: adopted.version })
  assert.equal(active.status, 'ACTIVE')
  assert.equal(active.estimates[0].estimateMin, 145)
})

test('连续采纳 140 → 145 → 150 后，排入量、缺口和下周需求均以最后一次采纳为准', async () => {
  const history = sampleHistory()
  const { service, repository, assignments } = createService({
    history, assignments: [newAssignment({ dueAt: '2030-01-21T21:00' })],
  })
  let draft = await service.generate('alice', {
    week: WEEK, availability: AVAILABILITY, usePersonalized: true,
  })
  assert.equal(draft.summary.scheduledMinutes, 140)
  for (const [index, minutes] of [145, 150].entries()) {
    history.push({
      assignmentId: 'old-' + index, taskId: 'task-' + index, course: COURSE,
      baseEstimateMin: 100, actualMinutes: 160, completedAt: `2030-01-0${index + 4}T11:00Z`,
    })
    draft = await service.patch('alice', draft.id, {
      version: draft.version, replan: true, adoptEstimates: true,
    })
    assert.equal(draft.estimates[0].estimateMin, minutes)
    assert.equal(draft.estimates[0].remainingMin, minutes)
    assert.equal(draft.summary.scheduledMinutes, minutes)
    assert.equal(draft.summary.unscheduledMinutes, 0)
  }
  const task = repository.get(draft.id).input.tasks[0]
  assert.equal(task.initialMin, 150)
  assert.equal(task.demandVersion, 2)
  assert.equal(task.demandSource, 'personalized')
  await service.accept('alice', draft.id, { version: draft.version })
  const next = await service.weekView('alice', '2030-01-14', assignments)
  assert.equal(next.workload[0].reservedMinutes, 150)
  assert.equal(next.workload[0].minutes, 0)
})

test('跨周反馈优先于多次采纳估时的旧草稿，即使生效周只有缺口且需求版本较低', async () => {
  const history = sampleHistory()
  const { service, assignments, repository } = createService({
    history, assignments: [newAssignment({ dueAt: '2030-01-25T21:00' })],
  })
  let draft = await service.generate('alice', {
    week: WEEK, availability: AVAILABILITY, usePersonalized: true,
  })
  for (const day of [4, 5]) {
    history.push({
      assignmentId: 'old-' + day, taskId: 'old-' + day, course: COURSE,
      baseEstimateMin: 100, actualMinutes: 160, completedAt: `2030-01-0${day}T11:00Z`,
    })
    draft = await service.patch('alice', draft.id, {
      version: draft.version, replan: true, adoptEstimates: true,
    })
  }
  assert.equal(draft.summary.scheduledMinutes, 150)
  const other = await service.generate('alice', { week: '2030-01-14', availability: [] })
  await service.accept('alice', other.id, { version: 1 })
  const body = { version: 1, taskId: other.estimates[0].taskId, remainingMinutes: 90 }
  const preview = await service.recover('alice', other.id, body)
  await service.recover('alice', other.id, { ...body, preview }, true)
  const view = await service.weekView('alice', WEEK, assignments)
  assert.equal(view.stale, true)
  assert.equal(view.workload[0].minutes, 90)
  await assert.rejects(service.accept('alice', draft.id, { version: draft.version }),
    { code: 'STALE_ASSIGNMENTS' })
  assert.equal(repository.outbox.length, 2)
  const synced = await service.patch('alice', draft.id, { version: draft.version, replan: true })
  assert.equal(synced.summary.scheduledMinutes, 90)
  assert.equal(repository.get(draft.id).input.tasks[0].demandSource, 'feedback')
  await service.accept('alice', draft.id, { version: synced.version })
  assert.equal((await service.weekView('alice', '2030-01-21', assignments)).workload[0].minutes, 0)
})

test('主动采纳时历史查询失败不写入草稿，恢复后能用原版本重试', async () => {
  const history = sampleHistory()
  let offline = false
  const { service, repository } = createService({
    listCompletedTasks: async () => {
      if (offline) throw new Error('offline')
      return history
    },
  })
  const draft = await service.generate('alice', {
    week: WEEK, availability: AVAILABILITY, usePersonalized: true,
  })
  history.push({
    assignmentId: 'old-4', taskId: 'task-4', course: COURSE,
    baseEstimateMin: 100, actualMinutes: 160, completedAt: '2030-01-04T11:00Z',
  })
  assert.equal((await service.estimates('alice', WEEK)).estimates[0].estimateMin, 145)
  const before = repository.get(draft.id)
  const adopt = () => service.patch('alice', draft.id, {
    version: draft.version, replan: true, adoptEstimates: true,
  })
  offline = true
  await assert.rejects(adopt, { code: 'ESTIMATE_HISTORY_UNAVAILABLE', statusCode: 503 })
  assert.deepEqual(repository.get(draft.id), before)
  offline = false
  const retried = await adopt()
  assert.equal(retried.version, draft.version + 1)
  assert.equal(retried.summary.scheduledMinutes, 145)
})

test('服务端：主动采纳新估时时保留学生确认过的反馈需求（initialMin/remainingMin/demandVersion）', async () => {
  const history = sampleHistory()
  const { service, repository } = createService({ history })
  const draft = await service.generate('alice', {
    week: WEEK, availability: AVAILABILITY, usePersonalized: true,
  })
  // 只有 ACTIVE 计划会通过 recover 写入反馈需求；这里构造同样的草稿快照验证采纳逻辑。
  const raw = repository.get(draft.id)
  raw.input.tasks[0] = {
    ...raw.input.tasks[0], initialMin: 90, remainingMin: 90, demandVersion: 1, demandSource: 'feedback',
  }
  repository.records.set(draft.id, raw)

  history.push({
    assignmentId: 'old-assignment-4', taskId: 'old-task-4', course: COURSE,
    baseEstimateMin: 100, actualMinutes: 160, completedAt: '2030-01-04T11:00:00.000Z',
  })
  const adopted = await service.patch('alice', draft.id, {
    version: 1, replan: true, adoptEstimates: true,
  })
  assert.equal(adopted.estimates[0].estimateMin, 145)
  assert.equal(adopted.estimates[0].baseEstimateMin, 100)
  assert.equal(adopted.estimates[0].remainingMin, 90)
  assert.equal(adopted.summary.scheduledMinutes, 90)
  const stored = repository.get(draft.id).input.tasks[0]
  assert.equal(stored.initialMin, 90)
  assert.equal(stored.remainingMin, 90)
  assert.equal(stored.demandVersion, 1)
  assert.equal(stored.demandSource, 'feedback')
  assert.equal(stored.estimateMin, 145)
  const active = await service.accept('alice', draft.id, { version: adopted.version })
  assert.equal(active.status, 'ACTIVE')
})

test('采纳建议时保护与估时相等的明确反馈，并兼容没有来源字段的旧快照', () => {
  const { service } = createService()
  const task = { id: 't', estimateSource: 'personalized', estimateMin: 140, demandVersion: 1 }
  const latest = { estimates: [{
    taskId: 't', estimateSource: 'personalized', estimateMin: 150, baseEstimateMin: 100,
    sampleCount: 5, factor: 1.5, medianRatio: 1.5,
  }] }
  for (const [source, before, after] of [
    ['feedback', 140, 140],
    [undefined, 90, 90],
    [undefined, 140, 150],
  ]) {
    const input = { tasks: [{ ...task, demandSource: source, initialMin: before, remainingMin: before }] }
    const [adopted] = service.adoptDraftEstimates({ input }, latest).tasks
    assert.equal(adopted.initialMin, after)
    assert.equal(adopted.remainingMin, after)
    assert.equal(adopted.demandSource, after === 150 ? 'personalized' : 'feedback')
  }
})

test('sameWorkload：同时核对跨周扣减前的 initialMin、扣减后的 remainingMin 与 demandVersion', () => {
  const stored = [{ id: 't1', assignmentId: 'a1', initialMin: 100, remainingMin: 100, demandVersion: 0 }]
  const latest = same => ({ tasks: [{ ...stored[0], ...same }] })
  assert.equal(sameWorkload(stored, latest({})), true)
  // 本周 remainingMin 恰好同为 100，但跨周扣减前的总需求从 100 变成 140，必须判为失效。
  assert.equal(sameWorkload(stored, latest({ initialMin: 140, remainingMin: 100 })), false)
  assert.equal(sameWorkload(stored, latest({ initialMin: 140, remainingMin: 60 })), false)
  assert.equal(sameWorkload(stored, latest({ demandVersion: 1 })), false)
  assert.equal(sameWorkload(stored, latest({ demandSource: 'feedback' })), false)
})

test('估时回放以每条记录的完成时点为界，同一时刻的任务彼此不可见', () => {
  const rows = [...sampleHistory(), ...sampleHistory().slice(0, 2).map((row, i) => ({
    ...row, assignmentId: 'extra-' + i, taskId: 'extra-' + i,
    completedAt: '2030-01-03T11:00:00.000Z',
  }))]
  assert.equal(replay(rows).personalizedEligibleTasks.sampleSize, 0)
  rows[4].completedAt = '2030-01-03T11:00:00.001Z'
  const result = replay(rows)
  assert.equal(result.personalizedEligibleTasks.sampleSize, 1)
  assert.deepEqual(replay(rows.reverse()), result)
  assert.throws(() => replay([{ ...rows[0], completedAt: 'invalid' }]), /completedAt/)
})
