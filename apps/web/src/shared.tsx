import { useEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'

export type Assignment = {
  id: string
  course: string
  title: string
  dueAt: string
  deliverable: string
  constraints: string
}
export type Slot = { day: number; start: string; end: string; name?: string }
export type Profile = { version: number; classes: Slot[]; study: Slot[] }
export type Block = {
  id: string
  taskId: string
  assignmentId: string
  course: string
  title: string
  start: string
  end: string
  locked: boolean
  adjusted: boolean
  reason: string
  minutes: number
}
type Interval = { start: string; end: string; minutes: number }
type Decision = {
  original: Interval
  blockedMinutes: number
  window: Interval
  capacityMinutes: number
  usedMinutes: number
  taskMinutes: number
  earlierDeadlines: number
  confidenceFactor: number
  minChunk: number
  maxChunk: number
  dueAt: string
  beforeDeadline: boolean
  noOverlap: boolean
}
export type ChangeKind = 'added' | 'removed' | 'moved' | 'locked' | 'unlocked' | 'kept'
type Summary = { scheduledMinutes: number; unscheduledMinutes: number; itemCount: number; taskCount: number }
export type Estimate = {
  taskId: string
  assignmentId: string
  title: string
  course?: string
  estimateMin: number
  // 手工估时没有可信的规则基准，服务端返回 null，不能拿手工分钟数冒充基准。
  baseEstimateMin: number | null
  remainingMin?: number
  sampleCount: number
  factor: number
  // 历史原始中位比；factor 是夹紧到 0.75–1.75 后的实际采用系数。
  medianRatio?: number | null
  risk?: string
  source: string
  basis: string
  estimateSource?: string
  estimateBasis?: string
  fallbackReason?: string | null
}
export type EstimateAdvice = Pick<
  Estimate,
  'taskId' | 'assignmentId' | 'title' | 'course' | 'baseEstimateMin' | 'estimateMin'
  | 'sampleCount' | 'factor' | 'medianRatio' | 'estimateSource' | 'estimateBasis' | 'fallbackReason'
>
export type EstimatePreview = {
  week: string
  minimumSampleCount: number
  historyUnavailable: boolean
  usePersonalized?: boolean | null
  changed?: boolean
  estimates: EstimateAdvice[]
}
export type Plan = {
  id: string
  week: string
  version: number
  timetableVersion: number
  status: 'DRAFT' | 'ACTIVE'
  items: Block[]
  gaps: {
    taskId: string
    assignmentId: string
    title: string
    course: string
    remainingMinutes: number
    dueAt: string
    suggestions: { detail: string }[]
  }[]
  risks: { taskId: string; message: string }[]
  estimates: Estimate[]
  summary: Summary
  preferences: { bufferRatio: number }
  usePersonalized: boolean
  decisions: Record<string, Decision | null>
  comparison: {
    version: number
    operation: 'edit' | 'replan' | 'supplement' | 'recover'
    summary: Summary
    changes: { kind: ChangeKind; before: Block | null; after: Block | null }[]
  } | null
}
export type Preview = Pick<Plan, 'version' | 'items' | 'gaps' | 'summary' | 'timetableVersion'> & {
  assignmentIds: string[]
}
export type WeekData = {
  schedule: Plan | null
  assignments: Assignment[]
  workload: { id: string; minutes: number; reservedMinutes: number }[]
  currentGaps?: Plan['gaps']
  expiredBlocks: boolean
  stale: boolean
}
export type Reminder = {
  id: string
  kind: string
  course: string
  title: string
  triggerAt: string
  referenceAt: string
  nextAttemptAt: string | null
  status: string
  attempts: number
  ackedAt: string | null
  deliveredChannel: string | null
  lastError: string | null
  quietUntil: string | null
  leadMinutes: number
  deliveredAt: string | null
}
export type Page = 'plan' | 'import' | 'classes' | 'reminders' | 'account'
export type Account = { nickname: string; email: string | null; verifiedAt: string | null; smtpConfigured: boolean; emailWebhook: boolean }
export type Go = (page: Page) => void
export const weekNames = Array.from('一二三四五六日', (d) => '周' + d)
export const local = (value: string | number = Date.now()) =>
  new Date(new Date(value).getTime() + 28800000).toISOString().slice(0, 16)
export const addDay = (date: string, n: number) =>
  new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10)
export function monday(date = local().slice(0, 10)) {
  return addDay(date, -((new Date(date).getUTCDay() + 6) % 7))
}
export function dateLabel(v: string) {
  return Number(v.slice(5, 7)) + '月' + Number(v.slice(8, 10)) + '日'
}
export function when(v: string) {
  const d = local(v)
  return dateLabel(d) + ' ' + d.slice(11)
}
export function duration(m: number) {
  return [m >= 60 ? Math.floor(m / 60) + ' 小时' : '', m % 60 || !m ? (m % 60) + ' 分钟' : '']
    .filter(Boolean)
    .join(' ')
}
export function message(e: unknown) {
  return e instanceof Error && !(e instanceof TypeError)
    ? e.message
    : '服务连接失败，请检查 API 后重试。'
}
export function Modal({
  title,
  close,
  children,
}: {
  title: string
  close: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = ref.current!
    node.showModal()
    return () => node.close()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={event => {
        event.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === ref.current && e.clientX) {
          const r = ref.current.getBoundingClientRect()
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
            close()
        }
      }}
    >
      <h2>
        {title}
        <button aria-label="关闭" onClick={close}>
          <X />
        </button>
      </h2>
      {children}
    </dialog>
  )
}
