export const statusText: Record<string, string> = {
  partial: '未完成',
  done: '已完成',
  skipped: '本次未做',
  unrecorded: '未反馈',
}

export function formatMinutes(value: number) {
  if (value < 60) return `${value} 分钟`
  const hours = Math.floor(value / 60)
  const minutes = value % 60
  return minutes ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`
}

export function formatBeijingTime(value: string) {
  return new Date(value).toLocaleTimeString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function formatBeijingDateTime(value: string | null) {
  if (!value) return '—'
  return new Date(value).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function formatBeijingDay(value: string) {
  return new Date(value).toLocaleDateString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
  })
}
