import { useState } from 'react'
import { api, type ApiError } from './api'
import { AddedBlocks } from './PlanInsights'
import { Modal, message, when, type Assignment, type Plan, type Preview } from './shared'

type RecoveryPreview = Omit<Preview, 'assignmentIds'> & {
  taskId: string
  remainingMinutes: number
  futureMinutes: number
  extraMinutes: number
  previousGap: number
  demandVersion: number
  progressVersion: number
  taskProgressVersion: number
  changed: boolean
}
type Props = {
  plan: Plan
  assignments: Assignment[]
  initial: { taskId?: string; remainingMinutes?: number }
  progressVersion?: number
  completedTaskIds?: string[]
  close: () => void
  reload: () => void
  accepted: (plan: Plan) => void
}

export function RecoveryDialog({ plan, assignments, initial, progressVersion = 0, completedTaskIds = [], close, reload, accepted }: Props) {
  const available = plan.estimates.filter(t => !completedTaskIds.includes(t.taskId))
  const [taskId, setTaskId] = useState(
    initial.taskId && available.some(t => t.taskId === initial.taskId)
      ? initial.taskId
      : available[0]?.taskId,
  )
  const [minutes, setMinutes] = useState(initial.remainingMinutes?.toString() ?? '')
  const [preview, setPreview] = useState<RecoveryPreview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ApiError>()
  const task = plan.estimates.find(t => t.taskId === taskId)
  const assignment = assignments.find(a => a.id === task?.assignmentId)
  const path = 'schedules/' + plan.id + '/recover'
  const remainingMinutes = Number(minutes)
  const valid = Number.isInteger(remainingMinutes) && remainingMinutes >= 1 && remainingMinutes <= 480

  function reset() {
    setPreview(undefined)
    setError(undefined)
  }
  async function submit() {
    if (!task || !valid || busy) return
    setBusy(true)
    setError(undefined)
    const body = { version: plan.version, progressVersion, taskId, remainingMinutes }
    try {
      if (preview?.changed) {
        accepted(await api<Plan>(path + '/accept', 'POST', { ...body, preview }))
      } else {
        setPreview(await api<RecoveryPreview>(path, 'POST', body))
      }
    } catch (e) {
      setPreview(undefined)
      setError(e as ApiError)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="未完成重排" close={() => { if (!busy) close() }}>
      <label>选择未完成的任务
        <select value={taskId} disabled={busy} onChange={e => {
          setTaskId(e.target.value)
          setMinutes('')
          reset()
        }}>
          {available.map(t => <option key={t.taskId} value={t.taskId}>
            {assignments.find(a => a.id === t.assignmentId)?.course} · {t.title}
          </option>)}
        </select>
      </label>
      <p className="muted">原估时 {task?.estimateMin} 分钟{assignment && ' · ' + when(assignment.dueAt) + ' 截止'}</p>
      <label>从现在起还需多少分钟？
        <input type="number" min={1} max={480} step={1} value={minutes} disabled={busy}
          placeholder="填写 1–480 的整数" onChange={e => { setMinutes(e.target.value); reset() }} />
      </label>
      {!available.length && <p className="notice">本周任务都已完成，没有可重排的未完成任务。</p>}
      {!preview && <p className="muted">填写剩余总时间，包含已经安排的未来时段。系统会扣除各周尚可使用的时间，只在所选周追加缺少的部分。</p>}
      {minutes && !valid && <p role="alert" className="error">请输入 1–480 之间的整数。</p>}
      {preview && <section aria-live="polite">
        <p className="reason">还需 {remainingMinutes} 分钟，已有安排可用 {preview.futureMinutes} 分钟。
          <strong>{preview.extraMinutes ? '需再排 ' + preview.extraMinutes + ' 分钟。' : '已有安排足够，无需新增时间块。'}</strong>
        </p>
        {(preview.changed || preview.extraMinutes > 0) && <AddedBlocks preview={preview} />}
        {preview.changed && <p className="muted">
          确认后生成 V{plan.version + 1}。
          {preview.summary.unscheduledMinutes === 0
            ? '这项任务的剩余时间已全部排入。'
            : '未排入的时间将保留为待排缺口。'}
          取消将保留当前版本。
        </p>}
      </section>}
      {error && <p role="alert" className="error">{message(error)}{' '}
        {error.status === 409 && <button onClick={reload}>刷新周计划</button>}
      </p>}
      <div className="actions">
        <button disabled={busy} onClick={close}>取消</button>
        <button className="primary" disabled={busy || !valid || !task || preview?.changed === false}
          onClick={() => void submit()}>
          {busy ? '处理中…' : !preview ? '预览重排' : !preview.changed ? '无变更'
            : preview.items.length ? '确认重排' : '仅更新缺口'}
        </button>
      </div>
    </Modal>
  )
}
