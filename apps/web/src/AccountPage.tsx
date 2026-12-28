import { useEffect, useState } from 'react'
import { ArrowRight, Bell, Mail, Send, ShieldCheck, UserRound } from 'lucide-react'
import { api } from './api'
import { type Account, type Go, Modal, message, when } from './shared'

export default function AccountPage({ account, setAccount, go, demo, mailDemo }: {
  account: Account
  setAccount: (value: Account) => void
  go: Go
  demo: boolean
  mailDemo: boolean
}) {
  const [nickname, setNickname] = useState(account.nickname)
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [editing, setEditing] = useState(!account.email)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [wait, setWait] = useState(0)
  useEffect(() => {
    if (!wait) return
    const timer = setTimeout(() => setWait(wait - 1), 1000)
    return () => clearTimeout(timer)
  }, [wait])

  async function submit(op: 'nickname' | 'code' | 'verify' | 'unlink' | 'test') {
    setBusy(op)
    setError('')
    setInfo('')
    try {
      if (op === 'nickname') {
        const result = await api<Account>('profile', 'PUT', { nickname })
        setAccount(result)
        setNickname(result.nickname)
        setInfo('昵称已保存。')
      } else if (op === 'code') {
        await api('profile/email/code', 'POST', { email })
        setCode('')
        setWait(60)
        setInfo('验证码已提交给 QQ 邮箱，请在 10 分钟内查收并验证。')
      } else if (op === 'test') {
        await api('profile/email/test', 'POST', {})
        setInfo('QQ 邮箱已接受测试邮件，请检查收件箱和垃圾邮件。')
      } else {
        const unlink = op === 'unlink'
        const next = unlink ? await api<Account>('profile/email', 'DELETE')
          : await api<Account>('profile/email/verify', 'POST', { email, code })
        setAccount(next)
        setEditing(!next.email)
        setEmail('')
        setCode('')
        setInfo(unlink ? '已解绑，待发送提醒已移除邮件通道。' : '邮箱验证成功，请到提醒中心确认通知顺序。')
      }
    } catch (e) {
      setError(message(e))
    } finally {
      setConfirm(false)
      setBusy('')
    }
  }

  return (
    <main className="profilePage">
      <div className="heading">
        <h1>个人中心</h1>
        <button className="outline" onClick={() => go('reminders')}><Bell />提醒中心<ArrowRight /></button>
      </div>
      {mailDemo && <p className="banner">用例 05　验证邮箱 → 提醒设置选「邮件 → 站内」并保存 → 接受周计划。系统会发送一条「首页原型」截止提醒。</p>}
      {info && <p role="status" className="banner">{info}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="profileGrid">
        <section className="stack profileCard">
          <h2><UserRound size={19} />个人资料</h2>
          <div className="identityCard">
            <span className="avatar">{Array.from(account.nickname)[0]}</span>
            <div><strong>{account.nickname}</strong><p>{demo ? '演示身份' : '当前浏览器身份'}</p></div>
          </div>
          <form onSubmit={e => { e.preventDefault(); void submit('nickname') }}>
            <label>昵称<input value={nickname} maxLength={24} required onChange={e => setNickname(e.target.value)} /></label>
            <button className="outline" disabled={!!busy || !nickname.trim() || nickname.trim() === account.nickname}>保存昵称</button>
          </form>
          <small>{demo ? '切换演示用例或重启服务会清除演示资料和邮箱绑定。' : '资料与当前浏览器关联。清除 Cookie 或更换浏览器后，将使用新的身份。'}</small>
        </section>
        <section className="stack profileCard">
          <div className="split"><h2><Mail size={19} />收件邮箱</h2>
            <span className={'pill ' + (account.email ? 'live' : '')}>{account.email ? '已验证' : '未绑定'}</span>
          </div>
          {!account.smtpConfigured && <div className="mailHelp">
            <b>尚未配置 QQ SMTP</b>
            <p>请在项目根目录的 .env 中填写系统发件邮箱和授权码，再{demo ? '刷新页面' : '重启 API 与 Worker'}。这里仅填写接收提醒的邮箱。</p>
          </div>}
          {account.email && (
            <>
              <div className="identityCard">
                <ShieldCheck size={30} />
                <div><strong>{account.email}</strong><p>验证于 {when(account.verifiedAt!)}</p></div>
              </div>
              <div className="buttons">
                <button className="outline" disabled={!!busy || !account.smtpConfigured} onClick={() => void submit('test')}>
                  <Send />{busy === 'test' ? '发送中…' : '发送测试邮件'}
                </button>
                <button disabled={!!busy} onClick={() => setEditing(!editing)}>{editing ? '取消换绑' : '更换邮箱'}</button>
                <button className="danger" disabled={!!busy} onClick={() => setConfirm(true)}>解绑</button>
              </div>
            </>
          )}
          {editing && (
            <form onSubmit={e => { e.preventDefault(); void submit('verify') }}>
              <label>{account.email ? '新的收件邮箱' : '邮箱地址'}
                <input required type="email" autoComplete="email" maxLength={254} placeholder="例如 student@qq.com"
                  disabled={!!busy} value={email} onChange={e => { setEmail(e.target.value); setCode('') }} />
              </label>
              <label>邮箱验证码
                <span className="codeRow">
                  <input required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6}
                    placeholder="6 位数字" value={code} onChange={e => setCode(e.target.value)} />
                  <button type="button" className="outline" disabled={!account.smtpConfigured || !email.trim() || !!busy || !!wait}
                    onClick={() => void submit('code')}>{wait ? wait + ' 秒后重发' : busy === 'code' ? '发送中…' : '发送验证码'}</button>
                </span>
              </label>
              <small>{account.email ? '验证成功前，提醒仍发送到原邮箱。' : '验证码有效期为 10 分钟。请勿填写 QQ 授权码或登录密码。'}</small>
              <button className="primary" disabled={!account.smtpConfigured || !!busy || code.length !== 6}>
                <ShieldCheck />{account.email ? '验证并更换' : '验证并绑定'}
              </button>
            </form>
          )}
          {!editing && <button className="primary" onClick={() => go('reminders')}>前往提醒中心设置通知顺序<ArrowRight /></button>}
        </section>
      </div>
      {confirm && <Modal title="解除邮箱绑定？" close={() => setConfirm(false)}>
        <p>将移除邮件通道并取消未完成的验证。已经提交给邮件服务器的邮件无法撤回。</p>
        <div className="actions">
          <button onClick={() => setConfirm(false)}>取消</button>
          <button className="danger" disabled={!!busy} onClick={() => void submit('unlink')}>确认解绑</button>
        </div>
      </Modal>}
    </main>
  )
}
