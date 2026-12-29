import { useEffect, useRef, useState, type FormEvent } from 'react'
import { AlertTriangle, Check, Clock, RefreshCw, X } from 'lucide-react'
import type { ApiError } from './api'
import { scheduleApi, type ProgressItem, type ProgressSummary, type TaskProgress } from './scheduleApi'
import { formatBeijingDateTime, formatBeijingTime, formatMinutes, statusText } from './scheduleFormat'

type Props = {
  scheduleId: string
  item: ProgressItem
  task: TaskProgress | undefined
  progress: ProgressSummary
  onClose: () => void
  onSaved: (updated: ProgressSummary) => void
  onRefresh: () => Promise<void>
}

type Status = 'partial' | 'done' | 'skipped'

const conflictCodes = new Set([
  'VERSION_CONFLICT',
  'PROGRESS_REVISION_CONFLICT',
  'PROGRESS_CONFLICT',
  'SCHEDULE_NOT_ACTIVE',
])

function integer(value: string) {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return NaN
  return Number(trimmed)
}

export function ProgressDialog({ scheduleId, item, task, progress, onClose, onSaved, onRefresh }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const existing = item.feedback
  const [status, setStatus] = useState<Status>(existing?.status ?? 'partial')
  const [actual, setActual] = useState(existing ? String(existing.actualMinutes) : '')
  const [remaining, setRemaining] = useState(
    // 编辑历史反馈时只覆盖这一块的数据，不能默认填入任务最新汇总值
    // （否则修改较早时间块的实际投入会顺手改掉它的剩余工时）。
    String(existing ? existing.remainingMinutes : task?.remainingMinutes ?? item.minutes),
  )
  const [saving, setSaving] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState('')
  const [completionRequired, setCompletionRequired] = useState(false)
  const [completionConfirmed, setCompletionConfirmed] = useState(false)
  const taskActual = task?.actualMinutes ?? 0
  const taskRemaining = task?.remainingMinutes ?? item.minutes

  useEffect(() => {
    const node = dialog.current
    if (!node) return
    if (!node.open) node.showModal()
    return () => {
      if (node.open) node.close()
    }
  }, [])

  function changeStatus(next: Status) {
    setStatus(next)
    setError('')
    if (next === 'skipped') setActual('0')
    if (next === 'done') setRemaining('0')
    if (next === 'partial') {
      if (actual === '0') setActual('')
      if (remaining === '0') setRemaining(String(Math.max(1, taskRemaining || 1)))
    }
  }

  function validate() {
    const actualMinutes = status === 'skipped' ? 0 : integer(actual)
    const remainingMinutes = status === 'done' ? 0 : integer(remaining)
    if (status !== 'skipped' && (!Number.isInteger(actualMinutes) || actualMinutes < 1 || actualMinutes > 1440)) {
      return { message: '本次实际投入必须是 1–1440 的整数分钟。' }
    }
    if (status === 'skipped' && actual !== '0' && actual.trim() !== '') {
      return { message: '本次未做时，实际投入应为 0。' }
    }
    if (status !== 'done' && (!Number.isInteger(remainingMinutes) || remainingMinutes < 1 || remainingMinutes > 480)) {
      return { message: '剩余总工时必须是 1–480 的整数分钟。' }
    }
    return { actualMinutes, remainingMinutes }
  }

  async function save(confirm: boolean) {
    const checked = validate()
    if ('message' in checked) {
      setError(checked.message ?? '请检查输入。')
      return
    }
    if (completionRequired && !confirm) {
      setError('该任务已标记完成，请先勾选确认后再提交。')
      return
    }
    setSaving(true)
    setError('')
    setConflict('')
    try {
      const updated = await scheduleApi.saveProgress(scheduleId, item.id, {
        scheduleVersion: progress.scheduleVersion,
        revision: existing?.revision ?? 0,
        actualMinutes: checked.actualMinutes!,
        remainingMinutes: checked.remainingMinutes!,
        status,
        ...(completionRequired && confirm ? { confirmCompleted: true } : {}),
      })
      onSaved(updated)
      onClose()
    } catch (caught) {
      const apiError = caught as ApiError
      if (apiError.code === 'COMPLETION_CONFIRMATION_REQUIRED') {
        setCompletionRequired(true)
        setCompletionConfirmed(false)
        setError('该任务之前已标记完成。修改会重开任务，请勾选确认后再提交。')
      } else if (apiError.code && conflictCodes.has(apiError.code)) {
        setConflict(apiError.message)
      } else {
        setError(caught instanceof Error ? caught.message : '保存失败，请重试。')
      }
    } finally {
      setSaving(false)
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    void save(completionRequired && completionConfirmed)
  }

  async function refresh() {
    setRefreshing(true)
    setError('')
    try {
      await onRefresh()
      onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '刷新失败，请重试。')
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <dialog
      ref={dialog}
      className="progress-dialog"
      aria-label="记录学习进度"
      onCancel={event => {
        event.preventDefault()
        if (!saving && !refreshing) onClose()
      }}
    >
      <form onSubmit={submit}>
        <h2 className="dialog-title">
          <span><Clock size={20} />记录学习进度</span>
          <button type="button" aria-label="关闭" disabled={saving || refreshing} onClick={onClose}><X /></button>
        </h2>

        <div className="progress-task">
          <strong>{item.course} · {item.title}</strong>
          <span>{formatBeijingDateTime(item.start)}–{formatBeijingTime(item.end)}</span>
        </div>

        <div className="progress-facts">
          <div><span>本时间块计划</span><b>{formatMinutes(item.minutes)}</b></div>
          <div><span>该任务累计实际投入</span><b>{formatMinutes(taskActual)}</b></div>
          <div><span>该任务剩余总工时</span><b>{formatMinutes(taskRemaining)}</b></div>
        </div>

        {existing ? (
          <p className="notice">
            此前已反馈：{statusText[existing.status]} · 本时间块累计投入 {formatMinutes(existing.actualMinutes)} ·
            剩余 {formatMinutes(existing.remainingMinutes)} · 记录于 {formatBeijingDateTime(existing.recordedAt)}
          </p>
        ) : <p className="notice">这个时间块尚未反馈。保存后仍可修改，修改会覆盖旧反馈。</p>}

        {error && <p className="error" role="alert">{error}</p>}
        {conflict && (
          <div className="conflict-box" role="alert">
            <p>{conflict}。为避免覆盖别人的修改，请刷新最新排期和进度后重试。</p>
            <button type="button" onClick={() => void refresh()} disabled={refreshing || saving}>
              <RefreshCw />{refreshing ? '刷新中…' : '刷新最新数据'}
            </button>
          </div>
        )}

        <fieldset className="status-field">
          <legend>学习结果</legend>
          <div className="status-options">
            {(['partial', 'done', 'skipped'] as const).map(value => (
              <label key={value} className={status === value ? 'picked' : ''}>
                <input type="radio" name="progress-status" value={value} checked={status === value}
                  disabled={saving || !!conflict} onChange={() => changeStatus(value)} />
                {statusText[value]}
              </label>
            ))}
          </div>
          <small>未完成：还需要继续做；已完成：剩余工时自动记为 0；本次未做：实际投入为 0。</small>
        </fieldset>

        <div className="field">
          <label htmlFor="actual-minutes">
            截止本次，这个时间块累计实际投入（分钟）
            <small>按这个时间块累计填写，不是本次新增分钟</small>
          </label>
          <input id="actual-minutes" type="number" min="0" max="1440" step="1"
            inputMode="numeric" value={status === 'skipped' ? '0' : actual}
            disabled={saving || status === 'skipped' || !!conflict}
            onChange={event => setActual(event.target.value)} required />
        </div>

        <div className="field">
          <label htmlFor="remaining-minutes">
            剩余总工时（分钟）
            <small>从当前时刻起，这个任务总共还需要投入的分钟数；包含已排上的未来时间块</small>
          </label>
          <input id="remaining-minutes" type="number" min="0" max="480" step="1"
            inputMode="numeric" value={status === 'done' ? '0' : remaining}
            disabled={saving || status === 'done' || !!conflict}
            onChange={event => setRemaining(event.target.value)} required />
        </div>

        {completionRequired && (
          <label className="confirm-box">
            <input type="checkbox" checked={completionConfirmed}
              onChange={event => setCompletionConfirmed(event.target.checked)} />
            <AlertTriangle size={16} />
            我确认修改这个已标记完成的任务，并重新计算任务状态
          </label>
        )}

        <div className="actions">
          <button type="button" onClick={onClose} disabled={saving || refreshing}>取消</button>
          <button type="submit" className="primary" disabled={saving || refreshing || !!conflict}>
            <Check />{saving ? '保存中…' : '保存反馈'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
