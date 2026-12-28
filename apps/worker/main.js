import { Queue, Worker } from 'bullmq'
import { openDatabase } from '../api/database.js'
import { createQQMail } from '../api/mail.js'
import { OutboxRelay } from '../api/outbox/relay.js'
import { createHttpNotifiers, DeliveryService } from '../api/reminders/delivery.js'
import { ReminderService } from '../api/reminders/service.js'
import { createEventHandler, createRetryBackoff } from './processor.js'
import { connection, eventQueueName, queueName } from './queue.js'

function positiveInteger(value, fallback, minimum = 1) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.max(minimum, Math.floor(parsed)) : fallback
}

const tickMs = positiveInteger(process.env.WORKER_TICK_MS, 60_000, 1000)

if (!process.env.DATABASE_URL) {
  // PGlite 同一时刻只能由一个进程安全读写，API 与 Worker 不能各自打开同一目录。
  console.error(
    '缺少 DATABASE_URL。Worker 必须和 API 连接同一个 PostgreSQL 16；请先运行 docker compose up -d --wait 并按 README 设置 DATABASE_URL。',
  )
  process.exit(1)
}

const database = await openDatabase({ databaseUrl: process.env.DATABASE_URL })
const mailer = createQQMail()
const reminderService = new ReminderService({
  database, personalMail: !!mailer || !process.env.REMINDER_EMAIL_URL,
})
const deliveryService = new DeliveryService({
  database,
  notifiers: createHttpNotifiers({ database, mailer }),
})
const eventsQueue = new Queue(eventQueueName, { connection })
const relay = new OutboxRelay({ database, queue: eventsQueue })
const handleEvent = createEventHandler({ reminderService, deliveryService })

const eventWorker = new Worker(eventQueueName, handleEvent, {
  connection,
  concurrency: positiveInteger(process.env.WORKER_CONCURRENCY, 4, 1),
  lockDuration: 60_000,
  settings: { backoffStrategy: createRetryBackoff() },
})
// 保留最初的探针队列，npm run queue:probe 仍可用于检查 Redis/Worker 连通性。
const probeWorker = new Worker(
  queueName,
  async job => {
    if (job.name !== 'probe') throw new Error('Unknown development job')
    console.log('Probe processed:', job.id)
  },
  { connection },
)

for (const worker of [eventWorker, probeWorker]) {
  worker.on('error', error => console.error(`Worker error: ${error.message}`))
}
eventWorker.on('failed', (job, error) => {
  console.error(`Event ${job?.id ?? 'unknown'} failed: ${error.message}`)
})
eventWorker.on('ready', () => console.log('Event worker ready'))
probeWorker.on('ready', () => console.log('Development probe worker ready'))

let ticking = false
let closed = false
let timer

async function tick(source = 'timer') {
  if (ticking || closed) return
  ticking = true
  try {
    const now = new Date()
    const scan = await reminderService.scan({ now })
    const forward = await relay.dispatchPending({ now })
    const recovery = await relay.recoverDueDeliveries({ now })
    if (scan.created || forward.claimed || recovery.candidates) {
      console.log(
        `Worker ${source}: schedules=${scan.scannedSchedules}, reminders=${scan.created}, ` +
          `outbox=${forward.dispatched}/${forward.claimed}, recovered=${recovery.requeued}`,
      )
    }
  } catch (error) {
    console.error(`Worker tick failed: ${error.message}`)
  } finally {
    ticking = false
  }
}

async function shutdown(signal) {
  if (closed) return
  closed = true
  clearInterval(timer)
  console.log(`Stopping worker (${signal})`)
  await Promise.allSettled([eventWorker.close(), probeWorker.close(), eventsQueue.close()])
  await database.close()
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    shutdown(signal).catch(error => console.error(error))
  })
}

await eventsQueue.waitUntilReady()
await tick('startup')
timer = setInterval(() => tick(), tickMs)
