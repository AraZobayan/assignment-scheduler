import { ReminderError } from './service.js'

function bodyOf(request) {
  return request.body && typeof request.body === 'object' && !Array.isArray(request.body)
    ? request.body
    : {}
}

function sendReminderError(app, reply, error) {
  if (error instanceof ReminderError) {
    return reply.code(error.statusCode).send({
      code: error.code,
      message: error.message,
      details: error.details ?? null,
    })
  }
  app.log.error(error)
  return reply.code(500).send({
    code: 'INTERNAL_ERROR',
    message: '提醒服务内部错误',
    details: null,
  })
}

export async function reminderRoutes(app, { service, ownerOf } = {}) {
  if (!service) throw new TypeError('reminderRoutes 需要 reminder service')

  app.get('/api/reminders', async (request, reply) => {
    try {
      return reply.send({ reminders: await service.list(ownerOf(request)) })
    } catch (error) {
      return sendReminderError(app, reply, error)
    }
  })

  app.post('/api/reminders/:id/ack', async (request, reply) => {
    try {
      return reply.send(await service.ack(ownerOf(request), request.params.id, bodyOf(request)))
    } catch (error) {
      return sendReminderError(app, reply, error)
    }
  })

  app.post('/api/reminders/:id/mute', async (request, reply) => {
    try {
      return reply.send(await service.mute(ownerOf(request), request.params.id, bodyOf(request)))
    } catch (error) {
      return sendReminderError(app, reply, error)
    }
  })

  app.get('/api/reminder-settings', async (request, reply) => {
    try {
      return reply.send(await service.getSettings(ownerOf(request)))
    } catch (error) {
      return sendReminderError(app, reply, error)
    }
  })

  app.put('/api/reminder-settings', async (request, reply) => {
    try {
      return reply.send(await service.updateSettings(ownerOf(request), bodyOf(request)))
    } catch (error) {
      return sendReminderError(app, reply, error)
    }
  })
}
