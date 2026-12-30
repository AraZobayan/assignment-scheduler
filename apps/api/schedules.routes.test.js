import test from 'node:test'
import assert from 'node:assert/strict'
import { scheduleRoutes } from './schedules/routes.js'
import { cloneSampleInput, sampleScheduleInput } from './schedules/sample.js'

/**
 * 轻量路由测试：不依赖 Fastify，只验证路由处理器的参数、状态码和 owner 隔离。
 * 真正的 Fastify 注册与 Cookie 联调放在 npm run dev:api 后按 README 的 curl 验证。
 */
function createHarness() {
  const routes = []
  const closeHooks = []

  function match(pattern, pathname) {
    const patternParts = pattern.split('/')
    const pathParts = pathname.split('/')
    if (patternParts.length !== pathParts.length) return null
    const params = {}
    for (let i = 0; i < patternParts.length; i += 1) {
      if (patternParts[i].startsWith(':')) {
        params[patternParts[i].slice(1)] = decodeURIComponent(pathParts[i])
      } else if (patternParts[i] !== pathParts[i]) {
        return null
      }
    }
    return params
  }

  async function invoke(method, url, { body, headers = {} } = {}) {
    const [pathname, search = ''] = url.split('?')
    const query = Object.fromEntries(new URLSearchParams(search))
    for (const route of routes) {
      if (route.method !== method) continue
      const params = match(route.path, pathname)
      if (!params) continue
      const reply = {
        statusCode: 200,
        payload: undefined,
        code(statusCode) {
          this.statusCode = statusCode
          return this
        },
        send(payload) {
          this.payload = payload
          return this
        },
      }
      const returned = await route.handler({ body, headers, params, query }, reply)
      return {
        statusCode: reply.statusCode,
        // Fastify 允许处理器直接 return 对象（如 GET /api/schedules 的周视图）；
        // 轻量替身也照此把未 send 的返回值当作响应体。
        body: reply.payload === undefined ? returned : reply.payload,
        json() {
          return this.body
        },
      }
    }
    return { statusCode: 404, body: null, json: () => null }
  }

  const app = {
    log: { error() {} },
    post(path, handler) {
      routes.push({ method: 'POST', path, handler })
    },
    get(path, handler) {
      routes.push({ method: 'GET', path, handler })
    },
    patch(path, handler) {
      routes.push({ method: 'PATCH', path, handler })
    },
    put(path, handler) {
      routes.push({ method: 'PUT', path, handler })
    },
    addHook(name, handler) {
      if (name === 'onClose') closeHooks.push(handler)
    },
    async close() {
      while (closeHooks.length) await closeHooks.pop()()
    },
    inject(options) {
      return invoke(options.method ?? 'GET', options.url, {
        body: options.payload,
        headers: options.headers,
      })
    },
  }

  return { app, invoke }
}

test('路由：生成、查询、锁定、重排、接受与陈旧版本冲突', async t => {
  const { app, invoke } = createHarness()
  t.after(() => app.close())
  app.get('/api/assignments', async (request, reply) => {
    request.params = request.params ?? {}
    return reply.send({ assignments: sampleScheduleInput.assignments })
  })
  await scheduleRoutes(app, {
    now: () => new Date('2027-02-08T00:00:00.000Z'),
  })

  const { assignments, ...bodyWithoutAssignments } = cloneSampleInput()
  const headers = { cookie: 'sid=alice' }
  const created = await invoke('POST', '/api/schedules', {
    body: bodyWithoutAssignments,
    headers,
  })
  assert.equal(created.statusCode, 201, JSON.stringify(created.body))
  const draft = created.json()
  assert.equal(draft.status, 'DRAFT')
  assert.equal(draft.version, 1)
  assert.equal(draft.week, '2027-02-08')
  assert.equal(draft.summary.unscheduledMinutes, 36)

  const read = await invoke('GET', `/api/schedules/${draft.id}`, { headers })
  assert.equal(read.statusCode, 200)
  assert.deepEqual(read.json().items, draft.items)

  const privateRead = await invoke('GET', `/api/schedules/${draft.id}`, {
    headers: { cookie: 'sid=bob' },
  })
  assert.equal(privateRead.statusCode, 404)
  assert.equal(privateRead.json().code, 'SCHEDULE_NOT_FOUND')

  const lockedItem = draft.items.find(item => item.taskId === 't-db-design')
  assert.ok(lockedItem)

  const locked = await invoke('PATCH', `/api/schedules/${draft.id}`, {
    headers,
    body: {
      version: 1,
      actions: [{ type: 'lock', itemId: lockedItem.id }],
    },
  })
  assert.equal(locked.statusCode, 200, JSON.stringify(locked.body))
  assert.equal(locked.json().version, 2)

  const replanned = await invoke('PATCH', `/api/schedules/${draft.id}`, {
    headers,
    body: { version: 2, replan: true },
  })
  assert.equal(replanned.statusCode, 200, JSON.stringify(replanned.body))
  assert.equal(replanned.json().version, 3)
  const preserved = replanned.json().items.find(item => item.id === lockedItem.id)
  assert.ok(preserved)
  assert.equal(preserved.start, lockedItem.start)
  assert.equal(preserved.end, lockedItem.end)
  assert.equal(preserved.locked, true)

  const stale = await invoke('POST', `/api/schedules/${draft.id}/accept`, {
    headers,
    body: { version: 2 },
  })
  assert.equal(stale.statusCode, 409)
  assert.equal(stale.json().code, 'VERSION_CONFLICT')

  const accepted = await invoke('POST', `/api/schedules/${draft.id}/accept`, {
    headers,
    body: { version: 3 },
  })
  assert.equal(accepted.statusCode, 200, JSON.stringify(accepted.body))
  assert.equal(accepted.json().status, 'ACTIVE')

  const acceptedAgain = await invoke('POST', `/api/schedules/${draft.id}/accept`, {
    headers,
    body: { version: 3 },
  })
  assert.equal(acceptedAgain.statusCode, 409)
  assert.equal(acceptedAgain.json().code, 'SCHEDULE_ALREADY_ACCEPTED')

  const duplicate = await invoke('POST', '/api/schedules', {
    body: bodyWithoutAssignments,
    headers,
  })
  assert.equal(duplicate.statusCode, 409)
  assert.equal(duplicate.json().code, 'SCHEDULE_EXISTS')

  const missingVersion = await invoke('POST', `/api/schedules/${draft.id}/accept`, {
    headers,
    body: {},
  })
  assert.equal(missingVersion.statusCode, 400)
  assert.equal(missingVersion.json().code, 'VALIDATION_ERROR')
})

test('路由：POST /api/schedules 忽略请求体 assignments，只接受服务器已确认作业', async t => {
  const { app, invoke } = createHarness()
  t.after(() => app.close())
  let serverAssignments = []
  app.get('/api/assignments', async (request, reply) => {
    request.params = request.params ?? {}
    return reply.send({ assignments: serverAssignments })
  })
  await scheduleRoutes(app, {
    now: () => new Date('2027-02-08T00:00:00.000Z'),
  })

  const headers = { cookie: 'sid=carol' }
  const fakeAssignments = cloneSampleInput().assignments.map(assignment => ({
    ...assignment,
    status: 'confirmed',
  }))
  const { tasks: _ignoredTasks, ...bodyWithoutTasks } = cloneSampleInput()

  const denied = await invoke('POST', '/api/schedules', {
    headers,
    body: { ...bodyWithoutTasks, assignments: fakeAssignments },
  })
  assert.equal(denied.statusCode, 422)
  assert.equal(denied.json().code, 'NO_ASSIGNMENTS')

  serverAssignments = [
    {
      id: 'server-a',
      course: '数据库',
      title: '课程设计',
      dueAt: '2027-02-10T23:59',
      deliverable: '设计文档',
      constraints: '',
      status: 'confirmed',
    },
  ]
  const created = await invoke('POST', '/api/schedules', {
    headers,
    body: { ...bodyWithoutTasks, assignments: fakeAssignments },
  })
  assert.equal(created.statusCode, 201, JSON.stringify(created.body))
  const draft = created.json()
  assert.ok(draft.estimates.length >= 1)
  assert.ok(draft.estimates.every(estimate => estimate.assignmentId === 'server-a'))
  assert.ok(draft.items.every(item => item.assignmentId === 'server-a'))
  assert.ok(draft.estimates.every(estimate => estimate.source === 'rules'))
  assert.ok(!draft.items.some(item => item.assignmentId === 'fake-unaudited'))
})

test('路由：空 tasks 不会生成空排期，而是补齐所有已确认作业的规则估时', async t => {
  const { app, invoke } = createHarness()
  t.after(() => app.close())
  app.get('/api/assignments', async (request, reply) => {
    request.params = request.params ?? {}
    return reply.send({ assignments: sampleScheduleInput.assignments })
  })
  await scheduleRoutes(app, {
    now: () => new Date('2027-02-08T00:00:00.000Z'),
  })
  const { assignments: _ignoredAssignments, ...body } = cloneSampleInput()

  const response = await invoke('POST', '/api/schedules', {
    headers: { cookie: 'sid=dave' },
    body: { ...body, tasks: [] },
  })
  assert.equal(response.statusCode, 201, JSON.stringify(response.body))
  const draft = response.json()
  assert.ok(draft.items.length > 0)
  assert.deepEqual(
    [...new Set(draft.estimates.map(item => item.assignmentId))].sort(),
    ['a-db', 'a-softeng'],
  )
  assert.ok(draft.estimates.every(item => item.source === 'rules'))
})

test('路由：GET /api/estimates 预览与 POST usePersonalized 都由服务端按同一历史重算', async t => {
  const { app, invoke } = createHarness()
  t.after(() => app.close())
  const assignment = {
    id: 'a-history', course: '交互设计', title: '首页原型', dueAt: '2027-02-12T23:59',
    deliverable: 'Figma 原型', constraints: '', status: 'confirmed',
  }
  const history = [120, 150, 140].map((actualMinutes, index) => ({
    assignmentId: `old-${index}`, taskId: `old-task-${index}`, course: '交互设计',
    baseEstimateMin: 100, actualMinutes, completedAt: `2027-02-0${index + 1}T11:00:00.000Z`,
  }))
  const owners = []
  app.get('/api/assignments', async (request, reply) => {
    request.params = request.params ?? {}
    return reply.send({ assignments: [assignment] })
  })
  await scheduleRoutes(app, {
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    listCompletedTasks: async owner => {
      owners.push(owner)
      return history
    },
  })
  const headers = { cookie: 'sid=erin' }

  const preview = await invoke('GET', '/api/estimates?week=2027-02-08', { headers })
  assert.equal(preview.statusCode, 200, JSON.stringify(preview.body))
  assert.equal(preview.body.week, '2027-02-08')
  assert.equal(preview.body.minimumSampleCount, 3)
  assert.equal(preview.body.historyUnavailable, false)
  assert.equal(preview.body.estimates.length, 1)
  assert.equal(preview.body.estimates[0].estimateMin, 140)
  assert.equal(preview.body.estimates[0].baseEstimateMin, 100)
  assert.equal(preview.body.estimates[0].estimateSource, 'personalized')

  const created = await invoke('POST', '/api/schedules', {
    headers,
    body: {
      week: '2027-02-08',
      usePersonalized: true,
      availability: [{ start: '2027-02-08T09:00', end: '2027-02-08T18:00', confidence: 'confirmed' }],
      factor: 9,
      sampleCount: 999,
      history: [{ actualMinutes: 999 }],
    },
  })
  assert.equal(created.statusCode, 201, JSON.stringify(created.body))
  assert.equal(created.body.usePersonalized, true)
  assert.equal(created.body.estimates[0].estimateMin, 140)
  assert.equal(created.body.estimates[0].baseEstimateMin, 100)
  assert.equal(created.body.estimates[0].sampleCount, 3)
  assert.equal(created.body.estimates[0].factor, 1.4)
  assert.equal(created.body.estimates[0].estimateSource, 'personalized')
  assert.equal(owners.length, 2, '每个请求按当前 owner 只批量读取一次历史')
  assert.equal(owners[0], owners[1])
  assert.ok(owners[0])

  const invalid = await invoke('GET', '/api/estimates?week=not-a-date', { headers })
  assert.equal(invalid.statusCode, 400)
  assert.equal(invalid.body.code, 'VALIDATION_ERROR')
})

test('路由：历史查询失败时仍可预览并用规则值生成排期', async t => {
  const { app, invoke } = createHarness()
  t.after(() => app.close())
  app.get('/api/assignments', async (request, reply) => {
    request.params = request.params ?? {}
    return reply.send({
      assignments: [{
        id: 'a-fallback', course: '软件工程', title: '实验报告', dueAt: '2027-02-12T23:59',
        deliverable: '实验报告', constraints: '', status: 'confirmed',
      }],
    })
  })
  await scheduleRoutes(app, {
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    listCompletedTasks: async () => {
      throw new Error('history database offline')
    },
  })
  const headers = { cookie: 'sid=frank' }
  const preview = await invoke('GET', '/api/estimates?week=2027-02-08', { headers })
  assert.equal(preview.statusCode, 200, JSON.stringify(preview.body))
  assert.equal(preview.body.historyUnavailable, true)
  assert.ok(preview.body.estimates.length >= 1)
  assert.ok(preview.body.estimates.every(item => item.estimateSource === 'rules'))
  assert.ok(preview.body.estimates.every(item => item.fallbackReason === 'history_unavailable'))

  const created = await invoke('POST', '/api/schedules', {
    headers,
    body: {
      week: '2027-02-08',
      usePersonalized: true,
      availability: [{ start: '2027-02-08T09:00', end: '2027-02-08T18:00', confidence: 'confirmed' }],
    },
  })
  assert.equal(created.statusCode, 201, JSON.stringify(created.body))
  assert.ok(created.body.estimates.length >= 1)
  assert.ok(created.body.estimates.every(item => item.estimateSource === 'rules'))
  assert.ok(created.body.estimates.every(item => item.fallbackReason === 'history_unavailable'))
  assert.ok(created.body.estimates.every(item => item.estimateMin === item.baseEstimateMin))
})

test('路由回归：跨三周漏排——跨周扣减前总需求不同的旧草稿必须失效并在重排后由第三周接手', async t => {
  const { app, invoke } = createHarness()
  t.after(() => app.close())
  const assignment = {
    id: 'a-cross-week', course: '交互设计', title: '跨周课程设计', dueAt: '2027-02-27T23:59:00',
    deliverable: '原型', constraints: '', status: 'confirmed',
  }
  const history = [120, 150, 140].map((actualMinutes, index) => ({
    assignmentId: `cross-old-${index}`, taskId: `cross-old-task-${index}`, course: '交互设计',
    baseEstimateMin: 100, actualMinutes, completedAt: `2027-02-0${index + 1}T11:00:00.000Z`,
  }))
  await scheduleRoutes(app, {
    now: () => new Date('2027-02-08T00:00:00.000Z'),
    listAssignments: async () => [assignment],
    listCompletedTasks: async () => history,
  })
  const headers = { cookie: 'sid=grace' }
  const preferences = { bufferRatio: 0, minChunk: 15, maxChunk: 120 }

  const first = await invoke('POST', '/api/schedules', {
    headers,
    body: {
      week: '2027-02-08',
      availability: [{ start: '2027-02-08T09:00', end: '2027-02-08T10:00', confidence: 'confirmed' }],
      preferences,
    },
  })
  assert.equal(first.statusCode, 201, JSON.stringify(first.body))
  assert.equal(first.body.estimates[0].estimateMin, 100)
  assert.equal(first.body.estimates[0].baseEstimateMin, 100)
  assert.equal(first.body.summary.scheduledMinutes, 60)
  assert.equal(first.body.summary.unscheduledMinutes, 40)

  const second = await invoke('POST', '/api/schedules', {
    headers,
    body: {
      week: '2027-02-15',
      usePersonalized: true,
      availability: [{ start: '2027-02-15T09:00', end: '2027-02-15T09:40', confidence: 'confirmed' }],
      preferences,
    },
  })
  assert.equal(second.statusCode, 201, JSON.stringify(second.body))
  assert.equal(second.body.estimates[0].estimateMin, 140)
  assert.equal(second.body.estimates[0].baseEstimateMin, 100)
  assert.equal(second.body.estimates[0].estimateSource, 'personalized')
  assert.equal(second.body.summary.scheduledMinutes, 40)
  assert.equal(second.body.summary.unscheduledMinutes, 100)

  const acceptedSecond = await invoke('POST', `/api/schedules/${second.body.id}/accept`, {
    headers, body: { version: second.body.version },
  })
  assert.equal(acceptedSecond.statusCode, 200, JSON.stringify(acceptedSecond.body))

  // 两份草稿的本周 remainingMin 恰好都是 100，但扣减前的 initialMin 是 100 vs 140。
  const view = await invoke('GET', '/api/schedules?week=2027-02-08', { headers })
  assert.equal(view.statusCode, 200, JSON.stringify(view.body))
  assert.equal(view.body.stale, true)
  const staleAccept = await invoke('POST', `/api/schedules/${first.body.id}/accept`, {
    headers, body: { version: first.body.version },
  })
  assert.equal(staleAccept.statusCode, 409, JSON.stringify(staleAccept.body))
  assert.equal(staleAccept.body.code, 'STALE_ASSIGNMENTS')

  // 普通全周重排会继承已生效的 140 分钟快照，不再使用旧周的 100 分钟草稿。
  const replanned = await invoke('PATCH', `/api/schedules/${first.body.id}`, {
    headers, body: { version: first.body.version, replan: true },
  })
  assert.equal(replanned.statusCode, 200, JSON.stringify(replanned.body))
  assert.equal(replanned.body.estimates[0].estimateMin, 140)
  assert.equal(replanned.body.estimates[0].baseEstimateMin, 100)
  assert.equal(replanned.body.estimates[0].sampleCount, 3)
  assert.equal(replanned.body.summary.scheduledMinutes, 60)
  assert.equal(replanned.body.summary.unscheduledMinutes, 40)
  const acceptedFirst = await invoke('POST', `/api/schedules/${first.body.id}/accept`, {
    headers, body: { version: replanned.body.version },
  })
  assert.equal(acceptedFirst.statusCode, 200, JSON.stringify(acceptedFirst.body))

  // 第一周 60 + 第二周 40 后，第三周必须还能接手剩余的 40 分钟。
  const third = await invoke('POST', '/api/schedules', {
    headers,
    body: {
      week: '2027-02-22',
      availability: [{ start: '2027-02-22T09:00', end: '2027-02-22T09:40', confidence: 'confirmed' }],
      preferences,
    },
  })
  assert.equal(third.statusCode, 201, JSON.stringify(third.body))
  assert.equal(third.body.estimates[0].estimateMin, 140)
  assert.equal(third.body.summary.scheduledMinutes, 40)
  assert.equal(third.body.summary.unscheduledMinutes, 0)
  assert.equal(third.body.items.reduce((sum, item) => sum + item.minutes, 0), 40)
})
