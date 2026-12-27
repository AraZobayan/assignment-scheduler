import { createApp } from './app.js'

const dataDirectory =
  process.env.DATA_DIR ||
  process.env.IMPORT_DATA_DIR ||
  process.env.SCHEDULE_DATA_DIR ||
  '.data/assignments'

const app = createApp({ logger: true }, {
  databaseUrl: process.env.DATABASE_URL,
  directory: dataDirectory,
  scheduleDirectory: dataDirectory,
  gateway: {
    url: process.env.IMPORT_AI_URL,
    key: process.env.IMPORT_AI_KEY,
    model: process.env.IMPORT_AI_MODEL,
  },
})
await app.listen({ host: '127.0.0.1', port: 3000 })
