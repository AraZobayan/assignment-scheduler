import { createHash, randomUUID } from 'node:crypto'

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value)
}

function uuidFromText(value) {
  const hex = createHash('sha256').update(value).digest('hex').slice(0, 32)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * 根作用域的开发身份。imports 和 schedules 必须共用同一个 owner，否则同一个浏览器
 * 能导入作业却看不到自己的排期。
 */
export function registerOwnerIdentity(app, demo = false) {
  const name = demo ? 'scheduler_demo' : 'scheduler_owner'
  app.decorateRequest('owner', null)
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const cookie = request.headers?.cookie
    const ownerCookie = cookie?.split(/;\s*/).find(part => part.startsWith(name + '='))?.slice(name.length + 1)
    if (isUuid(ownerCookie)) {
      request.owner = ownerCookie
      return
    }
    request.owner = randomUUID()
    reply.header(
      'Set-Cookie',
      `${name}=${request.owner}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=31536000`,
    )
  })
}

/**
 * 路由包测试可直接调用时没有根作用域 hook；为任意 Cookie 生成稳定的 UUID，
 * 既保留 owner 隔离，又能安全写入 PostgreSQL 的 uuid 列。
 */
export function ownerFromRequest(request) {
  if (request.owner !== undefined && request.owner !== null && request.owner !== '') {
    return String(request.owner)
  }
  const cookie = request.headers?.cookie ?? ''
  const ownerCookie = cookie.match(/(?:^|;\s*)scheduler_owner=([^;]+)/)?.[1]
  if (isUuid(ownerCookie)) return ownerCookie
  return uuidFromText(`cookie:${cookie || 'anonymous'}`)
}
