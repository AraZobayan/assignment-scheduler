import Fastify from 'fastify'
import { importRoutes } from './imports/routes.js'

export function createApp(options = {}, imports = {}) {
  const app = Fastify(options)
  app.register(importRoutes, imports)
  app.get('/api/health', async () => ({ status: 'ok' }))
  return app
}
