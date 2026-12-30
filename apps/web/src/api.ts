export type ApiError = Error & { status?: number; code?: string }

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch('/api/' + path, {
    method,
    ...(body !== undefined && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  if (res.status === 204) return undefined as T
  const data = await res.json().catch(() => null)
  if (!res.ok || !data) {
    const showMessage = res.status < 500 || data?.code === 'MAIL_FAILED' ||
      data?.code === 'ESTIMATE_HISTORY_UNAVAILABLE'
    const error = Error((showMessage && data?.message) || '服务暂时不可用，请稍后重试。') as ApiError
    error.status = res.status
    error.code = data?.code
    throw error
  }
  return data as T
}
