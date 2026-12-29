import { normalizeScheduleInput, parseInstant, weekBounds } from './scheduler.js'

/**
 * 每周共用同一份任务估时。只预占其他 ACTIVE 周的分钟数，不推断学生已完成。
 * initialMin 始终是扣除其他周之前的需求，重复重排时不能反复减。
 */
export function weeklyWorkload({ week, now, assignments, tasks, otherPlans, estimateGeneratedTasks }) {
  const bounds = weekBounds(week)
  const start = Math.max(bounds.startMs, now)
  const eligible = assignments.filter(a => start < bounds.endMs && parseInstant(a.dueAt).getTime() > start)
  const ids = new Set(eligible.map(a => a.id))
  const previous = new Map()
  const booked = new Map()
  for (const plan of otherPlans) {
    for (const task of plan.tasks) {
      if (!ids.has(task.assignmentId)) continue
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
  // 已生效的拆解优先，避免换一组任务编号后重复分配同一份作业。
  for (const task of tasks ?? []) {
    const group = previous.get(task?.assignmentId)
    if (group?.has(task.id) && (task.demandVersion ?? 0) > (group.get(task.id).demandVersion ?? 0)) {
      group.set(task.id, task)
    }
  }
  const known = new Set(assignments.map(a => a.id))
  const base = tasks?.filter(t => !known.has(t?.assignmentId) ||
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
    return match?.assignmentId === t.assignmentId && match.remainingMin === t.remainingMin &&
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
