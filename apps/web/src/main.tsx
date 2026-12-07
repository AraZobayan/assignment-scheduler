import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'

function App() {
  const [status, setStatus] = useState('正在连接 API…')
  useEffect(() => {
    fetch('/api/health')
      .then(async response => {
        if (!response.ok || (await response.json()).status !== 'ok') throw new Error()
        setStatus('API 已连接')
      })
      .catch(() => setStatus('无法连接 API，请检查本地服务是否已启动。'))
  }, [])
  return <main><h1>智能作业排期与提醒助手</h1><p role="status">{status}</p></main>
}

createRoot(document.getElementById('root')!).render(<App />)
