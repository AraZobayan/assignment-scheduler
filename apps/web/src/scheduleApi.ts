import { api } from './api'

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
  status: 'DRAFT' | 'ACTIVE'
  scheduleVersion: number
  progressVersion: number
  items: ProgressItem[]
  tasks: TaskProgress[]
}

export type SaveProgressBody = {
  scheduleVersion: number
  revision: number
  actualMinutes: number
  remainingMinutes: number
  status: Exclude<FeedbackStatus, 'unrecorded'>
  confirmCompleted?: boolean
}

export const scheduleApi = {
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
}
