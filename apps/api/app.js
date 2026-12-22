import Fastify from 'fastify'
import { importRoutes } from './imports/routes.js'
import { scheduleRoutes } from './schedules/routes.js'

export function createApp(options = {}, services = {}) {
  const app = Fastify(options)
  app.register(importRoutes, services)
  // 传 inject 让排期路由可以复用根实例调用 GET /api/assignments。
  app.register(scheduleRoutes, {
    ...services,
    inject: request => app.inject(request),
  })
  app.get('/api/health', async () => ({ status: 'ok' }))
  return app
}
