import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { MailError, validEmail } from './mail.js'
import { ReminderError } from './reminders/service.js'

// 验证码只在当前 API 进程有效。数据库不保存明文验证码或待验证收件地址。
const key = randomBytes(32)
const digest = (owner, email, code) =>
  createHmac('sha256', key).update(JSON.stringify([owner, email, code])).digest('hex')
const inputEmail = body => typeof body?.email === 'string' ? body.email.trim().toLowerCase() : ''

async function reserve(tx, bucket, seconds, max, now) {
  const result = await tx.query(
    `INSERT INTO mail_limits(bucket, expires_at, uses) VALUES ($1,$2,1)
     ON CONFLICT (bucket) DO UPDATE SET uses = mail_limits.uses + 1
     WHERE mail_limits.uses < $3 RETURNING uses`,
    [createHash('sha256').update(bucket).digest('hex'), new Date(+now + seconds * 1000).toISOString(), max],
  )
  if (!result.rows.length)
    throw new ReminderError('MAIL_LIMIT', '发送过于频繁，请稍后重试。每分钟最多发送一次同类邮件。', 429)
}

export async function profileRoutes(app, { database, ownerOf, service, mailer, emailWebhook }) {
  const configured = () => !!mailer && mailer.configured !== false
  async function profile(owner) {
    const { rows: [row] } = await database.query(
      'SELECT nickname, email, verified_at FROM user_profiles WHERE owner_id = $1', [owner])
    return {
      nickname: row?.nickname ?? '同学', email: row?.email ?? null,
      verifiedAt: row?.verified_at ?? null, smtpConfigured: configured(), emailWebhook: !mailer && !!emailWebhook,
    }
  }

  function route(method, path, handler) {
    app.route({ method, url: '/api/profile' + path, async handler(req, reply) {
      try {
        return await handler(ownerOf(req), req.body ?? {}, req.ip)
      } catch (error) {
        if (error instanceof MailError) return reply.code(502).send({ code: 'MAIL_FAILED', message: error.message })
        if (error instanceof ReminderError)
          return reply.code(error.statusCode).send({ code: error.code, message: error.message })
        throw error
      }
    } })
  }

  async function limit(tx, type, owner, email, ip, now) {
    if (!configured()) throw new ReminderError('SMTP_DISABLED', '尚未配置 QQ 发件邮箱和授权码。', 409)
    await tx.query('DELETE FROM mail_limits WHERE expires_at <= $1', [now.toISOString()])
    await reserve(tx, 'ip:' + ip, 3600, 30, now)
    await reserve(tx, type + ':owner:' + owner, 60, 1, now)
    await reserve(tx, type + ':address:' + email, 60, 1, now)
    await reserve(tx, 'hour:' + email, 3600, 8, now)
  }

  route('GET', '', profile)
  route('PUT', '', async (owner, body) => {
    const nickname = typeof body.nickname === 'string' ? body.nickname.trim() : ''
    if (!nickname || nickname.length > 24 || /[\x00-\x1f]/.test(nickname))
      throw new ReminderError('BAD_NAME', '昵称请填写 1 至 24 个字符。')
    await database.query(
      `INSERT INTO user_profiles(owner_id, nickname) VALUES ($1,$2)
       ON CONFLICT (owner_id) DO UPDATE SET nickname = excluded.nickname`, [owner, nickname])
    return profile(owner)
  })

  route('POST', '/email/code', async (owner, body, ip) => {
    const email = inputEmail(body)
    if (!validEmail(email)) throw new ReminderError('BAD_EMAIL', '请填写一个有效的收件邮箱。')
    const code = String(randomInt(1000000)).padStart(6, '0')
    const challenge = digest(owner, email, code)
    await database.transaction(async tx => {
      await limit(tx, 'code', owner, email, ip, service.dateNow())
      await tx.query(
        `INSERT INTO user_profiles(owner_id, challenge) VALUES ($1,$2)
         ON CONFLICT (owner_id) DO UPDATE SET challenge = excluded.challenge,
         expires_at = NULL, failures = 0`, [owner, challenge])
    })
    // 不在事务内等待网络。SMTP 接受后才允许验证，解绑后迟到的响应不会恢复验证码。
    await mailer.send(email, '绑定邮箱验证码',
      '你的课序邮箱验证码为 ' + code + '，10 分钟内有效。请勿转发或告诉他人。\n如非本人操作，请忽略本邮件。')
    const expires = new Date(+service.dateNow() + 600000).toISOString()
    await database.query('UPDATE user_profiles SET expires_at = $3 WHERE owner_id = $1 AND challenge = $2',
      [owner, challenge, expires])
    return { sent: true }
  })

  route('POST', '/email/verify', async (owner, body) => {
    const email = inputEmail(body)
    const code = body.code
    if (!validEmail(email) || typeof code !== 'string' || !/^\d{6}$/.test(code))
      throw new ReminderError('BAD_INPUT', '请填写邮箱和 6 位数字验证码。')
    const verified = await database.transaction(async tx => {
      const { rows: [row] } = await tx.query(
        'SELECT challenge, expires_at, failures FROM user_profiles WHERE owner_id = $1 FOR UPDATE', [owner])
      const now = service.dateNow()
      if (!row?.challenge || !row.expires_at || new Date(row.expires_at) <= now || row.failures >= 5)
        return false
      if (!timingSafeEqual(Buffer.from(row.challenge), Buffer.from(digest(owner, email, code)))) {
        await tx.query('UPDATE user_profiles SET failures = failures + 1 WHERE owner_id = $1', [owner])
        return false
      }
      await tx.query(
        `UPDATE user_profiles SET email = $2, verified_at = $3, challenge = NULL,
          expires_at = NULL, failures = 0 WHERE owner_id = $1`, [owner, email, now.toISOString()])
      return true
    })
    if (!verified) throw new ReminderError('INVALID_CODE', '验证码错误或已失效，输错 5 次后请重新获取。')
    return profile(owner)
  })

  route('DELETE', '/email', async owner => {
    await service.updateSettings(owner, {}, { unlinkEmail: true })
    return profile(owner)
  })

  route('POST', '/email/test', async (owner, body, ip) => {
    const { email } = await profile(owner)
    if (!email) throw new ReminderError('EMAIL_REQUIRED', '请先验证邮箱。', 409)
    await database.transaction(tx => limit(tx, 'test', owner, email, ip, service.dateNow()))
    await mailer.send(email, '提醒通道测试', '这是一封测试邮件。\n请在课序的提醒中心设置通知顺序，接受周计划后即可按时接收作业提醒。')
    return { sent: true }
  })
}
