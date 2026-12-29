import { useEffect, useState } from 'react'
import {
  ArrowRight,
  Bell,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clock3,
  FileText,
  Flag,
  GraduationCap,
  LockKeyhole,
  Plus,
  RotateCw,
  Sparkles,
  Trash2,
  Unlock,
  CalendarDays,
} from 'lucide-react'
import { api, type ApiError } from './api'
import { RecoveryDialog } from './RecoveryDialog'
import { ProgressDialog } from './ProgressDialog'
import { scheduleApi, type ProgressItem, type ProgressSummary } from './scheduleApi'
import { formatMinutes, formatBeijingDateTime, statusText } from './scheduleFormat'
import { CompareButton, Comparison, DecisionPanel, SupplementDetails, changeLabels, coverage } from './PlanInsights'
import {
  type Assignment,
  type Profile,
  type Block,
  type Plan,
  type Preview,
  type WeekData,
  type Go,
  local,
  addDay,
  dateLabel,
  weekNames,
  when,
  monday,
  message,
  duration,
  Modal,
} from './shared'

const mins = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))
const time = (v: string) => local(v).slice(11)
const day = (v: string) => local(v).slice(0, 10)
function position(start: string, end: string, first: number) {
  const delta = (mins(end) || 1440) - mins(start)
  return {
    top: 'calc(' + (mins(start) - first * 60) / 60 + ' * var(--hour) + 2px)',
    height: 'calc(' + delta / 60 + ' * var(--hour) - 4px)',
  }
}
const hue = (name: string) =>
  ['violet', 'blue', 'sand', 'rose'][Array.from(name).reduce((a, c) => a + c.charCodeAt(0), 0) % 4]
type Props = {
  week: string
  setWeek: (s: string) => void
  profile: Profile
  go: Go
  refresh: () => Promise<void>
  now?: number
}
export default function SchedulePage({ week, setWeek, profile, go, refresh, now }: Props) {
  const nowMs = now ?? Date.now()
  const [context, setContext] = useState<WeekData>()
  const plan = context?.schedule
  const [preview, setPreview] = useState<Preview>()
  const [deadlines, setDeadlines] = useState<Assignment[]>([])
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [popup, setPopup] = useState<'accept' | 'done' | 'compare' | 'supplement' | 'recover' | 'deadlines' | Assignment | Block>()
  const [recovery, setRecovery] = useState<{ taskId?: string; remainingMinutes?: number }>({})
  const [progress, setProgress] = useState<ProgressSummary>()
  const [progressError, setProgressError] = useState('')
  const [progressFor, setProgressFor] = useState<Block>()
  const [notice, setNotice] = useState('')
  const [move, setMove] = useState('')
  const [version, setVersion] = useState(0)
  const [showStudy, setStudy] = useState(false)
  const [picked, setPicked] = useState('')
  const active = plan?.status === 'ACTIVE'
  const changed = plan && !active && profile.version !== plan.timetableVersion
  const workload = new Map(context?.workload.map(row => [row.id, row]))
  const confirmed = context?.assignments ?? []
  const covered = new Set(plan?.estimates.map(e => e.assignmentId))
  const assignments = confirmed.filter(a => covered.has(a.id) || workload.get(a.id)?.minutes)
  const pending = plan ? assignments.filter(a => !covered.has(a.id)) : []
  const pendingMinutes = pending.reduce((sum, a) => sum + (workload.get(a.id)?.minutes ?? 0), 0)
  const reserved = context?.workload.reduce((sum, row) => sum + row.reservedMinutes, 0) ?? 0
  const stale = !active && (context?.stale || context?.expiredBlocks || pending.length > 0)
  const changes = new Map(plan?.comparison?.changes.map(c => [c.after?.id, c.kind]))
  const items = plan?.items ?? []
  const days = weekNames.map((_, i) => addDay(week, i))
  const today = day(new Date(nowMs).toISOString())
  const allTimes = [
    ...profile.classes,
    ...(showStudy ? profile.study : []),
    ...items.map((b) => ({ start: time(b.start), end: time(b.end) })),
  ]
  const first = Math.min(8, ...allTimes.map((s) => Math.floor(mins(s.start) / 60)))
  const last = Math.max(19, ...allTimes.map((s) => Math.ceil((mins(s.end) || 1440) / 60)))
  const gaps = context?.currentGaps ?? plan?.gaps ?? []
  const allocated = plan?.summary.scheduledMinutes ?? 0
  const missing = gaps.reduce((sum, gap) => sum + gap.remainingMinutes, 0)
  const pct = coverage({ scheduledMinutes: allocated, unscheduledMinutes: missing + pendingMinutes })
  const due = confirmed.filter((a) => days.includes(day(a.dueAt)))
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))
  const close = () => {
    setPopup(undefined)
    setError('')
    setPicked('')
  }
  const progressReady = !!progress && progress.scheduleId === plan?.id && progress.scheduleVersion === plan?.version
  const completedTaskIds = progressReady
    ? progress.tasks.filter(t => t.completed).map(t => t.taskId)
    : []
  const incompleteEstimates = (plan?.estimates ?? []).filter(e => !completedTaskIds.includes(e.taskId))
  const changeWeek = (w: string) => {
    setContext(undefined)
    setBusy(true)
    setWeek(w)
    setPicked('')
  }
  useEffect(() => {
    let live = true
    setBusy(true)
    setError('')
    api<WeekData>('schedules?week=' + week)
      .then((r) => {
        if (live) setContext(r)
      })
      .catch((e) => {
        if (live) setError(message(e))
      })
      .finally(() => {
        if (live) setBusy(false)
      })
    return () => {
      live = false
    }
  }, [week, version])
  useEffect(() => {
    let live = true
    setProgressError('')
    if (!plan || plan.status !== 'ACTIVE') {
      setProgress(undefined)
      return
    }
    scheduleApi.progress(plan.id)
      .then(next => {
        if (live) setProgress(next)
      })
      .catch(e => {
        if (live) setProgressError(message(e))
      })
    return () => {
      live = false
    }
  }, [plan?.id, plan?.status, plan?.version, version])
  function showPlan(schedule: Plan) {
    setContext(previous => previous && { ...previous, schedule, currentGaps: undefined })
  }
  function openRecovery(taskId?: string, remainingMinutes?: number) {
    setNotice('')
    setRecovery({ taskId, remainingMinutes })
    setPopup('recover')
    setError('')
  }
  async function execute(mode: 'plan' | 'accept' | 'edit', action?: object) {
    setBusy(true)
    setError('')
    try {
      const next = plan
        ? await api<Plan>(
            'schedules/' + plan.id + (mode === 'accept' ? '/accept' : ''),
            mode === 'accept' ? 'POST' : 'PATCH',
            {
              version: plan.version,
              ...(mode === 'plan'
                ? { replan: true }
                : action
                  ? { actions: [action] }
                  : {}),
            },
          )
        : await api<Plan>('schedules', 'POST', { week })
      showPlan(next)
      setPopup(mode === 'accept' ? 'done' : undefined)
      if (mode === 'plan' || context?.expiredBlocks) setVersion(v => v + 1)
      if (mode === 'accept') void refresh()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  async function supplement(confirm: boolean) {
    if (!plan) return
    setBusy(true)
    setError('')
    const path = 'schedules/' + plan.id + '/supplement'
    try {
      if (!confirm) {
        setPreview(await api<Preview>(path, 'POST', { version: plan.version }))
        setPopup('supplement')
      } else {
        const next = await api<Plan>(path + '/accept', 'POST', { version: plan.version, preview })
        showPlan(next)
        setVersion(v => v + 1)
        setPopup('compare')
        void refresh()
      }
    } catch (e) {
      if ((e as ApiError).status === 409) {
        setPopup(undefined)
        setPreview(undefined)
      }
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  const err = error && (
    <p className="error" role="alert">
      {error}{' '}
      <button
        onClick={() => {
          close()
          setVersion((v) => v + 1)
        }}
      >
        刷新
      </button>
    </p>
  )
  function detail(a: Assignment) {
    setPopup(a)
    setPicked(a.id)
  }
  const select = (item: Block) => {
    setMove(local(item.start))
    setNotice('')
    setError('')
    setPopup(item)
  }
  return (
    <main>
      <div className="heading">
        <div className="title">
          <h1>周计划</h1>
          {plan && (
            <span className={'pill ' + (active ? 'live' : 'draft')}>
              {active ? '已生效' : '草稿'} · V{plan.version}
            </span>
          )}
        </div>
        <div className="buttons">
          <button className="outline" onClick={() => go('import')}>
            <Plus />
            导入作业
          </button>
          {active ? (
            <>
              <button className="outline" onClick={() => go('reminders')}>
                <Bell />
                查看提醒
              </button>
              {incompleteEstimates.length > 0 && (
                <button className="primary" disabled={busy || !progressReady} onClick={() => openRecovery()}>
                  <RotateCw />
                  未完成重排
                </button>
              )}
            </>
          ) : (
            <>
              <button
                className={plan ? 'outline' : 'primary'}
                disabled={busy || (!plan && !assignments.length) || days[6] < today}
                onClick={() => void execute('plan')}
              >
                {plan ? <RotateCw /> : <Sparkles />}
                {plan ? '重新排期' : '生成排期'}
              </button>
              {plan && (
                <button
                  className="primary"
                  disabled={busy || !!changed || stale || !plan.estimates.length || days[6] < today}
                  onClick={() => setPopup('accept')}
                >
                  <Check />
                  {items.length || !plan.estimates.length ? '接受计划' : '仅启用截止提醒'}
                </button>
              )}
            </>
          )}
        </div>
      </div>
      {!popup && err}
      {!popup && notice && <p className="notice success-note" role="status">{notice}</p>}
      {progressError && (
        <p className="error" role="alert">
          学习进度读取失败：{progressError}{' '}
          <button onClick={() => setVersion(v => v + 1)}>重试</button>
        </p>
      )}
      {(changed || stale) && (
        <p className="banner">
          <CircleAlert />
          {changed && '课表已更新。'}
          {context?.expiredBlocks && '草稿中已有时间块结束。'}
          {pending.length ? '有 ' + pending.length + ' 份新作业，共 ' + pendingMinutes + ' 分钟。'
            : context?.stale && '截止时间或其他周已排工时发生变化。'}请点击「重新排期」同步后再接受。
        </p>
      )}
      {active && pending.length > 0 && (
        <div className="banner extraWork">
          <CircleAlert />
          <span>有 {pending.length} 份新作业待补排，共 {pendingMinutes} 分钟。原有时间块保持不变。</span>
          <button className="primary" disabled={busy} onClick={() => void supplement(false)}>预览补排</button>
        </div>
      )}
      <div className="workspace">
        <section className="calendar">
          <div className="calTop">
            <div className="buttons">
              <button
                className="arrow"
                aria-label="上一周"
                disabled={busy}
                onClick={() => changeWeek(addDay(week, -7))}
              >
                <ChevronLeft />
              </button>
              <b>
                {week.slice(0, 4)}年{dateLabel(week)} –{' '}
                {days[6].slice(0, 4) !== week.slice(0, 4) ? days[6].slice(0, 4) + '年' : ''}
                {dateLabel(days[6])}
              </b>
              <button
                className="arrow"
                aria-label="下一周"
                disabled={busy}
                onClick={() => changeWeek(addDay(week, 7))}
              >
                <ChevronRight />
              </button>
              <button
                className="today"
                disabled={busy || week === monday()}
                onClick={() => changeWeek(monday())}
              >
                本周
              </button>
            </div>
            <div className="legend">
              <span>课程</span>
              <span>作业</span>
              <span>截止</span>
            </div>
          </div>
          {!plan && !busy && (
            <div className="setup">
              <CalendarDays />
              {days[6] < today
                ? '已过排期周，请切换到本周或未来一周。'
                : assignments.length
                  ? '本周还没有计划。确认课表和自习时段后，点击「生成排期」。'
                  : confirmed.length
                    ? '本周没有待排工时。已过截止或在其他周排满的作业不会重复安排。'
                    : '先导入并确认一份作业，即可按课表生成周计划。'}
              <button onClick={() => go(assignments.length ? 'classes' : 'import')}>
                {assignments.length ? '编辑课表' : '去导入'}
                <ArrowRight />
              </button>
            </div>
          )}
          <div className="calScroll">
            <div className="weekGrid">
              <div className="axis">
                <div className="dayHead">时间</div>
                <div className="due">截止</div>
                {Array.from({ length: last - first }, (_, i) => (
                  <div className="hour" key={i}>
                    {String(i + first).padStart(2, '0')}:00
                  </div>
                ))}
              </div>
              {days.map((d, i) => {
                const entries = due.filter((a) => day(a.dueAt) === d)
                return (
                  <div
                    key={d}
                    className={'day ' + (i > 4 ? 'weekend ' : '') + (d === today ? 'current' : '')}
                  >
                    <div className="dayHead">
                      {weekNames[i]} <b>{Number(d.slice(-2))}</b>
                    </div>
                    <div className="due">
                      {entries.length > 0 && (
                        <button
                          onClick={() => {
                            if (entries.length === 1) return detail(entries[0])
                            setDeadlines(entries)
                            setPopup('deadlines')
                          }}
                          title={entries.map((a) => a.title).join('、')}
                        >
                          <Flag />
                          {time(entries[0].dueAt)}
                          {entries.length > 1 ? ' +' + (entries.length - 1) : ''}
                        </button>
                      )}
                    </div>
                    <div
                      className="lane"
                      style={{ height: 'calc(' + (last - first) + ' * var(--hour))' }}
                    >
                      {showStudy &&
                        profile.study
                          .filter((c) => c.day === i)
                          .map((c) => (
                            <div
                              key={c.start}
                              className="study"
                              style={position(c.start, c.end, first)}
                            />
                          ))}
                      {profile.classes
                        .filter((c) => c.day === i)
                        .map((c) => (
                          <button
                            className={'event course ' + hue(c.name!)}
                            key={c.start}
                            onClick={() => go('classes')}
                            title={c.name + ' ' + c.start + '–' + c.end}
                            style={position(c.start, c.end, first)}
                          >
                            <b>{c.name}</b>
                            <small>
                              {c.start}–{c.end}
                            </small>
                          </button>
                        ))}
                      {items
                        .filter((b) => day(b.start) === d)
                        .map((b) => (
                          <button
                            key={b.id}
                            data-change={changes.get(b.id)}
                            className={
                              'event work ' +
                              (picked === b.assignmentId ? 'picked ' : '') +
                              (b.minutes < 45 ? 'short' : '')
                            }
                            style={position(time(b.start), time(b.end), first)}
                            title={b.title + ' ' + time(b.start) + '–' + time(b.end) +
                              (changes.has(b.id) ? ' · ' + changeLabels[changes.get(b.id)!] : '')}
                            onClick={() => select(b)}
                          >
                            <b>
                              {b.locked && <LockKeyhole />}
                              {b.title.split(' · ')[0]}
                            </b>
                            <small>
                              {time(b.start)}–{time(b.end)}
                            </small>
                          </button>
                        ))}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
          <div className="calFoot">
            <label>
              <input type="checkbox" checked={showStudy} onChange={(e) => setStudy(e.target.checked)} />
              显示自习时段
            </label>
            <span>北京时间 · 周一至周日</span>
            <button onClick={() => go('classes')}>
              <GraduationCap />
              编辑课表
            </button>
          </div>
        </section>
        <aside>
          <section className="overview">
            <img src="/books.svg" alt="" />
            <h2>排期概览</h2>
            <div className="big">
              {Math.floor(allocated / 60)}
              <small>小时</small>
              {allocated % 60}
              <small>分钟</small>
            </div>
            <div className="meters">
              <span>已排入 {items.length} 个时间块</span>
              <b>{pct}%</b>
            </div>
            <progress max="100" value={pct} aria-label="已排工时比例" />
            <div className="notes">
              <span>
                <BookOpen />
                每周 {profile.classes.length} 节课
              </span>
              <span>
                <Clock3 />
                {Math.round((plan?.preferences.bufferRatio ?? 0.2) * 100)}% 缓冲
              </span>
            </div>
            {plan?.comparison && <CompareButton plan={plan} open={() => setPopup('compare')} />}
          </section>
          {active && plan && (
            <section className="stack progress-stack">
              <h2>学习进度</h2>
              <p className="muted">累计实际按所有已生效排期相加；剩余工时取最近一次反馈。</p>
              {!progressReady && !progressError && <p className="muted">正在读取学习进度…</p>}
              {progressReady && progress.tasks.map(t => (
                <div className="progress-task-row" key={t.assignmentId + '\0' + t.taskId}>
                  <div>
                    <b>{t.title.split(' · ')[0]}</b>
                    <small>
                      {statusText[t.hasFeedback ? t.status : 'unrecorded']} · 累计实际 {formatMinutes(t.actualMinutes)} ·
                      剩余 {formatMinutes(t.remainingMinutes)}
                      {t.recordedAt && ' · 记录于 ' + formatBeijingDateTime(t.recordedAt)}
                    </small>
                  </div>
                  {t.hasFeedback && !t.completed && (
                    <button className="outline" disabled={busy} onClick={() => openRecovery(t.taskId, t.remainingMinutes)}>
                      预览重排
                    </button>
                  )}
                  {t.completed && <span className="pill done-pill">已完成</span>}
                </div>
              ))}
              {progressReady && !progress.tasks.length && <p className="muted">本周暂无任务进度。</p>}
            </section>
          )}
          {!!missing && (
            <section className="warning">
              <h2>
                <CircleAlert />
                尚缺 {duration(missing)}
              </h2>
              {gaps.map((g) => (
                <details key={g.taskId}>
                  <summary>
                    {g.title.split(' · ')[0]} · {g.remainingMinutes} 分钟
                  </summary>
                  <p>{active ? when(g.dueAt) + ' 截止' : plan?.risks.find((r) => r.taskId === g.taskId)?.message}</p>
                  <p>{g.suggestions[2]?.detail}</p>
                </details>
              ))}
              {!active && <button onClick={() => go('classes')}>
                增加自习时段 <ArrowRight />
              </button>}
            </section>
          )}
          <section className="stack">
            <h2>
              作业清单 <span className="count">{assignments.length}</span>
            </h2>
            {reserved > 0 && <p className="muted">其他周已排入 {reserved} 分钟，本周已扣除。</p>}
            {!assignments.length && !busy && <p className="muted">本周没有待排作业。</p>}
            {assignments.map((a) => {
              const minutes = items
                .filter((b) => b.assignmentId === a.id)
                .reduce((m, b) => m + b.minutes, 0)
              return (
                <button
                  key={a.id}
                  className="assignment"
                  onClick={() => detail(a)}
                  onMouseEnter={() => setPicked(a.id)}
                  onMouseLeave={() => setPicked('')}
                >
                  <span className={'file ' + hue(a.course)}>
                    <FileText />
                  </span>
                  <div>
                    <b>{a.title}</b>
                    <small>
                      {plan && !covered.has(a.id) ? '待排入' : a.course} · {when(a.dueAt)} 截止
                    </small>
                  </div>
                  {minutes > 0 && !gaps.some((g) => g.assignmentId === a.id) ? (
                    <CheckCircle2 className="checked" />
                  ) : (
                    <ChevronRight />
                  )}
                </button>
              )
            })}
            <button className="add" onClick={() => go('import')}>
              <Plus />
              导入新作业
            </button>
          </section>
          {active && (
            <button
              className="outline"
              onClick={() => {
                void refresh()
                go('reminders')
              }}
            >
              <Bell />
              管理提醒
              <ArrowRight />
            </button>
          )}
        </aside>
      </div>
      {progressFor && active && plan && progressReady && (() => {
        const item = progress.items.find(row => row.id === progressFor.id)
        if (!item) return null
        const task = progress.tasks.find(row => row.taskId === item.taskId)
        return (
          <ProgressDialog
            scheduleId={plan.id}
            item={item as ProgressItem}
            task={task}
            progress={progress}
            onClose={() => setProgressFor(undefined)}
            onSaved={updated => {
              setProgress(updated)
              setNotice('学习进度已保存，后面的时间块也会使用最新累计结果。')
              setProgressFor(undefined)
            }}
            onRefresh={async () => {
              setVersion(v => v + 1)
              setProgress(await scheduleApi.progress(plan.id))
            }}
          />
        )
      })()}
      {popup === 'recover' && plan && progressReady && (
        <RecoveryDialog plan={plan} assignments={confirmed} initial={recovery}
          progressVersion={progress.progressVersion}
          completedTaskIds={completedTaskIds}
          close={close}
          reload={() => { close(); setVersion(v => v + 1) }}
          accepted={next => {
            showPlan(next)
            setVersion(v => v + 1)
            setPopup('compare')
            void refresh()
          }} />
      )}
      {popup === 'deadlines' && (
        <Modal title="当天截止的作业" close={close}>
          {deadlines.map(a => <button className="case" key={a.id} onClick={() => detail(a)}>
            <Flag />{time(a.dueAt)} · {a.title}<ChevronRight />
          </button>)}
        </Modal>
      )}
      {popup === 'compare' && plan?.comparison && (
        <Modal title={'版本对比 · V' + plan.comparison.version + ' → V' + plan.version} close={close}>
          <Comparison plan={plan} select={select} />
        </Modal>
      )}
      {popup === 'supplement' && preview && (
        <Modal title={'补排预览 · ' + preview.assignmentIds.length + ' 份新作业'} close={close}>
          <SupplementDetails preview={preview} />
          {err}
          <div className="actions">
            <button disabled={busy} onClick={close}>取消</button>
            {preview.gaps.length > 0 && <button className="outline" disabled={busy} onClick={() => go('classes')}>调整自习时段</button>}
            <button className="primary" disabled={busy} onClick={() => void supplement(true)}>
              {preview.items.length ? '确认补排' : '仅启用截止提醒'}
            </button>
          </div>
        </Modal>
      )}
      {popup === 'accept' && (
        <Modal title="接受这份周计划？" close={close}>
          <p>
            {items.length ? '将固定 ' + dateLabel(week) + ' 起的 ' + items.length + ' 个作业时间块。'
              : '本周暂无可排入的时间块，仅启用作业截止提醒。'}
            生效后保留已有时间块，仍可补排新作业，或为未完成任务追加时间。
          </p>
          {missing > 0 && <p className="banner">仍有 {duration(missing)} 未排入。</p>}
          {err}
          <div className="actions">
            <button onClick={close}>再检查一下</button>
            <button disabled={busy} className="primary" onClick={() => void execute('accept')}>
              确认接受
            </button>
          </div>
        </Modal>
      )}
      {popup === 'done' && (
        <Modal title="周计划已生效" close={close}>
          <p>可在提醒中心查看截止提醒和任务开始提醒。生成记录可能需要几秒钟。</p>
          <div className="actions">
            <button onClick={close}>留在周计划</button>
            <button className="primary" onClick={() => go('reminders')}>
              查看提醒
              <ArrowRight />
            </button>
          </div>
        </Modal>
      )}
      {popup &&
        typeof popup === 'object' &&
        ('taskId' in popup ? (
          <Modal title={popup.title} close={close}>
            <p className="muted">
              {popup.course} · {when(popup.start)}–{time(popup.end)} · {duration(popup.minutes)}
            </p>
            {plan && <DecisionPanel plan={plan} block={popup} />}
            {active && (
              <div className="block-progress">
                {!progressReady && !progressError && <p className="muted">正在读取学习进度…</p>}
                {progressReady && (() => {
                  const progressItem = progress.items.find(item => item.id === popup.id)
                  const taskDone = completedTaskIds.includes(popup.taskId)
                  const started = Date.parse(popup.start) <= nowMs
                  return (
                    <>
                      <h3>学习进度</h3>
                      {progressItem?.feedback ? (
                        <p className="muted">
                          本块反馈：{statusText[progressItem.feedback.status]} ·
                          累计投入 {formatMinutes(progressItem.feedback.actualMinutes)} ·
                          剩余 {formatMinutes(progressItem.feedback.remainingMinutes)} ·
                          记录于 {formatBeijingDateTime(progressItem.feedback.recordedAt)}
                          {progressItem.feedback.effective ? '' : '（该任务已有更新的时间块反馈）'}
                        </p>
                      ) : <p className="muted">本块：未反馈。任务剩余工时以上方最近一次反馈为准。</p>}
                      {notice && <p className="notice success-note" role="status">{notice}</p>}
                      {!started && <p className="muted">时间块尚未开始，暂时不能记录学习结果。</p>}
                      {progressItem && started && (
                        <div className="actions">
                          <button className="primary" disabled={busy} onClick={() => setProgressFor(popup)}>
                            <Clock3 />{progressItem.feedback ? '修改进度' : '记录进度'}
                          </button>
                        </div>
                      )}
                      {taskDone ? (
                        <p className="notice">这个任务已标记完成，不再提供重排入口；如需纠正，请仍通过本块修改进度。</p>
                      ) : (
                        <div className="actions">
                          <button className="primary" disabled={busy} onClick={() => openRecovery(popup.taskId)}>
                            <RotateCw />还没完成，重新安排
                          </button>
                        </div>
                      )}
                    </>
                  )
                })()}
              </div>
            )}
            {profile.classes
              .filter((c) => days[c.day] === day(popup.start) && c.end === time(popup.start))
              .map((c) => (
                <div key={c.start} className="clashHint">
                  已避开「{c.name}」{c.start}–{c.end}，下课后开始。
                  {!active && (
                    <button
                      onClick={() => {
                        setMove(days[c.day] + 'T' + c.start)
                        setError('')
                      }}
                    >
                      填入上课时间验证冲突
                    </button>
                  )}
                </div>
              ))}
            {err}
            {!active && (
              <>
                <label>
                  移动至（北京时间）
                  <input type="datetime-local" value={move} onChange={(e) => setMove(e.target.value)} />
                </label>
                <p className="muted">手动移动会自动锁定。移出后工时回到缺口，重新排期时可再次安排。</p>
                <div className="actions">
                  <button
                    className="danger"
                    disabled={busy}
                    onClick={() => void execute('edit', { type: 'remove', itemId: popup.id })}
                  >
                    <Trash2 />
                    移出
                  </button>
                  <button
                    className="outline"
                    disabled={busy}
                    onClick={() =>
                      void execute('edit', { type: popup.locked ? 'unlock' : 'lock', itemId: popup.id })
                    }
                  >
                    {popup.locked ? <Unlock /> : <LockKeyhole />}
                    {popup.locked ? '解锁' : '锁定'}
                  </button>
                  <button
                    className="primary"
                    disabled={busy || !move || move === local(popup.start)}
                    onClick={() => void execute('edit', { type: 'move', itemId: popup.id, start: move })}
                  >
                    移动时间块
                  </button>
                </div>
              </>
            )}
          </Modal>
        ) : (
          <Modal
            title={popup.title}
            close={() => {
              setPicked('')
              close()
            }}
          >
            <p className="muted">
              {popup.course} · {when(popup.dueAt)} 截止
            </p>
            <p className="reason">
              {popup.deliverable} {popup.constraints}
            </p>
            {workload.has(popup.id) && (
              <p className="muted">
                其他周已安排 {workload.get(popup.id)?.reservedMinutes} 分钟 · 本周需求 {workload.get(popup.id)?.minutes} 分钟（含已排入）
              </p>
            )}
            {plan?.estimates
              .filter((e) => e.assignmentId === popup.id)
              .map((e) => (
                <details key={e.taskId}>
                  <summary>
                    {e.title} · {e.estimateMin} 分钟
                  </summary>
                  {e.basis}
                </details>
              ))}
            {items
              .filter((b) => b.assignmentId === popup.id)
              .map((b) => (
                <button className="case" key={b.id} onClick={() => select(b)}>
                  <Clock3 />
                  {when(b.start)}–{time(b.end)} <ChevronRight />
                </button>
              ))}
          </Modal>
        ))}
    </main>
  )
}
