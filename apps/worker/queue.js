export const queueName = 'development-probe'
export const eventQueueName = 'assignment-events'

function portOf(value, fallback) {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback
}

function redisConnection() {
  const raw = process.env.REDIS_URL
  if (!raw) {
    return {
      host: process.env.REDIS_HOST || '127.0.0.1',
      port: portOf(process.env.REDIS_PORT, 6379),
      password: process.env.REDIS_PASSWORD || undefined,
      db: Number.isInteger(Number(process.env.REDIS_DB)) ? Number(process.env.REDIS_DB) : 0,
      maxRetriesPerRequest: null,
    }
  }
  const url = new URL(raw)
  const connection = {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db: url.pathname.length > 1 ? Number(url.pathname.slice(1)) : 0,
    maxRetriesPerRequest: null,
  }
  if (url.protocol === 'rediss:') connection.tls = {}
  return connection
}

export const connection = redisConnection()
