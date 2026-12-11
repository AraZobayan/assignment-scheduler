import assert from 'node:assert/strict'
import test from 'node:test'
import { createApp } from './app.js'
import { createParser } from './imports/parser.js'

const text = '课程：软件工程\n作业名称：实验一\n截止：2027 年 2 月 12 日 下午3:30\n提交要求：源代码'
const fields = {
  course: '软件工程', title: '实验报告', deadline_at: '2027-02-12T15:30',
  deliverable: '源代码', constraints: '',
}

test('a draft is private and only one confirmation creates a schedulable assignment', async t => {
  const app = createApp()
  t.after(() => app.close())
  const start = await app.inject({ method: 'POST', url: '/api/imports', payload: { source: 'text', text } })
  assert.equal(start.statusCode, 200, start.body)
  const draft = start.json()
  assert.equal(draft.fields.deadline_at.value, fields.deadline_at)
  assert.equal(draft.fields.constraints, undefined)
  const headers = { cookie: start.headers['set-cookie'].split(';')[0] }
  const list = async () => (await app.inject({ url: '/api/assignments', headers })).json().assignments
  const request = {
    method: 'POST', url: '/api/imports/' + draft.sessionId + '/confirm', headers, payload: { fields },
  }
  assert.deepEqual(await list(), [])
  assert.equal((await app.inject({ ...request, headers: {} })).statusCode, 410)
  const invalid = { ...fields, deadline_at: '2027-02-29T15:30' }
  assert.equal((await app.inject({ ...request, payload: { fields: invalid } })).statusCode, 400)
  assert.deepEqual(await list(), [])
  const results = await Promise.all(Array.from({ length: 5 }, () => app.inject(request)))
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 200, 200, 200, 201])
  assert.equal(new Set(results.map(r => r.json().assignmentId)).size, 1)
  const altered = { ...fields, title: '又修改一次' }
  assert.equal((await app.inject({ ...request, payload: { fields: altered } })).statusCode, 409)
  const items = await list()
  assert.equal(items.length, 1)
  assert.equal(items[0].dueAt, '2027-02-12T07:30:00.000Z')
  assert.equal(items[0].parsedFields.course.origin, 'rules')
  assert.equal(items[0].parsedFields.title.origin, 'manual')
  assert.deepEqual(items[0].corrections.title, { before: '实验一', after: '实验报告' })
  assert.deepEqual((await app.inject('/api/assignments')).json().assignments, [])

  const manual = await app.inject({ method: 'POST', url: '/api/imports', headers, payload: { source: 'manual' } })
  const url = '/api/imports/' + manual.json().sessionId
  assert.equal((await app.inject({ method: 'DELETE', url, headers })).statusCode, 204)
  assert.equal((await app.inject({ ...request, url: url + '/confirm' })).statusCode, 410)
  assert.equal((await list()).length, 1)
})

test('model input is redacted and unsupported evidence triggers one retry and local fallback', async () => {
  const requests = []
  const parse = createParser({
    url: 'https://example.invalid', model: 'test',
    async request(url, options) {
      requests.push(options.body)
      const candidate = { title: { value: '虚构标题', confidence: 1, evidence: '文中不存在' } }
      return Response.json({ choices: [{ message: { content: JSON.stringify(candidate) } }] })
    },
  })
  const result = await parse('email', text + '\n姓名：李明 学号：1234567\n邮箱：abc@example.com', true)
  assert.equal(requests.length, 2)
  assert.doesNotMatch(requests.join(''), /李明|1234567|abc@example/)
  assert.equal(result.fallback, true)
  assert.equal(result.fields.title.value, '实验一')
  assert.equal((await parse('text', '2027-02-28 10:00 和 2027-03-01 09:00', false)).fields.deadline_at, undefined)
})

test('a partial grounded model result keeps its evidence and leaves missing fields blank', async () => {
  const fields = { title: { value: '实验一', confidence: 0.55, evidence: '作业名称：实验一' } }
  const parse = createParser({
    url: 'https://example.invalid', model: 'test',
    request: async () => Response.json({ choices: [{ message: { content: JSON.stringify(fields) } }] }),
  })
  assert.deepEqual(await parse('text', text, true), { method: 'ai', fields })
})
