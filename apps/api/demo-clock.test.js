import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { registerOwnerIdentity } from './identity.js'
import { createDemoClock } from '../demoClock.mjs'

test('演示用例 06 的时间按会话隔离，嵌套与并发请求不会改动其他浏览器', async t => {
  const normal = randomUUID()
  const progress = randomUUID()
  const sessions = new Map()
  const clock = createDemoClock(sessions)
  const app = Fastify()
  t.after(() => app.close())
  registerOwnerIdentity(app, true)
  app.addHook('onRequest', clock.onRequest)
  const read = async (owner, url = '/time') => {
    const res = await app.inject({ url, headers: { cookie: 'scheduler_demo=' + owner } })
    assert.equal(res.statusCode, 200)
    return res.json()
  }
  app.get('/time', async () => ({ time: clock.now().getTime() }))
  app.get('/nested', async () => {
    const inner = await read(normal)
    return { inner: inner.time, outer: clock.now().getTime() }
  })
  const start = Date.now()
  const simulated = '2040-01-08T10:10:00+08:00'
  sessions.set(progress, { now: simulated })
  const [a, b] = await Promise.all([read(normal), read(progress, '/nested')])
  assert.equal(b.outer, Date.parse(simulated))
  for (const real of [a.time, b.inner]) assert.ok(real >= start && real <= Date.now())
  sessions.delete(progress)
  const reset = await read(progress)
  assert.ok(reset.time >= start && reset.time <= Date.now())
})
