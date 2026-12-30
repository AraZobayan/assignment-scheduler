import { demandSourceOf, normalizeScheduleInput, parseInstant, weekBounds } from './scheduler.js'

function completionKey(assignmentId, taskId) {
  return `${assignmentId}\u0000${taskId}`
}

/**
 * 所有排期入口共用的完成过滤。任务的最新学习结果只要是“已完成”，就不再
 * 占用任何未来工时；即使它是手工估时任务（手工估时只是不能进入历史样本，
 * 但同样不应该继续排期）。
 */
export function filterCompletedTasks({ assignments, tasks, completedTasks = [] }) {
  const completed = new Set((completedTasks ?? [])
    .map(task => task && completionKey(task.assignmentId, task.taskId)))
  const counts = new Map()
  for (const task of tasks ?? []) {
    if (!task?.assignmentId || !task.id) continue
    const item = counts.get(task.assignmentId) ?? { total: 0, pending: 0 }
    item.total += 1
    if (!completed.has(completionKey(task.assignmentId, task.id))) item.pending += 1
    counts.set(task.assignmentId, item)
  }
  const eligible = (assignments ?? []).filter(assignment => {
    const item = counts.get(assignment.id)
    // 没提供任务的作业交给规划器按规则自动拆解；已全部完成的任务必须
    // 连同作业一起移除，否则 normalizeScheduleInput 会重新生成任务。
    return !item || item.total === 0 || item.pending > 0
  })
  const eligibleIds = new Set(eligible.map(assignment => assignment.id))
  return {
    assignments: eligible,
    tasks: (tasks ?? []).filter(task =>
      task?.assignmentId && eligibleIds.has(task.assignmentId) &&
      !completed.has(completionKey(task.assignmentId, task.id))),
    completedKeys: completed,
  }
}

/**
 * 每周共用同一份任务估时。只预占其他 ACTIVE 周的分钟数，不推断学生已完成。
 * initialMin 始终是扣除其他周之前的需求，重复重排时不能反复减。
 * 已完成任务统一在这里剔除，保证生成、周查询、重排、接受、补排走同一规则。
 */
export function weeklyWorkload({
  week,
  now,
  assignments,
  tasks,
  otherPlans,
  currentActive = false,
  completedTasks = [],
  estimateGeneratedTasks,
}) {
  const bounds = weekBounds(week)
  const start = Math.max(bounds.startMs, now)
  const dueEligible = assignments.filter(a => start < bounds.endMs && parseInstant(a.dueAt).getTime() > start)
  const knownTasks = [
    ...(tasks ?? []),
    ...otherPlans.flatMap(plan => plan.tasks ?? []),
  ]
  const filtered = filterCompletedTasks({
    assignments: dueEligible,
    tasks: knownTasks,
    completedTasks,
  })
  const eligible = filtered.assignments
  const ids = new Set(eligible.map(a => a.id))
  const completedKeys = filtered.completedKeys
  const previous = new Map()
  const booked = new Map()
  for (const plan of otherPlans) {
    for (const task of plan.tasks) {
      if (!ids.has(task.assignmentId)) continue
      if (completedKeys.has(completionKey(task.assignmentId, task.id))) continue
      if (!previous.has(task.assignmentId)) previous.set(task.assignmentId, new Map())
      const group = previous.get(task.assignmentId)
      if (!group.has(task.id) || (group.get(task.id).demandVersion ?? 0) < (task.demandVersion ?? 0)) {
        group.set(task.id, task)
      }
    }
    for (const item of plan.items) {
      if (!ids.has(item.assignmentId)) continue
      const key = JSON.stringify([item.assignmentId, item.taskId])
      booked.set(key, (booked.get(key) ?? 0) + item.minutes)
    }
  }
  // 草稿采纳建议也会递增版本，它不能覆盖其他周已确认的需求。
  // 只有比较两个生效周时，才允许本周较新的需求覆盖其他周。
  if (currentActive) {
    for (const task of filtered.tasks) {
      const group = previous.get(task.assignmentId)
      const prior = group?.get(task.id)
      if (prior && (task.demandVersion ?? 0) > (prior.demandVersion ?? 0)) {
        group.set(task.id, task)
      }
    }
  }
  const known = new Set(assignments.map(a => a.id))
  const base = filtered.tasks.filter(t => !known.has(t?.assignmentId) ||
    (ids.has(t.assignmentId) && !previous.has(t.assignmentId))) ?? []
  const provided = [...base, ...Array.from(previous.values()).flatMap(group => [...group.values()])]
  const normalized = normalizeScheduleInput({
    week, now, assignments: eligible,
    tasks: provided.map(t => ({ ...t, remainingMin: t?.initialMin ?? t?.remainingMin })),
  }, { estimateGeneratedTasks })
  const totals = new Map()
  const adjusted = normalized.tasks.map(t => {
    const initialMin = t.remainingMin
    const reserved = booked.get(JSON.stringify([t.assignmentId, t.id])) ?? 0
    const remainingMin = Math.max(0, initialMin - reserved)
    const total = totals.get(t.assignmentId) ?? { id: t.assignmentId, minutes: 0, reservedMinutes: 0 }
    total.minutes += remainingMin
    total.reservedMinutes += initialMin - remainingMin
    totals.set(t.assignmentId, total)
    return { ...t, initialMin, remainingMin }
  })
  const available = id => totals.get(id)?.minutes > 0
  return {
    assignments: eligible.filter(a => available(a.id)),
    tasks: adjusted.filter(t => available(t.assignmentId)),
    totals: [...totals.values()],
  }
}

export function sameWorkload(stored, latest) {
  const current = new Map(latest.tasks.map(t => [t.id, t]))
  return current.size === stored.length && stored.every(t => {
    const match = current.get(t.id)
    // 只比较扣减跨周预占之后的 remainingMin 会漏掉“总需求不同、恰好被
    // 其他周预占成同一数值”的旧草稿。必须是扣减前的 initialMin 也一致。
    const storedInitial = t.initialMin ?? t.remainingMin
    const latestInitial = match?.initialMin ?? match?.remainingMin
    return match?.assignmentId === t.assignmentId &&
      latestInitial === storedInitial &&
      match.remainingMin === t.remainingMin &&
      demandSourceOf(match) === demandSourceOf(t) &&
      (match.demandVersion ?? 0) === (t.demandVersion ?? 0)
  })
}

// 过去的计划分钟不代表实际投入。新版总需求 = 所有保留块 + 尚无时间覆盖的需求。
export function recoveryDemand(task, items, otherPlans, now, remainingMinutes) {
  const matches = t => t.id === task.id && t.assignmentId === task.assignmentId
  let latest = task
  let booked = 0
  let local = 0
  let futureMinutes = 0
  for (const plan of [{ tasks: [task], items }, ...otherPlans]) {
    const candidate = plan.tasks.find(matches)
    if (!candidate) continue
    if ((candidate.demandVersion ?? 0) > (latest.demandVersion ?? 0)) latest = candidate
    for (const item of plan.items) {
      if (item.taskId !== task.id || item.assignmentId !== task.assignmentId) continue
      booked += item.minutes
      if (plan.items === items) local += item.minutes
      const left = Math.floor((Date.parse(item.end) - now) / 60000)
      futureMinutes += Math.max(0, Math.min(item.minutes, left))
    }
  }
  const extraMinutes = Math.max(0, remainingMinutes - futureMinutes)
  const previousGap = Math.max(0, (latest.initialMin ?? latest.remainingMin) - booked)
  return { futureMinutes, extraMinutes, previousGap, initialMin: booked + extraMinutes,
    remainingMin: local + extraMinutes, demandVersion: (latest.demandVersion ?? 0) + 1 }
}
