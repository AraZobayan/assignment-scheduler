import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Check, RefreshCw, RotateCcw, X } from 'lucide-react'
import { ApiError } from './http'
import {
  scheduleApi,
  type ProgressSummary,
  type RecoveryPreview,
  type ScheduleView,
  type TaskProgress,
} from './scheduleApi'
import { formatBeijingDateTime, formatBeijingTime, formatMinutes } from './scheduleFormat'

type Props = {
  schedule: ScheduleView
  task: TaskProgress
  progress: ProgressSummary
  onClose: () => void
  onConfirmed: (updated: ScheduleView) => Promise<void>
  onRefresh: () => Promise<void>
}

const conflictCodes = new Set(['VERSION_CONFLICT', 'PROGRESS_CONFLICT'])

export function RecoveryDialog({ schedule, task, progress, onClose, onConfirmed, onRefresh }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const currentIds = useRef(new Set(schedule.items.map(item => item.id)))
  const [preview, setPreview] = useState<RecoveryPreview | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState('')

  useEffect(() => {
    const node = dialog.current
    if (!node) return
    if (!node.open) node.showModal()
    return () => {
      if (node.open) node.close()
    }
  }, [])

  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    scheduleApi
      .previewRecovery(schedule.id, {
        scheduleVersion: progress.scheduleVersion,
        progressVersion: progress.progressVersion,
        taskId: task.taskId,
        remainingMinutes: task.remainingMinutes,
      })
      .then(result => {
        if (active) setPreview(result)
      })
      .catch(caught => {
        if (!active) return
        if (caught instanceof ApiError && caught.code && conflictCodes.has(caught.code)) {
          setConflict(caught.message)
        } else {
          setError(caught instanceof Error ? caught.message : '预览失败，请重试。')
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [schedule.id, task.taskId, task.remainingMinutes, progress.scheduleVersion, progress.progressVersion])

  async function confirm() {
    if (!preview) return
    setSaving(true)
    setError('')
    setConflict('')
    try {
      const updated = await scheduleApi.confirmRecovery(schedule.id, {
        scheduleVersion: preview.scheduleVersion,
        progressVersion: preview.progressVersion,
        taskId: task.taskId,
        remainingMinutes: preview.remainingMinutes,
      })
      await onConfirmed(updated)
      onClose()
    } catch (caught) {
      if (caught instanceof ApiError && caught.code && conflictCodes.has(caught.code)) {
        setConflict(caught.message)
      } else {
        setError(caught instanceof Error ? caught.message : '重排失败，请重试。')
      }
    } finally {
      setSaving(false)
    }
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

  const targetItems = preview?.items.filter(item => item.taskId === task.taskId) ?? []

  return (
    <dialog
      ref={dialog}
      className="recovery-dialog"
      aria-label="按剩余工时重排"
      onCancel={event => {
        event.preventDefault()
        if (!saving && !refreshing) onClose()
      }}
    >
      <h2 className="dialog-title">
        <span><RotateCcw size={20} />预览重排</span>
        <button type="button" aria-label="关闭" disabled={saving || refreshing} onClick={onClose}><X /></button>
      </h2>

      <div className="progress-task">
        <strong>{task.course} · {task.title}</strong>
        <span>剩余总工时 {formatMinutes(task.remainingMinutes)}</span>
      </div>

      {loading && <p className="empty">正在计算重排预览…</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {conflict && (
        <div className="conflict-box" role="alert">
          <p>{conflict}。当前排期或学习进度已经变化，请刷新后重新预览。</p>
          <button type="button" onClick={() => void refresh()} disabled={refreshing || saving}>
            <RefreshCw />{refreshing ? '刷新中…' : '刷新最新数据'}
          </button>
        </div>
      )}

      {preview && !loading && (
        <>
          <div className="progress-facts">
            <div><span>未来已排上的时间</span><b>{formatMinutes(preview.existingFutureMinutes)}</b></div>
            <div><span>本次需要新增安排</span><b>{formatMinutes(preview.additionalMinutes)}</b></div>
            <div><span>重排后版本</span><b>版本 {preview.scheduleVersion + 1}</b></div>
          </div>

          <p className="notice">
            剩余总工时是未来还需要投入的总量。系统会保留未来已排时间，只为不足部分追加时间块。
          </p>

          {preview.additionalMinutes === 0 ? (
            <p className="success-note">未来已经排上的时间足够完成剩余工时，本次无需追加时间块。</p>
          ) : (
            <div className="recovery-list">
              <h3>重排后的任务时间块</h3>
              {targetItems.map(item => (
                <div className="recovery-item" key={item.id}>
                  <span>
                    {formatBeijingDateTime(item.start)}–{formatBeijingTime(item.end)}
                    {!currentIds.current.has(item.id) && <em>新增</em>}
                  </span>
                  <b>{formatMinutes(item.minutes)}</b>
                </div>
              ))}
            </div>
          )}

          <p className="notice">
            确认后会生成新的排期版本，原排期保留在版本历史中；只有确认后才会更新当前排期。
          </p>
        </>
      )}

      <div className="actions">
        <button type="button" onClick={onClose} disabled={saving || refreshing}>取消</button>
        <button type="button" className="primary" onClick={() => void confirm()}
          disabled={!preview || saving || refreshing || !!conflict || preview.additionalMinutes === 0}>
          <Check />{saving ? '重排中…' : '确认重排'}
        </button>
      </div>
      {preview && preview.additionalMinutes > 0 && preview.gaps.length > 0 && (
        <p className="warn">
          <AlertTriangle size={15} /> 预览中仍有 {preview.gaps.length} 项无法排入，可调整可用时间后再试。
        </p>
      )}
    </dialog>
  )
}
