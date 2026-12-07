import Fastify from 'fastify'

export function createApp(options = {}) {
  const app = Fastify(options)
  app.get('/api/health', async () => ({ status: 'ok' }))
  return app
}
