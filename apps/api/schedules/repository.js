import { mkdir } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'

const schema = `
  CREATE TABLE IF NOT EXISTS schedules (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    week text NOT NULL,
    status text NOT NULL DEFAULT 'DRAFT',
    version integer NOT NULL DEFAULT 1,
    input jsonb NOT NULL,
    current jsonb NOT NULL,
    history jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    accepted_at timestamptz,
    UNIQUE (owner_id, week)
  );
  CREATE INDEX IF NOT EXISTS schedule_owner_week ON schedules(owner_id, week);
  CREATE TABLE IF NOT EXISTS outbox (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    aggregate_id uuid NOT NULL,
    event_type text NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    dispatched_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(created_at) WHERE dispatched_at IS NULL;
`

export async function openScheduleStore({ databaseUrl, directory } = {}) {
  let db
  if (databaseUrl) {
    db = new pg.Pool({ connectionString: databaseUrl })
  } else {
    if (directory) await mkdir(directory, { recursive: true })
    db = new PGlite(directory)
  }
  const close = () => (databaseUrl ? db.end() : db.close())
  try {
    if (databaseUrl) await db.query(schema)
    else await db.exec(schema)
  } catch (error) {
    await close()
    throw error
  }
  return { db, close, databaseUrl }
}

function rowToRecord(row) {
  if (!row) return null
  return {
    id: row.id,
    owner: row.owner_id,
    week: row.week,
    status: row.status,
    version: row.version,
    input: row.input,
    current: row.current,
    history: row.history,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    acceptedAt: row.accepted_at
      ? row.accepted_at instanceof Date
        ? row.accepted_at.toISOString()
        : row.accepted_at
      : null,
  }
}

/**
 * 持久化仓库：接口与 MemoryScheduleRepository 对齐（get / findByOwnerWeek / save），
 * 额外提供 acceptWithOutbox，把“接受草稿”和“写 Outbox 事件”放在同一事务里。
 */
export class PgScheduleRepository {
  constructor(store) {
    this.store = store
  }

  get db() {
    return this.store.db
  }

  async get(id) {
    const { rows } = await this.db.query('SELECT * FROM schedules WHERE id = $1', [id])
    return rowToRecord(rows[0])
  }

  async findByOwnerWeek(owner, week) {
    const { rows } = await this.db.query(
      'SELECT * FROM schedules WHERE owner_id = $1 AND week = $2',
      [owner, week],
    )
    return rowToRecord(rows[0])
  }

  async save(record) {
    await this.db.query(
      `INSERT INTO schedules (id, owner_id, week, status, version, input, current, history,
         created_at, updated_at, accepted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         version = EXCLUDED.version,
         input = EXCLUDED.input,
         current = EXCLUDED.current,
         history = EXCLUDED.history,
         updated_at = EXCLUDED.updated_at,
         accepted_at = EXCLUDED.accepted_at`,
      [
        record.id,
        record.owner,
        record.week,
        record.status,
        record.version,
        JSON.stringify(record.input),
        JSON.stringify(record.current),
        JSON.stringify(record.history),
        record.createdAt,
        record.updatedAt,
        record.acceptedAt,
      ],
    )
    return record
  }

  /**
   * 接受草稿 + 写 outbox 事件，同一事务。
   * eventPayload 由 service 组装，含 scheduleId/owner/week/version/acceptedAt/items。
   */
  async acceptWithOutbox(record, eventPayload) {
    const client = this.store.databaseUrl ? await this.db.connect() : this.db
    const run = async (sql, params) => {
      if (typeof client.query === 'function') return client.query(sql, params)
      throw new Error('Database client does not support query')
    }
    try {
      await run('BEGIN', [])
      await run(
        `UPDATE schedules SET status = $1, version = $2, updated_at = $3, accepted_at = $4
         WHERE id = $5`,
        [record.status, record.version, record.updatedAt, record.acceptedAt, record.id],
      )
      await run(
        `INSERT INTO outbox (aggregate_id, event_type, payload)
         VALUES ($1, $2, $3)`,
        [record.id, 'schedule.accepted', JSON.stringify(eventPayload)],
      )
      await run('COMMIT', [])
    } catch (error) {
      try {
        await run('ROLLBACK', [])
      } catch {
        // ignore rollback failure
      }
      throw error
    } finally {
      if (this.store.databaseUrl && typeof client.release === 'function') client.release()
    }
    return record
  }
}
