// Part II 单周排期指标。仅计 generatePlan，断言和数据准备不计入耗时。
import assert from 'node:assert/strict'
import { generatePlan, parseInstant } from '../apps/api/schedules/scheduler.js'

const days = Array.from({ length: 7 }, (_, i) => '2030-01-' + String(7 + i).padStart(2, '0'))
const assignments = Array.from({ length: 50 }, (_, i) => ({
  id: 'a' + i, title: '实验' + i, course: '课程' + (i % 5),
  dueAt: days[i % 7] + 'T23:00', status: 'confirmed',
}))
const tasks = assignments.flatMap(a => Array.from({ length: 6 }, (_, j) => ({
  id: a.id + '-' + j, assignmentId: a.id, estimateMin: 15 * (j + 1),
})))
const availability = days.map(day => ({
  start: day + 'T18:30', end: day + 'T21:30', confidence: 'confirmed',
}))
const input = { week: days[0], now: days[0] + 'T08:00', assignments, tasks, availability }
const deadlines = new Map(assignments.map(a => [a.id, parseInstant(a.dueAt).getTime()]))
const windows = availability.map(slot => ({
  start: parseInstant(slot.start).getTime(), end: parseInstant(slot.end).getTime(),
}))

function verify({ items, gaps }) {
  const totals = new Map(tasks.map(task => [task.id, 0]))
  const used = new Map()
  let lastEnd = 0
  for (const item of items) {
    const start = Date.parse(item.start)
    const end = Date.parse(item.end)
    assert.ok(start >= lastEnd && end <= deadlines.get(item.assignmentId))
    assert.equal(end - start, item.minutes * 60_000)
    assert.ok(item.minutes >= 15 && item.minutes <= 120)
    lastEnd = end
    const slot = windows.find(w => w.start <= start && end <= w.end)
    assert.ok(slot)
    used.set(slot, (used.get(slot) ?? 0) + item.minutes)
    assert.ok(used.get(slot) <= 144, '每晚 180 分钟保留 20% 缓冲')
    totals.set(item.taskId, totals.get(item.taskId) + item.minutes)
  }
  for (const gap of gaps) {
    totals.set(gap.taskId, totals.get(gap.taskId) + gap.remainingMinutes)
  }
  for (const task of tasks) assert.equal(totals.get(task.id), task.estimateMin, task.id)
}

const times = []
let summary
for (let i = 0; i < 100; i++) {
  const start = performance.now()
  const plan = generatePlan(input)
  times.push(performance.now() - start)
  verify(plan)
  summary = plan.summary
}
times.sort((a, b) => a - b)
const percentile = p => Number(times[Math.ceil(times.length * p) - 1].toFixed(2))
console.log(JSON.stringify({
  source: 'synthetic-single-week', runs: times.length, assignmentCount: assignments.length,
  p50Ms: percentile(0.5), p95Ms: percentile(0.95), summary,
}, null, 2))
