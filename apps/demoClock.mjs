import { AsyncLocalStorage } from 'node:async_hooks'

// 只在演示服务器注册，使用身份钩子已解析的 owner。每个请求固定自己的
// 时间，避免并发请求或嵌套 app.inject 读到其他浏览器的演示进度。
export function createDemoClock(sessions) {
  const requestTime = new AsyncLocalStorage()
  return {
    now: () => new Date(requestTime.getStore() ?? Date.now()),
    onRequest(req, _reply, done) {
      requestTime.run(sessions.get(req.owner)?.now, done)
    },
  }
}
