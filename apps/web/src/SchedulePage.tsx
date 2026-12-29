import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Calendar,
  Check,
  Clock,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react'
import { ProgressDialog } from './ProgressDialog'
import { RecoveryDialog } from './RecoveryDialog'
import { ApiError } from './http'
import {
  scheduleApi,
  type Assignment,
  type ProgressItem,
  type ProgressSummary,
  type ScheduleView,
  type TaskProgress,
} from './scheduleApi'
import {
  formatBeijingDateTime,
  formatBeijingDay,
  formatBeijingTime,
  formatMinutes,
  statusText,
} from './scheduleFormat'

type Props = {
  assignments: Assignment[]
  onGoImport: () => void
}

type AvailabilityRow = { key: number; day: number; start: string; end: string }

const days = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
let rowSeed = 0

function defaultAvailability(): AvailabilityRow[] {
  const rows: AvailabilityRow[] = []
  for (let day = 1; day <= 5; day += 1) {
    rows.push({ key: ++rowSeed, day, start: '19:00', end: '22:00' })
  }
  rows.push({ key: ++rowSeed, day: 6, start: '10:00', end: '12:00' })
  rows.push({ key: ++rowSeed, day: 6, start: '14:00', end: '18:00' })
  rows.push({ key: ++rowSeed, day: 7, start: '14:00', end: '18:00' })
  return rows
}

function beijingToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
}

function mondayOf(date: string) {
  const day = new Date(`${date}T00:00:00Z`)
  const offset = (day.getUTCDay() + 6) % 7
  day.setUTCDate(day.getUTCDate() - offset)
  return day.toISOString().slice(0, 10)
}

function addDays(date: string, offset: number) {
  const day = new Date(`${date}T00:00:00Z`)
  day.setUTCDate(day.getUTCDate() + offset)
  return day.toISOString().slice(0, 10)
}

function messageOf(caught: unknown) {
  return caught instanceof Error && !(caught instanceof TypeError)
    ? caught.message
    : '请检查 API 连接后重试。'
}

export function SchedulePage({ assignments, onGoImport }: Props) {
  const [week, setWeek] = useState(() => mondayOf(beijingToday()))
  const [rows, setRows] = useState<AvailabilityRow[]>(() => defaultAvailability())
  const [schedule, setSchedule] = useState<ScheduleView | null>(null)
  const [progress, setProgress] = useState<ProgressSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [progressTarget, setProgressTarget] = useState<ProgressItem | null>(null)
  const [recoveryTask, setRecoveryTask] = useState<TaskProgress | null>(null)
  const request = useRef(0)

  useEffect(() => {
    const current = ++request.current
    setSchedule(null)
    setProgress(null)
    setProgressTarget(null)
    setRecoveryTask(null)
    setNotice('')
    setError('')
    setLoading(true)
    scheduleApi
      .week(week)
      .then(async result => {
        const nextProgress = result.schedule?.status === 'ACTIVE'
          ? await scheduleApi.progress(result.schedule.id)
          : null
        if (current !== request.current) return
        setSchedule(result.schedule)
        setProgress(nextProgress)
      })
      .catch(caught => {
        if (current === request.current) setError(messageOf(caught))
      })
      .finally(() => {
        if (current === request.current) setLoading(false)
      })
  }, [week])

  async function refreshCurrent() {
    const result = await scheduleApi.week(week)
    const nextProgress = result.schedule?.status === 'ACTIVE'
      ? await scheduleApi.progress(result.schedule.id)
      : null
    setSchedule(result.schedule)
    setProgress(nextProgress)
  }

  function availabilityPayload() {
    if (!rows.length) throw Error('至少保留一段可用时间。')
    for (const [index, row] of rows.entries()) {
      if (!row.start || !row.end || row.end <= row.start) {
        throw Error(`第 ${index + 1} 行可用时间的结束时间必须晚于开始时间。`)
      }
    }
    return rows.map(row => {
      const date = addDays(week, row.day - 1)
      return {
        id: `slot-${row.key}`,
        start: `${date}T${row.start}:00+08:00`,
        end: `${date}T${row.end}:00+08:00`,
        confidence: 'confirmed',
      }
    })
  }

  async function generate() {
    if (!assignments.length) {
      setError('请先在“导入作业”页确认至少一份作业，再生成排期。')
      return
    }
    let availability
    try {
      availability = availabilityPayload()
    } catch (caught) {
      setError(messageOf(caught))
      return
    }
    setBusy('generate')
    setError('')
    setNotice('')
    try {
      const created = await scheduleApi.create(week, availability)
      setSchedule(created)
      setProgress(null)
      setNotice('排期草稿已生成。确认时间块后点击“接受排期”，排期才会生效。')
    } catch (caught) {
      setError(messageOf(caught))
      if (caught instanceof ApiError && caught.code === 'SCHEDULE_EXISTS') {
        void refreshCurrent().catch(() => undefined)
      }
    } finally {
      setBusy('')
    }
  }

  async function accept() {
    if (!schedule) return
    setBusy('accept')
    setError('')
    try {
      await scheduleApi.accept(schedule.id, schedule.version)
      await refreshCurrent()
      setNotice('排期已生效。现在可以按时间块记录学习进度，并根据剩余工时预览重排。')
    } catch (caught) {
      setError(messageOf(caught))
      if (caught instanceof ApiError && caught.code === 'VERSION_CONFLICT') {
        void refreshCurrent().catch(() => undefined)
      }
    } finally {
      setBusy('')
    }
  }

  async function recovered() {
    if (!schedule) return
    await refreshCurrent()
    setNotice('已按剩余工时重排并生成新版本，原排期保留在版本历史中。')
  }

  const activeItems: ProgressItem[] = progress?.items ?? (schedule?.items ?? []).map(item => ({
    ...item,
    hasFeedback: false,
    feedback: null,
    taskCompleted: false,
  }))
  const taskFor = (item: ProgressItem): TaskProgress | undefined =>
    progress?.tasks.find(task => task.taskId === item.taskId && task.assignmentId === item.assignmentId)

  return (
    <>
      <div className="heading">
        <h1>排期与学习进度</h1>
        <span className="week-caption">按周排期 · 已生效后可记录学习进度</span>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice success-note" role="status">{notice}</p>}

      <section className="schedule-panel">
        <div className="schedule-head">
          <h2><Calendar />排期周</h2>
          <div className="week-picker">
            <label htmlFor="schedule-week">选择所在周（自动取周一）</label>
            <input id="schedule-week" type="date" value={week}
              onChange={event => {
                if (event.target.value) setWeek(mondayOf(event.target.value))
              }} />
            <small>{week}（周一）至 {addDays(week, 6)}（周日）</small>
          </div>
          <button type="button" className="icon-button" aria-label="刷新本周排期"
            title="刷新本周排期" onClick={() => void refreshCurrent().catch(caught => setError(messageOf(caught)))}>
            <RefreshCw />
          </button>
        </div>

        {loading ? <p className="empty">正在读取本周排期…</p> : schedule ? (
          <>
            <div className="schedule-status">
              <span className={'status-pill ' + (schedule.status === 'ACTIVE' ? 'active' : 'draft')}>
                {schedule.status === 'ACTIVE' ? '已生效' : '草稿'}
              </span>
              <span>版本 {schedule.version}</span>
              <span>共 {schedule.items.length} 个时间块</span>
              <span>已排 {formatMinutes(schedule.summary.scheduledMinutes)}</span>
              {schedule.summary.unscheduledMinutes > 0 && (
                <span>未排 {formatMinutes(schedule.summary.unscheduledMinutes)}</span>
              )}
              {schedule.summary.highRiskCount > 0 && (
                <span className="risk-text"><AlertTriangle size={14} />高风险 {schedule.summary.highRiskCount} 项</span>
              )}
              {schedule.status === 'ACTIVE' && progress && (
                <span>进度版本 {progress.progressVersion}</span>
              )}
            </div>

            {schedule.status === 'DRAFT' && (
              <div className="draft-banner">
                <div>
                  <strong>这是草稿，尚未生效。</strong>
                  <p>可以先核对时间块；接受排期后，草稿才变成已生效的正式排期，之后才能记录学习进度。</p>
                </div>
                <button type="button" className="primary" disabled={busy === 'accept'} onClick={() => void accept()}>
                  <Check />{busy === 'accept' ? '接受中…' : '接受排期'}
                </button>
              </div>
            )}

            {schedule.status === 'ACTIVE' && progress && (
              <div className="task-section">
                <h3>任务学习情况</h3>
                <p className="section-note">
                  累计实际按所有已生效排期的学习反馈相加；剩余工时取最近一次学习反馈。已完成的任务不再提供重排入口。
                </p>
                <div className="task-progress-list">
                  {progress.tasks.map(task => (
                    <div className="task-progress-row" key={task.assignmentId + task.taskId}>
                      <div>
                        <strong>{task.course} · {task.title}</strong>
                        <small>
                          计划 {formatMinutes(task.estimateMin)} · 累计实际 {formatMinutes(task.actualMinutes)} ·
                          剩余 {formatMinutes(task.remainingMinutes)}
                        </small>
                      </div>
                      <span className={'status-pill ' + task.status}>{statusText[task.status]}</span>
                      {task.completed ? (
                        <span className="replan-hint">已完成，不再重排</span>
                      ) : task.hasFeedback ? (
                        <button type="button" className="small-button" onClick={() => setRecoveryTask(task)}>
                          <RotateCcw />预览重排
                        </button>
                      ) : (
                        <span className="replan-hint">先记录学习进度，再按剩余工时重排</span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="item-section">
              <h3>{schedule.status === 'ACTIVE' ? '时间块进度' : '时间块'}</h3>
              {!activeItems.length && <p className="empty">本周没有可排入的时间块，可调整可用时间后重试。</p>}
              <div className="schedule-items">
                {activeItems.map(item => {
                  const task = taskFor(item)
                  const started = new Date(item.start).getTime() <= Date.now()
                  return (
                    <article className="schedule-item" key={item.id}>
                      <div className="item-top">
                        <div>
                          <strong>{item.course} · {item.title}</strong>
                          <span className="item-time">
                            <Clock size={14} />
                            {formatBeijingDay(item.start)} {formatBeijingTime(item.start)}–{formatBeijingTime(item.end)}
                          </span>
                        </div>
                        <span className="item-minutes">{formatMinutes(item.minutes)}</span>
                      </div>
                      <p className="item-reason">{item.reason}</p>
                      {schedule.status === 'ACTIVE' && (
                        <div className="item-progress">
                          {item.feedback ? (
                            <span>
                              本块反馈：{statusText[item.feedback.status]} · 累计投入 {formatMinutes(item.feedback.actualMinutes)} ·
                              剩余 {formatMinutes(item.feedback.remainingMinutes)} · 记录于 {formatBeijingDateTime(item.feedback.recordedAt)}
                            </span>
                          ) : (
                            <span>本块：未反馈{task?.hasFeedback ? '（任务剩余以上方最近反馈为准）' : ''}</span>
                          )}
                          {item.taskCompleted && <em>任务已完成</em>}
                          {item.taskCompleted && task && (
                            <small>任务累计实际 {formatMinutes(task.actualMinutes)}</small>
                          )}
                          <button type="button" className="small-button" disabled={!started || !!busy}
                            onClick={() => setProgressTarget(item)}>
                            <Clock />{!started ? '尚未开始' : item.hasFeedback ? '修改进度' : '记录学习进度'}
                          </button>
                        </div>
                      )}
                      {item.locked && <span className="lock-note">已锁定</span>}
                    </article>
                  )
                })}
              </div>
            </div>

            {schedule.gaps.length > 0 && (
              <div className="gaps-section">
                <h3><AlertTriangle size={17} />未排入的任务</h3>
                {schedule.gaps.map(gap => (
                  <p key={gap.taskId} className="gap-row">
                    <strong>{gap.course} · {gap.title}</strong>：还需 {formatMinutes(gap.remainingMinutes)}，
                    截止 {formatBeijingDateTime(gap.dueAt)}
                  </p>
                ))}
              </div>
            )}

            {schedule.status === 'DRAFT' && (
              <p className="section-note">
                接受只会把排期状态改为“已生效”并生成“排期已生效”记录，不会自动改日历。
              </p>
            )}
          </>
        ) : (
          <>
            {!assignments.length && (
              <p className="notice">
                还没有已确认的作业。请先
                <button type="button" className="link-button" onClick={onGoImport}>去导入作业</button>
                确认作业。
              </p>
            )}
            <div className="availability-section">
              <h3>可用时间</h3>
              <p className="section-note">
                一次只排这一周，按北京时间处理。排期只会读取已经确认的作业；系统按规则拆分任务和估算时间。
              </p>
              <div className="availability-head">
                <span>星期</span><span>开始</span><span /><span>结束</span><span />
              </div>
              {rows.map(row => (
                <div className="availability-row" key={row.key}>
                  <select aria-label="星期" value={row.day}
                    onChange={event => setRows(current => current.map(item =>
                      item.key === row.key ? { ...item, day: Number(event.target.value) } : item))}>
                    {days.map((day, index) => <option key={day} value={index + 1}>{day}</option>)}
                  </select>
                  <input type="time" aria-label="开始时间" value={row.start}
                    onChange={event => setRows(current => current.map(item =>
                      item.key === row.key ? { ...item, start: event.target.value } : item))} />
                  <span>至</span>
                  <input type="time" aria-label="结束时间" value={row.end}
                    onChange={event => setRows(current => current.map(item =>
                      item.key === row.key ? { ...item, end: event.target.value } : item))} />
                  <button type="button" aria-label="删除这段可用时间"
                    onClick={() => setRows(current => current.filter(item => item.key !== row.key))}>
                    <Trash2 />
                  </button>
                </div>
              ))}
              <button type="button" className="small-button add-slot"
                onClick={() => setRows(current => [...current, { key: ++rowSeed, day: 1, start: '19:00', end: '21:00' }])}>
                <Plus />添加可用时间
              </button>
            </div>
            <div className="actions">
              <button type="button" className="primary" disabled={!!busy || !assignments.length}
                onClick={() => void generate()}>
                {busy === 'generate' ? '生成中…' : '生成排期草稿'}
              </button>
            </div>
          </>
        )}
      </section>

      {progressTarget && schedule && progress && (
        <ProgressDialog
          scheduleId={schedule.id}
          item={progressTarget}
          task={taskFor(progressTarget)}
          progress={progress}
          onClose={() => setProgressTarget(null)}
          onSaved={updated => setProgress(updated)}
          onRefresh={refreshCurrent}
        />
      )}
      {recoveryTask && schedule && progress && (
        <RecoveryDialog
          schedule={schedule}
          task={recoveryTask}
          progress={progress}
          onClose={() => setRecoveryTask(null)}
          onConfirmed={recovered}
          onRefresh={refreshCurrent}
        />
      )}
    </>
  )
}
