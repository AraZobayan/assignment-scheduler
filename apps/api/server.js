import { createApp } from './app.js'
import { createQQMail } from './mail.js'

const dataDirectory =
  process.env.DATA_DIR ||
  process.env.IMPORT_DATA_DIR ||
  process.env.SCHEDULE_DATA_DIR ||
  '.data/assignments'
const aiTimeoutMs = Number(process.env.IMPORT_AI_TIMEOUT_MS)

const app = createApp({ logger: true }, {
  mailer: createQQMail(),
  emailWebhook: !!process.env.REMINDER_EMAIL_URL,
  databaseUrl: process.env.DATABASE_URL,
  directory: dataDirectory,
  scheduleDirectory: dataDirectory,
  gateway: {
    url: process.env.IMPORT_AI_URL,
    key: process.env.IMPORT_AI_KEY,
    model: process.env.IMPORT_AI_MODEL,
    reasoningEffort: process.env.IMPORT_AI_REASONING_EFFORT || undefined,
    timeoutMs: Number.isFinite(aiTimeoutMs) && aiTimeoutMs > 0 ? aiTimeoutMs : undefined,
  },
})
await app.listen({ host: '127.0.0.1', port: 3000 })
