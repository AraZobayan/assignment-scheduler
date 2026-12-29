import { api } from './http'

export type Assignment = { id: string; course: string; title: string; dueAt: string }
export type ScheduleStatus = 'DRAFT' | 'ACTIVE'
export type FeedbackStatus = 'partial' | 'done' | 'skipped' | 'unrecorded'

export type ScheduleItem = {
  id: string
  taskId: string
  assignmentId: string
  course: string
  title: string
  start: string
  end: string
  minutes: number
  locked: boolean
  confidence: string
  slotId: string | null
  reason: string
  adjusted: boolean
}

export type ScheduleGap = {
  taskId: string
  assignmentId: string
  course: string
  title: string
  dueAt: string
  remainingMinutes: number
  overdue: boolean
  suggestions: { type: string; label: string; detail: string }[]
}

export type ScheduleRisk = {
  date: string
  level: 'high' | 'medium' | string
  taskId: string
  course: string
  title: string
  remainingMinutes: number
  message: string
}

export type ScheduleSummary = {
  taskCount: number
  itemCount: number
  scheduledMinutes: number
  unscheduledMinutes: number
  gapCount: number
  highRiskCount: number
}

export type ScheduleView = {
  id: string
  week: string
  status: ScheduleStatus
  version: number
  currentVersion: number
  progressVersion: number
  createdAt: string
  updatedAt: string
  acceptedAt: string | null
  items: ScheduleItem[]
  gaps: ScheduleGap[]
  risks: ScheduleRisk[]
  summary: ScheduleSummary
  estimates: {
    taskId: string
    assignmentId: string
    title: string
    estimateMin: number
    remainingMin: number
    risk: string
    source: string
    basis: string
  }[]
}

export type BlockFeedback = {
  actualMinutes: number
  remainingMinutes: number
  status: Exclude<FeedbackStatus, 'unrecorded'>
  revision: number
  recordedAt: string
  effective: boolean
}

export type ProgressItem = ScheduleItem & {
  hasFeedback: boolean
  feedback: BlockFeedback | null
  taskCompleted: boolean
}

export type TaskProgress = {
  taskId: string
  assignmentId: string
  course: string
  title: string
  estimateMin: number
  actualMinutes: number
  remainingMinutes: number
  status: FeedbackStatus
  completed: boolean
  hasFeedback: boolean
  recordedAt: string | null
  effectiveBlockId: string | null
  effectiveScheduleId: string | null
}

export type ProgressSummary = {
  scheduleId: string
  week: string
  status: ScheduleStatus
  scheduleVersion: number
  progressVersion: number
  items: ProgressItem[]
  tasks: TaskProgress[]
}

export type RecoveryPreview = {
  scheduleId: string
  week: string
  scheduleVersion: number
  progressVersion: number
  taskId: string
  remainingMinutes: number
  previousRemainingMinutes: number | null
  existingFutureMinutes: number
  additionalMinutes: number
  removedItemIds: string[]
  items: ScheduleItem[]
  gaps: ScheduleGap[]
  risks: ScheduleRisk[]
  summary: ScheduleSummary
}

export type SaveProgressBody = {
  scheduleVersion: number
  revision: number
  actualMinutes: number
  remainingMinutes: number
  status: Exclude<FeedbackStatus, 'unrecorded'>
  confirmCompleted?: boolean
}

export type AvailabilitySlot = {
  id: string
  start: string
  end: string
  confidence: string
}

export type RecoveryBody = {
  scheduleVersion: number
  progressVersion: number
  taskId: string
  remainingMinutes: number
}

export const scheduleApi = {
  create(week: string, availability: AvailabilitySlot[]) {
    return api<ScheduleView>('schedules', 'POST', { week, availability })
  },
  week(week: string) {
    return api<{ schedule: ScheduleView | null }>('schedules?week=' + encodeURIComponent(week))
  },
  accept(id: string, version: number) {
    return api<ScheduleView>('schedules/' + id + '/accept', 'POST', { version })
  },
  progress(id: string) {
    return api<ProgressSummary>('schedules/' + id + '/progress')
  },
  saveProgress(id: string, itemId: string, body: SaveProgressBody) {
    return api<ProgressSummary>(
      'schedules/' + id + '/items/' + encodeURIComponent(itemId) + '/progress',
      'PUT',
      body,
    )
  },
  previewRecovery(id: string, body: RecoveryBody) {
    return api<RecoveryPreview>('schedules/' + id + '/recover/preview', 'POST', body)
  },
  confirmRecovery(id: string, body: RecoveryBody) {
    return api<ScheduleView>('schedules/' + id + '/recover/confirm', 'POST', body)
  },
}
