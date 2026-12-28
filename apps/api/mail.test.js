import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import nodemailer from 'nodemailer'
import PostalMime from 'postal-mime'
import { createApp } from './app.js'
import { openDatabase } from './database.js'
import { createQQMail } from './mail.js'
import { createHttpNotifiers, DeliveryService } from './reminders/delivery.js'
import { ReminderService } from './reminders/service.js'

const config = { QQ_SMTP_USER: 'sender@qq.com', QQ_SMTP_AUTH_CODE: 'fake-local-only' }
const email = 'student@example.org'
const codePath = 'profile/email/code'
const verifyPath = 'profile/email/verify'
const testPath = 'profile/email/test'
const readCode = text => text.match(/\d{6}/)[0]

async function setup(t, mailer) {
  let clock = Date.parse('2030-01-07T00:00Z')
  const now = () => new Date(clock)
  const database = await openDatabase()
  const app = createApp({}, { database, mailer, now, demo: true })
  t.after(async () => { await app.close(); await database.close() })
  const cookie = 'scheduler_demo=' + randomUUID()
  async function request(path, method = 'GET', payload, status = 200, identity = cookie) {
    const response = await app.inject({ method, url: '/api/' + path, payload, headers: { cookie: identity } })
    assert.equal(response.statusCode, status, response.body)
    return response.json()
  }
  return { request, database, now, advance: ms => { clock += ms } }
}

// 本机 SMTP 接收器。通过 Nodemailer 序列化并从网络收取真实 MIME，不使用外部账号。
async function localSmtp(t) {
  const inbox = []
  const server = createServer(socket => {
    socket.setEncoding('utf8')
    socket.write('220 localhost SMTP\r\n')
    let buffer = ''
    let data = null
    socket.on('data', chunk => {
      buffer += chunk
      while (buffer.includes('\r\n')) {
        const end = buffer.indexOf('\r\n')
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (data !== null) {
          if (line !== '.') { data += line + '\r\n'; continue }
          inbox.push(data)
          data = null
        } else if (line === 'DATA') {
          data = ''
          socket.write('354 send\r\n')
          continue
        } else if (line === 'QUIT') {
          socket.end('221 bye\r\n')
          break
        }
        socket.write('250 OK\r\n')
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const mailer = createQQMail(config, opts => {
    assert.equal(opts.host, 'smtp.qq.com')
    assert.equal(opts.port, 465)
    assert.equal(opts.secure, true)
    assert.equal(opts.auth.pass, config.QQ_SMTP_AUTH_CODE)
    return nodemailer.createTransport({ host: '127.0.0.1', port: server.address().port, secure: false })
  })
  return { mailer, inbox }
}

test('QQ SMTP：本机收件端验证验证码、测试邮件、接受计划后的真实 MIME、解绑和待发规则', async t => {
  const { mailer, inbox } = await localSmtp(t)
  await mailer.verify()
  const { request, database, now } = await setup(t, mailer)
  await request('profile', 'PUT', { nickname: '小许', email })
  assert.equal((await request('profile')).email, null)
  await request('reminder-settings', 'PUT', { channels: ['email'] }, 409)
  await request(testPath, 'POST', { email }, 409)
  assert.deepEqual(await request(codePath, 'POST', { email }), { sent: true })
  const verification = await PostalMime.parse(inbox[0])
  assert.equal(verification.to[0].address, email)
  const code = readCode(verification.text)
  await request(verifyPath, 'POST', { email, code }, 400, '')
  await request(verifyPath, 'POST', { email: 'other@example.org', code }, 400)
  const profile = await request(verifyPath, 'POST', { email, code })
  assert.equal(profile.email, email)
  assert.equal(profile.nickname, '小许')
  await request(verifyPath, 'POST', { email, code }, 400)
  await request(testPath, 'POST', { email: 'other@example.org' })
  const testMail = await PostalMime.parse(inbox[1])
  assert.equal(testMail.to[0].address, email)
  assert.match(testMail.subject, /测试/)
  await request('reminder-settings', 'PUT', { channels: ['email'], leadMinutes: [43200, 60], startLeadMinutes: null })
  await request('timetable', 'PUT', { version: 0, classes: [], study: [{ day: 0, start: '08:30', end: '12:15' }] })
  const draft = await request('imports', 'POST', { source: 'manual' })
  await request('imports/' + draft.sessionId + '/confirm', 'POST', {
    fields: { course: '交互设计', title: '首页原型', deliverable: '链接', deadline_at: '2030-01-08T21:00' },
  }, 201)
  const plan = await request('schedules', 'POST', { week: '2030-01-07' }, 201)
  await request('schedules/' + plan.id + '/accept', 'POST', { version: plan.version })
  await new ReminderService({ database, now }).scan()
  const { reminders } = await request('reminders')
  const due = reminders.find(r => r.leadMinutes === 43200)
  const delivery = new DeliveryService({ database, now, notifiers: createHttpNotifiers({ database, mailer, env: {} }) })
  assert.equal((await delivery.deliver(due.id)).deliveredChannel, 'email')
  await delivery.deliver(due.id)
  assert.equal(inbox.length, 3)
  const reminder = await PostalMime.parse(inbox[2])
  assert.equal(reminder.to[0].address, email)
  assert.match(reminder.subject, /交互设计.*首页原型/)
  assert.match(reminder.text, /2030-01-08 21:00/)
  assert.equal((await request('profile/email', 'DELETE')).email, null)
  assert.deepEqual((await request('reminder-settings')).channels, ['in_app'])
  assert.deepEqual((await request('reminders')).reminders.find(r => r.leadMinutes === 60).channels, ['in_app'])
})

test('验证码限流、尝试次数、过期、换绑期间保留原地址、解绑取消待验证', async t => {
  let code
  const { request, advance } = await setup(t, { async send(to, subject, text) { code = readCode(text) } })
  await request(codePath, 'POST', { email: email + ',wrong@example.org' }, 400)
  await request(codePath, 'POST', { email })
  await request(codePath, 'POST', { email }, 429)
  await request(codePath, 'POST', { email }, 429, '')
  const wrong = code === '123456' ? '999999' : '123456'
  for (let i = 0; i < 5; i++) await request(verifyPath, 'POST', { email, code: wrong }, 400)
  await request(verifyPath, 'POST', { email, code }, 400)
  advance(61000)
  await request(codePath, 'POST', { email })
  advance(600001)
  await request(verifyPath, 'POST', { email, code }, 400)
  await request(codePath, 'POST', { email })
  await request(verifyPath, 'POST', { email, code })
  advance(61000)
  const next = 'second@example.org'
  await request(codePath, 'POST', { email: next })
  assert.equal((await request('profile')).email, email)
  assert.equal((await request(verifyPath, 'POST', { email: next, code })).email, next)
  advance(61000)
  await request(codePath, 'POST', { email })
  await request('profile/email', 'DELETE')
  await request(verifyPath, 'POST', { email, code }, 400)
})

test('QQ SMTP 未配置或被拒时不伪造成功、不返回凭据、拒绝未发送的验证码', async t => {
  assert.equal(createQQMail({}), null)
  const unconfigured = await setup(t, null)
  await unconfigured.request(codePath, 'POST', { email }, 409)
  let code
  const mailer = createQQMail(config, () => ({
    async sendMail(mail) {
      code = readCode(mail.text)
      throw Object.assign(new Error(config.QQ_SMTP_AUTH_CODE), { code: 'EAUTH' })
    },
  }))
  const { request } = await setup(t, mailer)
  const error = await request(codePath, 'POST', { email }, 502)
  assert.match(error.message, /认证失败/)
  assert.ok(!JSON.stringify(error).includes(config.QQ_SMTP_AUTH_CODE))
  await request(verifyPath, 'POST', { email, code }, 400)
})
