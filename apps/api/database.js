import { mkdir } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'
import { IMPORT_SCHEMA } from './imports/store.js'
import { SCHEDULE_SCHEMA } from './schedules/repository.js'
import { PROGRESS_SCHEMA } from './progress/schema.js'
import { OUTBOX_SCHEMA } from './outbox/schema.js'
import { REMINDER_SCHEMA } from './reminders/schema.js'
import { runReminderMigrations } from './reminders/migrations.js'

const schema = [IMPORT_SCHEMA, SCHEDULE_SCHEMA, PROGRESS_SCHEMA, OUTBOX_SCHEMA, REMINDER_SCHEMA].join('\n')

/**
 * 一个 API 进程只打开一个数据库适配器。PostgreSQL 使用连接池逐事务取连接；
 * PGlite 只有一个连接，事务必须走 db.transaction() 的互斥队列，不能手工交错
 * BEGIN/COMMIT。两种驱动在这里暴露相同的 query()/transaction()/close()。
 */
export async function openDatabase({ databaseUrl, directory } = {}) {
  let raw
  let dialect
  if (databaseUrl) {
    raw = new pg.Pool({ connectionString: databaseUrl })
    dialect = 'postgres'
  } else {
    if (directory) await mkdir(directory, { recursive: true })
    raw = new PGlite(directory)
    dialect = 'pglite'
  }

  let closed = false
  const closeRaw = async () => {
    if (closed) return
    closed = true
    await (dialect === 'postgres' ? raw.end() : raw.close())
  }

  try {
    if (dialect === 'postgres') await raw.query(schema)
    else await raw.exec(schema)
  } catch (error) {
    await closeRaw()
    throw error
  }

  const adapter = {
    raw,
    dialect,
    databaseUrl,
    query(sql, params) {
      return raw.query(sql, params)
    },
    async transaction(callback) {
      if (dialect === 'pglite') {
        // PGlite.transaction 使用内部互斥锁；并发接受只能串行进入同一事务。
        return raw.transaction(tx => callback(tx))
      }
      const client = await raw.connect()
      try {
        await client.query('BEGIN')
        const result = await callback(client)
        await client.query('COMMIT')
        return result
      } catch (error) {
        try {
          await client.query('ROLLBACK')
        } catch {
          // 保留原始异常，ROLLBACK 失败不覆盖业务错误。
        }
        throw error
      } finally {
        client.release()
      }
    },
    close: closeRaw,
  }
  try {
    // 数据库结构就绪后、任何请求/Worker 开始处理前完成幂等数据升级。
    await runReminderMigrations(adapter)
  } catch (error) {
    await closeRaw()
    throw error
  }
  return adapter
}
