/**
 * 按完成时间顺序回放已完成任务，比较“规则基准”和“个性化估时”的绝对误差。
 *
 * 用法：
 *   node eval/personalized-estimate-replay.mjs            # 合成样例：只演示逻辑
 *   node eval/personalized-estimate-replay.mjs data.json  # A 的 listCompletedTasks 输出（同一 owner）
 *
 * 每条样本的预测只使用它之前完成的记录；当前任务不会进入自己的历史窗口。
 * 合成样例的数值不是实测效果，也不能当作参数选择依据。
 */
import { readFileSync } from 'node:fs'
import { personalizeEstimate, PERSONALIZED_ESTIMATE_CONFIG } from '../apps/api/schedules/estimates.js'

const bases = [60, 90, 120, 150, 180, 100, 75, 140, 160, 110, 85, 130, 170, 95, 125, 70, 155, 105]
const ratios = [1.2, 1.3, 1.6, 1.4, 1.5, 1.3, 1.55, 1.35, 1.7, 1.45, 1.25, 1.5, 1.4, 1.6, 1.3, 1.45, 1.55, 1.35]

function syntheticHistory() {
  return bases.map((baseEstimateMin, index) => ({
    assignmentId: `synthetic-assignment-${index + 1}`,
    taskId: `synthetic-task-${index + 1}`,
    course: '交互设计',
    baseEstimateMin,
    actualMinutes: Math.round(baseEstimateMin * ratios[index]),
    completedAt: new Date(Date.UTC(2026, 0, index + 1, 10)).toISOString(),
  }))
}

export function replay(input) {
  if (!Array.isArray(input)) throw new Error('输入必须是 listCompletedTasks 返回的数组')
  const rows = input.map((row, i) => {
    const time = Date.parse(row?.completedAt)
    if (!Number.isFinite(time)) throw new Error(`第 ${i + 1} 条记录的 completedAt 无效`)
    return { ...row, time }
  }).sort((a, b) => a.time - b.time || a.assignmentId.localeCompare(b.assignmentId) ||
    a.taskId.localeCompare(b.taskId))
  const all = { n: 0, ruleError: 0, personalizedError: 0 }
  const eligible = { n: 0, ruleError: 0, personalizedError: 0 }

  const history = []
  for (const row of rows) {
    const prediction = personalizeEstimate(row.baseEstimateMin, row.course, history, {
      currentTaskId: row.taskId,
      currentAssignmentId: row.assignmentId,
      // 只允许严格早于目标任务的样本，不能依赖执行脚本当天的系统时钟。
      asOf: row.time - 1,
    })
    history.push(row)
    const ruleError = Math.abs(row.baseEstimateMin - row.actualMinutes)
    const personalizedError = Math.abs(prediction.estimateMin - row.actualMinutes)
    all.n += 1
    all.ruleError += ruleError
    all.personalizedError += personalizedError
    if (prediction.estimateSource === 'personalized' && prediction.sampleCount >= PERSONALIZED_ESTIMATE_CONFIG.minimumSamples) {
      eligible.n += 1
      eligible.ruleError += ruleError
      eligible.personalizedError += personalizedError
    }
  }
  return { allTasks: report(all), personalizedEligibleTasks: report(eligible) }
}

function report(group) {
  return {
    sampleSize: group.n,
    ruleMaeMinutes: group.n ? Number((group.ruleError / group.n).toFixed(2)) : null,
    personalizedMaeMinutes: group.n ? Number((group.personalizedError / group.n).toFixed(2)) : null,
  }
}

if (import.meta.main) {
  const input = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8')) : syntheticHistory()
  console.log(JSON.stringify({
    source: process.argv[2] ? 'provided-history' : 'synthetic-demo-only',
    evaluation: '按 completedAt 升序回放，每条只使用此前的历史，两种估时在同一批样本上比较',
    ...replay(input),
  }, null, 2))
}
