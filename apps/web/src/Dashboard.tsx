import { useEffect, useState } from 'react'
import {
  CalendarDays,
  Bell,
  ChevronDown,
  CalendarRange,
  FilePlus2,
  Layers,
  MonitorPlay,
  RefreshCw,
} from 'lucide-react'
import { api } from './api'
import {
  type Page,
  type Account,
  type Reminder,
  type Profile,
  type Assignment,
  Modal,
  monday,
  message,
} from './shared'
import SchedulePage from './SchedulePage'
import { Timetable } from './Timetable'
import Reminders from './Reminders'
import AccountPage from './AccountPage'
import ImportPage from './ImportPage'

const pages = [
  ['plan', '周计划', CalendarDays],
  ['import', '作业导入', FilePlus2],
  ['classes', '我的课表', CalendarRange],
  ['reminders', '提醒中心', Bell],
] as const
const cases = [
  ['plan', '课表避让与排期', '5 份作业、10 节课，查看周一 10:00 的时间块。'],
  ['import', '从导入开始', '保留课表，填入示例，核对入库后生成草稿。'],
  ['tight', '课时冲突与缺口', '仅周一可自习，增加空闲时段后重新排期。'],
  ['notice', '提醒送达与静音', '计划已生效，查看站内通知，修改规则和免打扰。'],
  ['mail', '邮箱验证与真实提醒', '先验证收件邮箱，再启用邮件并接受计划。只生成一条截止提醒。'],
  ['progress', '学习进度与动态重排', '原估 100 分钟，已投入 65、还需 90 分钟；未来已排 30，预览只补排 60。'],
]
type Data = { assignments: Assignment[]; aiAvailable: boolean; demo?: boolean }
type Mode = { kind?: string; week?: string; now?: string; fresh?: boolean }
export default function Dashboard() {
  const [page, setPage] = useState<Page>('plan')
  const [week, setWeek] = useState(monday())
  const [profile, setProfile] = useState<Profile>()
  const [account, setAccount] = useState<Account>()
  const [mailDemo, setMailDemo] = useState(false)
  const [demoNow, setDemoNow] = useState<number>()
  const [data, setData] = useState<Data>()
  const [notices, setNotices] = useState<Reminder[]>([])
  const [error, setError] = useState('')
  const [choose, setChoose] = useState(false)
  const [busy, setBusy] = useState(false)
  const [key, setKey] = useState(0)
  const [pollError, setPollError] = useState(false)
  function go(p: Page) {
    setPage(p)
    window.scrollTo(0, 0)
  }
  async function refresh() {
    try {
      const r = await api<{ reminders: Reminder[] }>('reminders')
      setNotices(r.reminders)
      setPollError(false)
    } catch {
      setPollError(true)
    }
  }
  async function init(kind?: string) {
    setError('')
    setBusy(true)
    try {
      let next = await api<Data>('assignments')
      if (next.demo) {
        let state = await api<Mode>('demo')
        if (kind || state.fresh) {
          state = await api<Mode>('demo/start', 'POST', { kind: kind || 'plan' })
          next = await api<Data>('assignments')
        }
        if (state.week) setWeek(state.week)
        setDemoNow(state.now ? Date.parse(state.now) : undefined)
        setMailDemo(state.kind === 'mail')
        go(state.kind === 'mail' ? 'account' : kind === 'import' ? 'import' : kind === 'notice' ? 'reminders' : 'plan')
      }
      const table = await api<Profile>('timetable')
      setAccount(await api<Account>('profile'))
      setNotices([])
      await refresh()
      setKey((n) => n + 1)
      setData(next)
      setProfile(table)
      setChoose(false)
    } catch (e) {
      setError(message(e))
      setChoose(false)
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    void init()
  }, [])
  useEffect(() => {
    if (!data || busy) return
    const timer = setInterval(
      () => {
        if (!document.hidden) void refresh()
      },
      page === 'reminders' ? 3000 : 15000,
    )
    return () => clearInterval(timer)
  }, [page, busy, !!data])
  const unread = notices.filter((n) => n.deliveredAt && !n.ackedAt).length
  return (
    <>
      <header>
        <div className="bar">
          <button className="brand" onClick={() => go('plan')}>
            <span>
              <Layers />
            </span>
            课序
          </button>
          <nav>
            {pages.map(([id, name, Icon]) => (
              <button key={id} aria-current={page === id ? 'page' : undefined} onClick={() => go(id)}>
                <Icon />
                {name}
                {id === 'reminders' && unread > 0 && <b>{unread}</b>}
              </button>
            ))}
          </nav>
          <div className="account">
            {data?.demo && (
              <button className="demoButton" onClick={() => setChoose(true)}>
                <MonitorPlay />
                演示用例
                <ChevronDown />
              </button>
            )}
            <button className="accountLink" aria-current={page === 'account' ? 'page' : undefined}
              onClick={() => go('account')} aria-label="个人中心" title="个人中心">
              <span className="avatar">{Array.from(account?.nickname || '学')[0]}</span>
              <span>个人中心</span>
            </button>
          </div>
        </div>
      </header>
      {error && (
        <main>
          <p className="error" role="alert">
            {error}{' '}
            <button onClick={() => void init()}>
              <RefreshCw />
              重试
            </button>
          </p>
        </main>
      )}
      {busy && <div className="loading">正在准备学习计划…</div>}
      {data && profile && account && !busy && (
        <div key={key}>
          {page === 'plan' && (
            <SchedulePage {...{ week, setWeek, profile, go, refresh, now: demoNow }} />
          )}
          <div hidden={page !== 'import'}>
            <ImportPage
              {...{ week, profile, go }}
              setWeek={setWeek}
              data={data}
              onSaved={(a) =>
                setData({ ...data, assignments: [a, ...data.assignments.filter((b) => b.id !== a.id)] })
              }
            />
          </div>
          {page === 'classes' && <Timetable {...{ profile, setProfile, go }} />}
          {page === 'account' && (
            <AccountPage {...{ account, setAccount, go, mailDemo }} demo={!!data.demo} />
          )}
          {page === 'reminders' && (
            <Reminders {...{ notices, refresh, go, pollError, account, mailDemo }} demo={!!data.demo} />
          )}
        </div>
      )}
      {choose && (
        <Modal title="切换演示用例" close={() => setChoose(false)}>
          <p className="muted">
            切换会清除当前演示进度和邮箱绑定。请先选用例，再绑定邮箱。日期自动设为下周。
          </p>
          {cases.map(([id, name, desc], i) => (
            <button className="case" key={id} disabled={busy} onClick={() => void init(id)}>
              <b>0{i + 1}</b>
              <span>
                {name}
                <small>{desc}</small>
              </span>
            </button>
          ))}
        </Modal>
      )}
    </>
  )
}
