import Fastify from 'fastify'
import { importRoutes } from './imports/routes.js'
import { scheduleRoutes } from './schedules/routes.js'

export function createApp(options = {}, services = {}) {
  const app = Fastify(options)
  app.register(importRoutes, services)
  app.register(scheduleRoutes, {
    ...services,
    databaseUrl: services.databaseUrl,
    directory: services.directory,
    scheduleDirectory: services.scheduleDirectory ?? services.directory,
    inject: request => app.inject(request),
  })
  app.get('/api/health', async () => ({ status: 'ok' }))
  return app
}
