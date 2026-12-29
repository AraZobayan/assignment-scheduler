import nodemailer from 'nodemailer'

export function validEmail(value) {
  if (typeof value !== 'string' || value.length > 254) return false
  const [name, domain, extra] = value.split('@')
  return extra === undefined && !!domain && name.length <= 64 &&
    /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*$/i.test(name) &&
    domain.includes('.') && domain.split('.').every(part =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))
}

export class MailError extends Error {
  constructor(message, retryable = false) {
    super(message)
    this.retryable = retryable
  }
}

// SMTP 错误可能含账号、收件人或远端响应，不能原样返回页面或写入提醒记录。
function mailError(error) {
  if (error.code === 'EAUTH' || error.responseCode === 535)
    return new MailError('QQ 邮箱认证失败，请检查发件账号、SMTP 服务和授权码。')
  if (error.responseCode >= 500 || error.code === 'EENVELOPE')
    return new MailError('QQ 邮箱拒绝投递，请检查收件地址及发信限制。')
  return new MailError('连接 QQ 邮箱失败，请检查网络和 SMTP 465 端口，稍后再试。', true)
}

export function createQQMail(env = process.env, transportFactory = nodemailer.createTransport) {
  const user = env.QQ_SMTP_USER?.trim()
  const pass = env.QQ_SMTP_AUTH_CODE?.trim()
  if (!pass || !validEmail(user) || !/@(qq|foxmail)\.com$/i.test(user)) return null
  const client = transportFactory({
    host: 'smtp.qq.com', port: 465, secure: true, auth: { user, pass },
    dnsTimeout: 5000, connectionTimeout: 7000, greetingTimeout: 5000, socketTimeout: 10000,
    disableFileAccess: true, disableUrlAccess: true,
  })
  return {
    async verify() {
      try { await client.verify() } catch (error) { throw mailError(error) }
    },
    async send(to, subject, text, messageId) {
      if (!validEmail(to)) throw new MailError('收件邮箱无效。')
      try {
        const result = await client.sendMail({
          from: { name: '课序', address: user }, to: { address: to, name: '' },
          subject: '【课序】' + subject.replace(/[\r\n]+/g, ' ').slice(0, 120),
          text, messageId,
        })
        if (!result.accepted?.length) throw new MailError('邮件未被接收。')
        return { accepted: true, providerMessageId: result.messageId }
      } catch (error) {
        throw error instanceof MailError ? error : mailError(error)
      }
    },
  }
}

// 始终按照当前提醒的归属查找已验证地址。Webhook 和队列均无需接触收件地址。
export function smtpNotifier(database, mailer) {
  return {
    async send(reminder) {
      const { rows } = await database.query(
        `SELECT p.email FROM reminders r JOIN user_profiles p ON p.owner_id = r.owner_id
         WHERE r.id = $1 AND p.verified_at IS NOT NULL AND r.status = 'PENDING'`,
        [reminder.id],
      )
      if (!rows[0]?.email) throw new MailError('尚未绑定已验证邮箱，改用下一通道。')
      const deadline = reminder.kind === 'deadline'
      const event = deadline ? '作业截止' : '任务开始'
      const time = new Date(reminder.referenceAt)
      const local = new Date(+time + 28800000).toISOString().slice(0, 16).replace('T', ' ')
      const delta = Math.ceil((+time - Date.now()) / 60000)
      const left = delta <= 0 ? '已到提醒对应时间，请及时检查周计划。'
        : '还剩约 ' + (delta >= 60 ? Math.floor(delta / 60) + ' 小时 ' : '') + delta % 60 + ' 分钟'
      return mailer.send(rows[0].email, event + '提醒 · ' + reminder.course + ' · ' + reminder.title,
        [event + '提醒', '', '课程：' + reminder.course, '作业：' + reminder.title,
          (deadline ? '截止' : '开始') + '时间：' + local + '（北京时间）', left,
          '', '请打开课序查看周计划。如需调整通知，请前往提醒中心。'].join('\n'),
        '<' + reminder.id + '@reminders.local>')
    },
  }
}
