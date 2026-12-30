/**
 * 基于历史完成任务的个性化估时。
 *
 * 这里只做确定性、可解释的统计：同课程、本人、最近若干个不同的已完成任务，
 * 取 actualMinutes / baseEstimateMin 的中位数作为比例。所有可调参数集中在
 * PERSONALIZED_ESTIMATE_CONFIG；它们只是首版默认值，不是实测最佳参数。
 */

export const PERSONALIZED_ESTIMATE_CONFIG = Object.freeze({
  minimumSamples: 3,
  recentTaskLimit: 10,
  minFactor: 0.75,
  maxFactor: 1.75,
  roundToMinutes: 5,
  minTaskMinutes: 15,
  maxTaskMinutes: 480,
})

function trimText(value) {
  return value == null ? '' : String(value).trim()
}

function positiveNumber(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : null
}

function completedAtMs(row) {
  const raw = row?.completedAt ?? row?.completed_at
  if (raw instanceof Date) {
    const ms = raw.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (raw == null || raw === '' || (typeof raw !== 'string' && typeof raw !== 'number')) return null
  const ms = typeof raw === 'number' ? raw : Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

function statisticsTimeMs(options) {
  const raw = options?.asOf ?? options?.nowMs ?? options?.now
  const parsed = raw instanceof Date
    ? raw.getTime()
    : typeof raw === 'number'
      ? raw
      : raw == null || raw === ''
        ? Date.now()
        : Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : Date.now()
}

function historyOwner(row) {
  return row?.ownerId ?? row?.owner_id ?? row?.owner ?? row?.userId ?? row?.user_id ?? row?.studentId
}

function isManualHistoryRow(row) {
  if (
    row?.manual === true ||
    row?.isManual === true ||
    row?.manualEstimate === true ||
    row?.provided === true ||
    row?.isProvided === true
  ) {
    return true
  }
  const source = trimText(row?.estimateSource ?? row?.source).toLowerCase()
  if (!source) return false
  // 'personalized' 仍携带原始规则基准 baseEstimateMin，可参与后续统计；
  // 手工估时没有可比的规则基准，必须排除（即使调用方误传了 baseEstimateMin）。
  return !['rules', 'rule', 'rule_based', 'auto', 'personalized'].includes(source)
}

function isIncompleteHistoryRow(row) {
  if (row?.completed === false || row?.isCompleted === false || row?.done === false || row?.isDone === false) {
    return true
  }
  const status = trimText(row?.status ?? row?.completionStatus).toLowerCase()
  if (!status) return false
  return !['done', 'completed', 'complete', 'finished'].includes(status)
}

function ruleResult(baseEstimateMin, course, sampleCount, reason) {
  const config = PERSONALIZED_ESTIMATE_CONFIG
  let estimateBasis
  if (reason === 'insufficient_samples') {
    estimateBasis =
      `${course} · 已有 ${sampleCount} 条完成记录，满 ${config.minimumSamples} 条后提供建议` +
      ` · 规则 ${baseEstimateMin} 分钟`
  } else if (reason === 'history_unavailable') {
    estimateBasis = `历史耗时暂时无法读取，已回退规则估时：${course} · 规则 ${baseEstimateMin} 分钟`
  } else {
    estimateBasis = `${course} · 规则估时 ${baseEstimateMin} 分钟`
  }
  return {
    baseEstimateMin,
    estimateMin: baseEstimateMin,
    sampleCount,
    factor: 1,
    medianRatio: null,
    estimateSource: 'rules',
    estimateBasis,
    fallbackReason: reason,
    reason,
    minimumSampleCount: config.minimumSamples,
  }
}

/**
 * 用本人的历史完成任务给出估时建议。
 *
 * @param {number} baseEstimateMin 当前任务的原始规则估时
 * @param {string} course 当前任务的课程名（比较前会去掉首尾空格）
 * @param {Array<object>} history 已完成任务行，形状见 docs/组员A-实际耗时与剩余工时反馈.md
 * @param {object|string} [context] 可选的当前任务/身份上下文：
 *   { currentTaskId, currentAssignmentId, ownerId, asOf }。不传时认为 history 已按本人过滤。
 *   asOf 是“统计时点”；晚于该时点的记录不是已完成的真实历史，必须在去重前剔除。
 *   context 也可以是一个 currentTaskId 字符串，便于纯函数单独测试。
 * @returns {{baseEstimateMin:number,estimateMin:number,sampleCount:number,factor:number,
 *   medianRatio:number|null,estimateSource:'rules'|'personalized',estimateBasis:string,
 *   fallbackReason:string|null,minimumSampleCount:number}}
 */
export function personalizeEstimate(baseEstimateMin, course, history, context = {}) {
  const config = PERSONALIZED_ESTIMATE_CONFIG
  const base = Number(baseEstimateMin)
  if (!Number.isFinite(base) || base <= 0) {
    throw new RangeError('baseEstimateMin 必须为正数')
  }
  const options = typeof context === 'string' ? { currentTaskId: context } : context ?? {}
  const normalizedCourse = trimText(course)
  const currentTaskId = options.currentTaskId ?? options.taskId
  const currentAssignmentId = options.currentAssignmentId ?? options.assignmentId
  const ownerId = options.ownerId ?? options.owner ?? options.userId
  const rows = Array.isArray(history) ? history : []
  const asOfMs = statisticsTimeMs(options)

  const candidates = []
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (!row || typeof row !== 'object') continue
    if (normalizedCourse && trimText(row.course) !== normalizedCourse) continue
    if (!normalizedCourse) continue
    if (isManualHistoryRow(row)) continue
    if (isIncompleteHistoryRow(row)) continue
    if (currentTaskId != null && trimText(row.taskId) === trimText(currentTaskId)) continue
    if (currentAssignmentId != null && trimText(row.assignmentId) === trimText(currentAssignmentId)) continue
    if (ownerId != null) {
      const rowOwner = historyOwner(row)
      if (rowOwner != null && String(rowOwner) !== String(ownerId)) continue
    }
    const sampleBase = positiveNumber(row.baseEstimateMin)
    const actual = positiveNumber(row.actualMinutes)
    if (sampleBase == null || actual == null) continue
    // 先剔除缺失/非法完成时间以及晚于统计时点的记录，再做去重和最近 10 条。
    // 否则一条“未来完成”或没有完成时间的脏记录可能挤掉同任务的有效样本。
    const completedMs = completedAtMs(row)
    if (completedMs == null || completedMs > asOfMs) continue

    const taskId = trimText(row.taskId)
    const assignmentId = trimText(row.assignmentId)
    const identity = taskId ? `${assignmentId}\u0000${taskId}` : assignmentId ? `assignment\u0000${assignmentId}` : ''
    if (!identity) continue
    candidates.push({
      identity,
      completedMs,
      index,
      ratio: actual / sampleBase,
    })
  }

  // 同一任务只保留最近一条有效完成记录（A 的接口通常已去重，这里防御性再处理）。
  const latestByTask = new Map()
  for (const candidate of candidates) {
    const current = latestByTask.get(candidate.identity)
    if (
      !current ||
      candidate.completedMs > current.completedMs ||
      (candidate.completedMs === current.completedMs && candidate.index < current.index)
    ) {
      latestByTask.set(candidate.identity, candidate)
    }
  }
  const valid = [...latestByTask.values()]
    .sort((a, b) => b.completedMs - a.completedMs || a.index - b.index)
    .slice(0, config.recentTaskLimit)

  if (valid.length < config.minimumSamples) {
    return ruleResult(base, normalizedCourse, valid.length, 'insufficient_samples')
  }

  const ratios = valid.map(sample => sample.ratio).sort((a, b) => a - b)
  const middle = Math.floor(ratios.length / 2)
  const median = ratios.length % 2 === 0
    ? (ratios[middle - 1] + ratios[middle]) / 2
    : ratios[middle]
  const factor = Math.min(config.maxFactor, Math.max(config.minFactor, median))
  const scaled = Math.round(((base * factor) / config.roundToMinutes) + 1e-12) * config.roundToMinutes
  const estimateMin = Math.min(config.maxTaskMinutes, Math.max(config.minTaskMinutes, scaled))
  const ratioText = median.toFixed(2)
  const factorText = factor.toFixed(2)
  // 说明里必须区分历史原始中位比和夹紧后的实际系数：中位比 3.00 时不是
  // “按 3.00 采用”，而是“按上限采用 1.75”。无夹紧时保持原说明风格。
  let estimateBasis
  if (median > config.maxFactor) {
    estimateBasis = `${normalizedCourse} · 近 ${valid.length} 次用时中位比 ${ratioText}，` +
      `按上限采用 ${factorText}，${base} 分钟调整为 ${estimateMin} 分钟`
  } else if (median < config.minFactor) {
    estimateBasis = `${normalizedCourse} · 近 ${valid.length} 次用时中位比 ${ratioText}，` +
      `按下限采用 ${factorText}，${base} 分钟调整为 ${estimateMin} 分钟`
  } else {
    estimateBasis =
      `${normalizedCourse} · 近 ${valid.length} 次用时中位比 ${ratioText}` +
      ` · 规则 ${base} 分钟 → 采用 ${estimateMin} 分钟`
  }

  return {
    baseEstimateMin: base,
    estimateMin,
    sampleCount: valid.length,
    factor,
    medianRatio: median,
    estimateSource: 'personalized',
    estimateBasis,
    fallbackReason: null,
    reason: null,
    minimumSampleCount: config.minimumSamples,
  }
}

/** 历史不可用或未启用时的规则回退结果（不读取原始学习明细）。 */
export function fallbackToRules(baseEstimateMin, course, reason = 'history_unavailable', sampleCount = 0) {
  const base = Number(baseEstimateMin)
  if (!Number.isFinite(base) || base <= 0) {
    throw new RangeError('baseEstimateMin 必须为正数')
  }
  return ruleResult(base, trimText(course), sampleCount, reason)
}
