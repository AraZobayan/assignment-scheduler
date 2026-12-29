import Fastify from 'fastify'
import { openDatabase } from './database.js'
import { ownerFromRequest, registerOwnerIdentity } from './identity.js'
import { profileRoutes } from './profile.js'
import { ReminderService } from './reminders/service.js'
import { importRoutes } from './imports/routes.js'
import { scheduleRoutes } from './schedules/routes.js'

export function createApp(options = {}, services = {}) {
  const app = Fastify(options)
  registerOwnerIdentity(app, services.demo === true)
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
    const reminderService = services.reminderService ?? new ReminderService({
      database, now: services.now,
      personalMail: !!services.mailer || !!services.demo || services.emailWebhook === false,
    })
    const shared = { ...services, database, reminderService }
    await profileRoutes(scope, {
      database, service: reminderService, ownerOf: services.ownerOf ?? ownerFromRequest,
      mailer: services.mailer, emailWebhook: services.emailWebhook,
    })
    const imports = await importRoutes(scope, shared)
    await scheduleRoutes(scope, {
      ...shared,
      readConfirmed: services.listAssignments ? undefined : imports.listForPlanning,
    })
  })
  app.get('/api/health', async () => ({ status: 'ok' }))
  return app
}
