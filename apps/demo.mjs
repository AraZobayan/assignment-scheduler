// 仅显式配置 QQ SMTP 后允许发送邮件，不连接生产 Webhook。
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { createServer } from 'vite'
import { createApp } from './api/app.js'
import { createQQMail, MailError } from './api/mail.js'
import { openDatabase } from './api/database.js'
import { normalizeWeek } from './api/schedules/scheduler.js'
import { ReminderService } from './api/reminders/service.js'
import { DeliveryService, createHttpNotifiers } from './api/reminders/delivery.js'

const database = await openDatabase()
// 演示期间可以更改本地发件配置，无需重启并丢失内存中的排期。
function currentMailer() {
  try {
    const local = parseEnv(readFileSync(new URL('../.env', import.meta.url), 'utf8'))
    return createQQMail({ ...local, ...process.env })
  } catch (error) {
    return error.code === 'ENOENT' ? createQQMail() : null
  }
}
const mailer = {
  get configured() { return !!currentMailer() },
  async send(...args) {
    const current = currentMailer()
    if (!current) throw new MailError('演示尚未配置 QQ SMTP。')
    return current.send(...args)
  },
}
// 仅演示用用例 06 会推进到“已开始”的模拟时间；其他场景和正式环境始终使用真实时钟。
let demoNow = null
const app = createApp({}, { database, demo: true, mailer, now: () => new Date(demoNow ?? Date.now()) })
const reminders = new ReminderService({ database, personalMail: true })
const delivery = new DeliveryService({ database, notifiers: createHttpNotifiers({ env: {}, database, mailer }) })
const dayOf = (week, day) => new Date(Date.parse(week) + day * 86400000).toISOString().slice(0, 10)
const sessions = new Map()
const classes = [
  [0, '08:30', '10:00', '数据库系统'],
  [0, '14:00', '15:40', '高等数学'],
  [1, '10:00', '11:40', '交互设计'],
  [1, '16:30', '18:00', '大学英语'],
  [2, '13:30', '15:10', '计算机网络'],
  [2, '16:00', '17:30', '体育'],
  [3, '08:00', '09:40', '系统设计'],
  [3, '14:30', '16:10', '数据库系统'],
  [4, '09:00', '10:40', '计算机网络'],
  [5, '10:00', '11:30', '设计工作坊'],
].map(([day, start, end, name]) => ({ day, start, end, name }))
const study = [
  ['08:30', '12:15'],
  ['14:00', '16:00'],
  ['08:30', '11:00'],
  ['10:00', '12:00'],
  ['14:00', '16:10'],
  ['13:30', '17:30'],
  ['09:00', '12:00'],
].map(([start, end], day) => ({ day, start, end }))

app.get('/api/demo', (req) => sessions.get(req.owner) ?? { fresh: true })
app.post('/api/demo/start', async (req, reply) => {
  const kind = req.body?.kind
  if (!['plan', 'import', 'tight', 'notice', 'mail', 'progress'].includes(kind))
    return reply.code(400).send({ message: '未知场景' })
  demoNow = null
  const week = dayOf(normalizeWeek(undefined, Date.now()), 7)
  const sunday = dayOf(week, 6)
  const owner = randomUUID()
  const cookie = 'scheduler_demo=' + owner
  async function call(url, payload, method = 'POST') {
    const res = await app.inject({ method, url: '/api/' + url, headers: { cookie }, payload })
    if (res.statusCode >= 400) throw new Error(res.body)
    return res.json()
  }
  if (kind === 'progress') demoNow = new Date(`${sunday}T08:50:00+08:00`)
  await call(
    'timetable',
    { version: 0, classes, study: kind === 'tight' ? study.slice(0, 1) : study },
    'PUT',
  )
  await call(
    'reminder-settings',
    { leadMinutes: kind === 'mail' ? [43200] : [43200, 60], startLeadMinutes: kind === 'mail' ? null : 10, channels: ['in_app'] },
    'PUT',
  )
  if (kind === 'progress') {
    const { sessionId } = await call('imports', { source: 'manual' })
    await call('imports/' + sessionId + '/confirm', {
      fields: {
        course: '数据库系统',
        title: 'SQL 查询优化',
        deliverable: '实验报告',
        deadline_at: sunday + 'T21:00',
      },
    })
    const { assignments } = await call('assignments', undefined, 'GET')
    const assignment = assignments.find(item => item.status === 'confirmed')
    const draft = await call('schedules', {
      week,
      availability: [
        { id: 'progress-1', start: sunday + 'T09:00', end: sunday + 'T09:40', confidence: 'confirmed', source: 'self', kind: 'block' },
        { id: 'progress-2', start: sunday + 'T09:40', end: sunday + 'T10:50', confidence: 'confirmed', source: 'self', kind: 'block' },
        { id: 'progress-3', start: sunday + 'T11:00', end: sunday + 'T12:00', confidence: 'confirmed', source: 'self', kind: 'block' },
      ],
      preferences: { minChunk: 15, maxChunk: 60, bufferRatio: 0 },
      tasks: [{
        id: 'progress-task',
        assignmentId: assignment.id,
        course: assignment.course,
        title: assignment.title,
        estimateMin: 100,
        remainingMin: 100,
        risk: 'normal',
        estimateSource: 'rules',
        estimateBasis: '规则估算',
        baseEstimateMin: 100,
      }],
    })
    const firstBlock = [...draft.items].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))[0]
    await call('schedules/' + draft.id + '/accept', { version: draft.version })
    demoNow = new Date(`${sunday}T10:10:00+08:00`)
    await call('schedules/' + draft.id + '/items/' + firstBlock.id + '/progress', {
      scheduleVersion: draft.version,
      revision: 0,
      actualMinutes: 65,
      remainingMinutes: 90,
      status: 'partial',
    }, 'PUT')
  } else if (kind !== 'import') {
    for (const [course, title, deliverable, day] of [
      ['交互设计', '首页原型', 'Figma 链接', 1],
      ['数据库系统', '索引分析', '分析报告 PDF', 2],
      ['计算机网络', '套接字编程', '源代码', 3],
      ['大学英语', '文献综述', 'Word 文件', 4],
      ['系统设计', '架构设计图', '架构图 PNG', 6],
    ].slice(0, kind === 'mail' ? 1 : 5)) {
      const { sessionId } = await call('imports', { source: 'manual' })
      await call('imports/' + sessionId + '/confirm', {
        fields: { course, title, deliverable, deadline_at: dayOf(week, day) + 'T21:00' },
      })
    }
    const draft = await call('schedules', { week })
    if (kind === 'notice') {
      await call('schedules/' + draft.id + '/accept', { version: draft.version })
      await tick()
    }
  }
  const state = { week, kind, ...(kind === 'progress' ? { now: demoNow.toISOString() } : {}) }
  // 更换场景后旧的演示身份不应继续发送邮件。
  if (sessions.delete(req.owner)) {
    await database.query('DELETE FROM user_profiles WHERE owner_id = $1', [req.owner])
  }
  sessions.set(owner, state)
  reply.removeHeader('set-cookie')
  reply.header('Set-Cookie', cookie + '; Path=/api; HttpOnly; SameSite=Strict')
  return state
})

// 演示机无需 Redis。使用相同的扫描、租约、免打扰和投递服务，不伪造提醒状态。
let running
function tick() {
  running ??= (async () => {
    await reminders.scan()
    const { rows } = await database.query(
      "SELECT id FROM reminders WHERE status='PENDING' AND next_attempt_at<=now() ORDER BY next_attempt_at LIMIT 50",
    )
    for (const row of rows) await delivery.deliver(row.id)
  })().finally(() => {
    running = null
  })
  return running
}

const api = await app.listen({ host: '127.0.0.1', port: 0 })
const vite = await createServer({
  configFile: false,
  root: 'apps/web',
  server: {
    host: '127.0.0.1',
    port: Number(process.env.DEMO_PORT || 5180),
    open: process.env.DEMO_OPEN === '1',
    strictPort: true,
    proxy: { '/api': api },
  },
})
await vite.listen()
vite.printUrls()
const timer = setInterval(() => tick().catch(console.error), 2000)
process.once('SIGINT', async () => {
  clearInterval(timer)
  await vite.close()
  await app.close()
  await running
  await database.close()
})
