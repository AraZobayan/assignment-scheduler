import Fastify from 'fastify'
import { openDatabase } from './database.js'
import { registerOwnerIdentity } from './identity.js'
import { importRoutes } from './imports/routes.js'
import { scheduleRoutes } from './schedules/routes.js'

export function createApp(options = {}, services = {}) {
  const app = Fastify(options)
  registerOwnerIdentity(app)
  app.register(async scope => {
    let database = services.database
    if (!database) {
      // imports、schedules、reminders 共用一个连接；不能再各自打开 PGlite 目录，
      // 否则两个实例会看到不同的内存快照并用旧状态互相覆盖文件。
      database = await openDatabase({
        databaseUrl: services.databaseUrl,
        directory:
          services.databaseDirectory ??
          services.directory ??
          services.scheduleDirectory,
      })
      scope.addHook('onClose', async () => database.close())
    }
    const shared = { ...services, database }
    await importRoutes(scope, shared)
    await scheduleRoutes(scope, {
      ...shared,
      inject: request => app.inject(request),
    })
  })
  app.get('/api/health', async () => ({ status: 'ok' }))
  return app
}
