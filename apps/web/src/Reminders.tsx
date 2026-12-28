import { useEffect, useState } from 'react'
import { Bell, BellOff, CheckCheck, Clock3, Flag, ArrowRight, RefreshCw, Settings2 } from 'lucide-react'
import { api } from './api'
import { type Account, type Go, type Reminder, Modal, message, when } from './shared'
type Settings = {
  leadMinutes: number[]
  startLeadMinutes: number | null
  channels: string[]
  quietHours: { start: string; end: string; timeZone: string } | null
}
const channel: Record<string, string> = { webpush: '浏览器推送', email: '邮件', in_app: '站内' }
const status: Record<string, string> = {
  PENDING: '待提醒',
  MUTED: '已静音',
  DELIVERED: '已送达',
  FALLBACK_DELIVERED: '降级送达',
  FAILED: '投递失败',
  SUPERSEDED: '规则停用',
}
const lead = (m: number) =>
  !m ? '准时' : m % 1440 === 0 ? m / 1440 + ' 天' : m % 60 === 0 ? m / 60 + ' 小时' : m + ' 分钟'
export default function Reminders({
  notices,
  refresh,
  pollError,
  go,
  demo,
  account,
  mailDemo,
}: {
  notices: Reminder[]
  refresh: () => Promise<void>
  pollError: boolean
  go: Go
  demo: boolean
  account: Account
  mailDemo: boolean
}) {
  const mailReady = account.smtpConfigured && !!account.email
  const needsBinding = !mailReady && !account.emailWebhook
  const [settings, setSettings] = useState<Settings>()
  const [tab, setTab] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [mute, setMute] = useState<Reminder>()
  const [edit, setEdit] = useState(false)
  const [saved, setSaved] = useState(false)
  const [draft, setDraft] = useState<Settings>()
  const [custom, setCustom] = useState('')
  const [start, setStart] = useState('')
  async function run(job: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await job()
      await refresh()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    void run(async () => setSettings(await api<Settings>('reminder-settings')))
  }, [])
  const unread = notices.filter((r) => r.deliveredAt && !r.ackedAt)
  const pending = notices
    .filter((r) => r.status === 'PENDING')
    .sort((a, b) => (a.nextAttemptAt || a.triggerAt).localeCompare(b.nextAttemptAt || b.triggerAt))
  const lists = [
    notices.filter((r) => r.status !== 'SUPERSEDED'),
    unread,
    pending,
    notices.filter((r) => ['MUTED', 'SUPERSEDED', 'FAILED'].includes(r.status)),
  ]
  const action = (r: Reminder, op: string) =>
    run(async () => {
      await api('reminders/' + r.id + '/' + op, 'POST', {})
      setMute(undefined)
    })
  function close() {
    setEdit(false)
    setError('')
    setMute(undefined)
  }
  function configure() {
    if (!settings) return
    setDraft(needsBinding ? { ...settings, channels: settings.channels.filter(c => c !== 'email') } : settings)
    setStart(String(settings.startLeadMinutes ?? ''))
    setCustom(settings.leadMinutes.join(', '))
    setEdit(true)
  }
  async function save() {
    if (!draft) return
    await run(async () => {
      const values = custom.trim().split(/[,，\s]+/)
      if (!values.every((v) => /^\d+$/.test(v))) throw Error('请用逗号分隔整数分钟。')
      const next = await api<Settings>('reminder-settings', 'PUT', {
        channels: draft.channels,
        quietHours: draft.quietHours,
        startLeadMinutes: start === '' ? null : Number(start),
        leadMinutes: values.map(Number),
      })
      setSettings(next)
      setSaved(true)
      close()
    })
  }
  const err = error && (
    <p className="error" role="alert">
      {error}
    </p>
  )
  return (
    <main>
      <div className="heading">
        <div className="title">
          <h1>提醒中心</h1>
          <span className="pill live">{unread.length} 条未读</span>
        </div>
        <div className="buttons">
          <button
            className="outline"
            disabled={busy}
            onClick={() => void run(async () => setSettings(await api<Settings>('reminder-settings')))}
          >
            <RefreshCw />
            刷新
          </button>
          <button className="primary" disabled={!settings || busy} onClick={configure}>
            <Settings2 />
            提醒设置
          </button>
        </div>
      </div>
      {pollError && <p className="error">自动刷新失败，请检查连接。</p>}
      {!edit && !mute && err}
      {saved && <p className="banner">设置已保存，待发送的提醒已按规则更新。</p>}
      {mailDemo && !notices.length && <div className="banner">
        {mailReady && settings?.channels[0] === 'email'
          ? <button onClick={() => go('plan')}>邮件优先已设置，前往周计划接受草稿 <ArrowRight /></button>
          : '用例 05　请先验证收件邮箱，在提醒设置选择「邮件 → 站内」并保存。'}
      </div>}
      <div className="workspace">
        <section className="inbox">
          <div className="filters">
            {['全部', '未读', '待提醒', '静音与历史'].map((name, i) => (
              <button key={name} aria-pressed={i === tab} onClick={() => setTab(i)}>
                {name} {lists[i].length}
              </button>
            ))}
          </div>
          {lists[tab].length === 0 && (
            <div className="empty">
              <Bell />
              {notices.length
                ? '这个分类暂时没有提醒。'
                : '接受周计划后才会生成提醒。页面每 3 秒更新一次。'}
              <button onClick={() => go('plan')}>
                查看周计划
                <ArrowRight />
              </button>
            </div>
          )}
          {lists[tab].map((r) => (
            <div className="reminder" key={r.id}>
              <span className={'file ' + (r.kind === 'deadline' ? 'rose' : 'blue')}>
                {r.kind === 'deadline' ? <Flag /> : <Clock3 />}
              </span>
              <div>
                <b>
                  {r.course} · {r.title}
                </b>
                <p>
                  {r.kind === 'deadline' ? '作业截止' : '任务开始'} · {when(r.referenceAt)} ·{' '}
                  {r.leadMinutes ? '提前 ' : ''}
                  {lead(r.leadMinutes)}
                </p>
                <small>
                  {r.deliveredChannel ? channel[r.deliveredChannel] + ' · ' : ''}
                  {r.deliveredAt
                    ? (r.deliveredChannel === 'email' ? '邮件服务器已接受 ' : '送达 ') + when(r.deliveredAt)
                    : r.nextAttemptAt
                      ? (r.quietUntil ? '免打扰顺延至 ' : r.attempts ? '重试于 ' : '预计 ') +
                        when(r.nextAttemptAt)
                      : '原定 ' + when(r.triggerAt)}{' '}
                  · 尝试 {r.attempts} 次
                </small>
                {r.lastError && <p className="warn">{r.lastError}</p>}
              </div>
              <div className="noticeActions">
                <span className={'pill ' + (r.deliveredAt && !r.ackedAt ? 'live' : '')}>
                  {r.ackedAt ? '已读' : r.deliveredChannel === 'email' ? '已提交邮件' : status[r.status]}
                </span>
                {r.deliveredAt && !r.ackedAt && (
                  <button disabled={busy} onClick={() => void action(r, 'ack')}>
                    <CheckCheck />
                    标为已读
                  </button>
                )}
                {r.status === 'PENDING' && (
                  <button disabled={busy} onClick={() => setMute(r)}>
                    <BellOff />
                    静音
                  </button>
                )}
              </div>
            </div>
          ))}
        </section>
        <aside>
          <section className="stack settings">
            <h2>当前规则</h2>
            {settings && (
              <>
                <small>截止提醒 · 提前</small>
                <p>{settings.leadMinutes.map(lead).join('、')}</p>
                <small>任务开始前</small>
                <p>{settings.startLeadMinutes === null ? '已关闭' : lead(settings.startLeadMinutes)}</p>
                <small>通知顺序</small>
                <p>{settings.channels.map((c) => channel[c]).join(' → ')}</p>
                <small>免打扰</small>
                <p>
                  {settings.quietHours
                    ? settings.quietHours.start +
                      ' – ' +
                      settings.quietHours.end +
                      ' · ' +
                      settings.quietHours.timeZone
                    : '未开启'}
                </p>
              </>
            )}
          </section>
          <section className="stack profileCard">
            <h2>邮件提醒</h2>
            <p className="muted">{account.emailWebhook ? '已启用旧版邮件网关，收件地址由外部系统管理。'
              : mailReady ? '收件邮箱已验证。投递失败会尝试下一通道。'
              : !account.smtpConfigured ? '尚未配置 QQ SMTP。' : '请先绑定并验证收件邮箱。'}</p>
            <button className="outline" onClick={() => go('account')}>{account.email ? '管理邮箱' : '前往个人中心'}<ArrowRight /></button>
          </section>
          <p className="muted">{demo ? '每 2 秒检查一次。浏览器推送未接入。' : '提醒由 Worker 投递。浏览器推送需要外部网关。'}</p>
        </aside>
      </div>
      {mute && (
        <Modal title="静音这条提醒？" close={close}>
          <p>
            {mute.title} · {when(mute.triggerAt)}
          </p>
          <p className="muted">这条提醒将不再发送，其他提醒不受影响。</p>
          {err}
          <div className="actions">
            <button onClick={close}>取消</button>
            <button className="primary" disabled={busy} onClick={() => void action(mute, 'mute')}>
              确认静音
            </button>
          </div>
        </Modal>
      )}
      {edit && draft && (
        <Modal title="提醒设置" close={close}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void save()
            }}
          >
            <label>
              截止前多少分钟提醒（用逗号分隔）
              <input required value={custom} onChange={(e) => setCustom(e.target.value)} />
            </label>
            <small>最多 10 个时间，范围 0–43200。1440 分钟为一天。</small>
            <label>
              任务开始前（分钟，留空关闭）
              <input
                type="number"
                min="0"
                max="43200"
                value={start}
                onChange={(e) => setStart(e.target.value)}
              />
            </label>
            <label>
              通知顺序
              <select
                value={draft.channels.join(',')}
                onChange={(e) => setDraft({ ...draft, channels: e.target.value.split(',') })}
              >
                {[
                  'in_app',
                  'webpush,in_app',
                  'email,in_app',
                  'webpush,email,in_app',
                  'email,webpush,in_app',
                ].map((s) => (
                  <option key={s} value={s} disabled={needsBinding && s.includes('email')}>
                    {s
                      .split(',')
                      .map((c) => channel[c])
                      .join(' → ')}
                  </option>
                ))}
              </select>
            </label>
            {needsBinding && <button type="button" className="clashHint" onClick={() => go('account')}>
              {account.smtpConfigured ? '先到个人中心绑定收件邮箱' : 'QQ SMTP 未配置，查看设置说明'}<ArrowRight />
            </button>}
            {mailReady && draft.channels.includes('email') && <small>邮件将发往个人中心已验证的邮箱。每条提醒只使用首个成功的通道。</small>}
            <label className="switch">
              <input
                type="checkbox"
                checked={!!draft.quietHours}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    quietHours: e.target.checked
                      ? { start: '22:00', end: '08:00', timeZone: 'Asia/Shanghai' }
                      : null,
                  })
                }
              />
              免打扰 · {draft.quietHours?.timeZone || 'Asia/Shanghai'}
            </label>
            {draft.quietHours && (
              <div className="pair">
                {(['start', 'end'] as const).map((k) => (
                  <label key={k}>
                    {k === 'start' ? '开始' : '结束'}
                    <input
                      type="time"
                      required
                      value={draft.quietHours![k]}
                      onChange={(e) =>
                        setDraft({ ...draft, quietHours: { ...draft.quietHours!, [k]: e.target.value } })
                      }
                    />
                  </label>
                ))}
              </div>
            )}
            {err}
            <div className="actions">
              <button type="button" onClick={close}>
                取消
              </button>
              <button disabled={busy} className="primary">
                保存设置
              </button>
            </div>
          </form>
        </Modal>
      )}
    </main>
  )
}
