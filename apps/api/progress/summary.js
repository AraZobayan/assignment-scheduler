const SEP = '\u0000'

function blockKey(scheduleId, itemId) {
  return `${scheduleId}${SEP}${itemId}`
}

function taskKey(assignmentId, taskId) {
  return `${assignmentId}${SEP}${taskId}`
}

function itemEndMs(item) {
  if (!item || !item.end) return 0
  const value = Date.parse(item.end)
  return Number.isFinite(value) ? value : 0
}

function compareRows(a, b, itemsByBlock) {
  const aItem = itemsByBlock.get(blockKey(a.scheduleId, a.itemId))
  const bItem = itemsByBlock.get(blockKey(b.scheduleId, b.itemId))
  return (
    itemEndMs(aItem) - itemEndMs(bItem) ||
    String(a.recordedAt ?? '').localeCompare(String(b.recordedAt ?? '')) ||
    String(a.scheduleId ?? '').localeCompare(String(b.scheduleId ?? '')) ||
    String(a.itemId).localeCompare(String(b.itemId))
  )
}

/**
 * 汇总某个排期的学习反馈。
 *
 * 当前周的逐块记录只取当前排期；任务的累计实际投入、剩余工时和完成状态则
 * 跨该用户所有生效排期汇总。实际投入按所有时间块记录相加，剩余和状态取
 * “时间块结束时间最晚”的学习结果，避免修正早先时间块时覆盖之后的结果。
 */
export function buildProgressSummary(record, rows = [], { progressVersion, records } = {}) {
  const byId = new Map()
  for (const candidate of records ?? [record]) {
    if (candidate?.id) byId.set(candidate.id, candidate)
  }
  if (record?.id && (record.status === 'ACTIVE' || byId.has(record.id))) byId.set(record.id, record)
  const allRecords = [...byId.values()]

  const itemsByBlock = new Map()
  for (const candidate of allRecords) {
    for (const snapshot of [candidate.current, ...(candidate.history ?? [])]) {
      for (const item of snapshot?.items ?? []) {
        itemsByBlock.set(blockKey(candidate.id, item.id), item)
      }
    }
  }
  for (const row of rows) {
    const key = blockKey(row.scheduleId, row.itemId)
    if (!itemsByBlock.has(key)) {
      itemsByBlock.set(key, {
        id: row.itemId,
        taskId: row.taskId,
        assignmentId: row.assignmentId,
        start: null,
        end: null,
      })
    }
  }

  const courseByAssignment = new Map()
  for (const candidate of allRecords) {
    for (const assignment of candidate.input?.assignments ?? []) {
      if (!courseByAssignment.has(assignment.id)) courseByAssignment.set(assignment.id, assignment.course)
    }
  }

  const rowsByTask = new Map()
  for (const row of rows) {
    const key = taskKey(row.assignmentId, row.taskId)
    if (!rowsByTask.has(key)) rowsByTask.set(key, [])
    rowsByTask.get(key).push(row)
  }

  const currentTasks = record.input?.tasks ?? []
  const taskSummaries = new Map()
  const tasks = currentTasks.map(task => {
    const key = taskKey(task.assignmentId, task.id)
    const related = [...(rowsByTask.get(key) ?? [])]
    const sorted = related.sort((a, b) => compareRows(a, b, itemsByBlock))
    const latest = sorted.length ? sorted[sorted.length - 1] : null
    const summary = {
      taskId: task.id,
      assignmentId: task.assignmentId,
      course: courseByAssignment.get(task.assignmentId) ?? '',
      title: task.title,
      estimateMin: task.estimateMin,
      actualMinutes: related.reduce((sum, row) => sum + row.actualMinutes, 0),
      remainingMinutes: latest ? latest.remainingMinutes : (task.remainingMin ?? task.estimateMin),
      status: latest ? latest.status : 'unrecorded',
      completed: latest?.status === 'done',
      hasFeedback: related.length > 0,
      recordedAt: latest?.recordedAt ?? null,
      effectiveBlockId: latest?.itemId ?? null,
      effectiveScheduleId: latest?.scheduleId ?? null,
    }
    taskSummaries.set(key, summary)
    return summary
  })

  const rowByBlock = new Map(rows.map(row => [blockKey(row.scheduleId, row.itemId), row]))
  const items = (record.current?.items ?? []).map(item => {
    const feedback = rowByBlock.get(blockKey(record.id, item.id)) ?? null
    const task = taskSummaries.get(taskKey(item.assignmentId, item.taskId))
    return {
      ...item,
      hasFeedback: Boolean(feedback),
      feedback: feedback
        ? {
            actualMinutes: feedback.actualMinutes,
            remainingMinutes: feedback.remainingMinutes,
            status: feedback.status,
            revision: feedback.revision,
            recordedAt: feedback.recordedAt,
            effective:
              task?.effectiveScheduleId === record.id && task?.effectiveBlockId === item.id,
          }
        : null,
      taskCompleted: task?.completed === true,
    }
  })

  return structuredClone({
    scheduleId: record.id,
    week: record.week,
    status: record.status,
    scheduleVersion: record.version,
    progressVersion:
      Number.isInteger(progressVersion) ? progressVersion : (record.progressVersion ?? 0),
    items,
    tasks,
  })
}
