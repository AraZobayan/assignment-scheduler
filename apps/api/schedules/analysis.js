import { buildFreeIntervals, normalizeScheduleInput, slotCapacity } from './scheduler.js'

const minutes = range => Math.floor((range.endMs - range.startMs) / 60000)
const contains = (outer, inner) => outer.startMs <= inner.startMs && outer.endMs >= inner.endMs
const overlaps = (a, b) => a.startMs < b.endMs && a.endMs > b.startMs
const describe = range => ({
  start: new Date(range.startMs).toISOString(),
  end: new Date(range.endMs).toISOString(),
  minutes: minutes(range),
})

// 从版本快照复用排期器的区间裁剪和容量规则，避免前端按另一套公式解释。
export function explainItems(input, snapshot) {
  const normalized = normalizeScheduleInput({ ...input, now: input.plannedAt ?? snapshot.createdAt })
  const raw = buildFreeIntervals({ ...normalized, blocked: [] }, { clipPast: false })
  const free = buildFreeIntervals(normalized, { clipPast: false })
  const future = buildFreeIntervals(normalized)
  const tasks = new Map(normalized.tasks.map(task => [task.id, task]))
  const ranges = snapshot.items.map(item => ({
    id: item.id, startMs: Date.parse(item.start), endMs: Date.parse(item.end),
  }))
  const { preferences } = normalized
  return Object.fromEntries(snapshot.items.map((item, i) => {
    const range = ranges[i]
    const task = tasks.get(item.taskId)
    const original = raw.find(s => contains(s, range))
    // 补排可保留已经发生的时间块，不能用最新的当前时间裁掉它们。
    const piece = future.find(s => contains(s, range)) ?? free.find(s => contains(s, range))
    if (!original || !piece || !task) return [item.id, null]
    const unblocked = free.filter(s => contains(original, s)).reduce((sum, s) => sum + minutes(s), 0)
    const { capacityMinutes } = slotCapacity(piece, preferences)
    const usedMinutes = ranges.filter(s => overlaps(piece, s)).reduce((sum, s) =>
      sum + Math.ceil((Math.min(s.endMs, piece.endMs) - Math.max(s.startMs, piece.startMs)) / 60000), 0)
    return [item.id, {
      original: describe(original), blockedMinutes: minutes(original) - unblocked,
      window: describe(piece), capacityMinutes, usedMinutes,
      taskMinutes: task.remainingMin,
      earlierDeadlines: normalized.assignments.filter(a => a.dueAtMs < task.dueAtMs).length,
      confidenceFactor: preferences.confidenceFactors[piece.confidence],
      minChunk: preferences.minChunk, maxChunk: Math.min(preferences.maxChunk, piece.maxBlock),
      dueAt: new Date(task.dueAtMs).toISOString(), beforeDeadline: range.endMs <= task.dueAtMs,
      noOverlap: !ranges.some(other => other !== range && overlaps(range, other)),
    }]
  }))
}

// 重排会重新生成时间块 ID，优先匹配未移动的块，再按同任务的先后顺序配对。
export function compareVersions(previous, current) {
  const unmatched = new Set(current.items)
  const pairs = new Map()
  for (const matches of [
    (a, b) => a.id === b.id && a.start === b.start && a.end === b.end,
    (a, b) => a.start === b.start && a.end === b.end,
    (a, b) => a.id === b.id,
    () => true,
  ]) {
    for (const before of previous.items) {
      if (pairs.has(before)) continue
      const after = [...unmatched].find(b => b.taskId === before.taskId && matches(before, b))
      if (!after) continue
      pairs.set(before, after)
      unmatched.delete(after)
    }
  }
  const changes = []
  for (const before of previous.items) {
    const after = pairs.get(before) ?? null
    let kind
    if (!after) kind = 'removed'
    else if (before.start !== after.start || before.end !== after.end) kind = 'moved'
    else if (before.locked !== after.locked) kind = after.locked ? 'locked' : 'unlocked'
    else if (after.locked && current.operation === 'replan') kind = 'kept'
    if (kind) changes.push({ kind, before, after })
  }
  for (const after of unmatched) changes.push({ kind: 'added', before: null, after })
  return { version: previous.version, summary: previous.summary, operation: current.operation ?? 'edit', changes }
}
