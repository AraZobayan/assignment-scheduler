import { mkdir } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'

export async function openStore({ databaseUrl, directory }) {
  let db
  if (databaseUrl) {
    db = new pg.Pool({ connectionString: databaseUrl })
  } else {
    if (directory) await mkdir(directory, { recursive: true })
    db = new PGlite(directory)
  }
  const close = () => databaseUrl ? db.end() : db.close()
  const schema = `
    CREATE TABLE IF NOT EXISTS import_sessions (
      id uuid PRIMARY KEY, owner_id uuid NOT NULL, source text NOT NULL,
      candidates jsonb NOT NULL, confirmed boolean NOT NULL DEFAULT false,
      expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days'
    );
    CREATE TABLE IF NOT EXISTS assignments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL,
      session_id uuid UNIQUE NOT NULL, source text NOT NULL,
      course text NOT NULL, title text NOT NULL, due_at timestamptz NOT NULL,
      deliverable text NOT NULL, constraints text NOT NULL,
      parsed_fields jsonb NOT NULL, corrections jsonb NOT NULL,
      status text NOT NULL DEFAULT 'confirmed', created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS assignment_owner_due ON assignments(owner_id, due_at);
  `
  try {
    if (databaseUrl) await db.query(schema)
    else await db.exec(schema)
  } catch (error) {
    await close()
    throw error
  }
  const cleanup = () => db.query('DELETE FROM import_sessions WHERE expires_at <= now()')
  await cleanup()
  const timer = setInterval(() => cleanup().catch(() => console.error('Import cleanup failed')), 3600000)
  timer.unref()
  const projection = `id, source, course, title, due_at AS "dueAt", deliverable, constraints,
      parsed_fields AS "parsedFields", corrections, status`
  return {
    async close() {
      clearInterval(timer)
      await close()
    },
    async create(owner, source, candidates) {
      const { rows } = await db.query(`INSERT INTO import_sessions (id, owner_id, source, candidates)
        VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id AS "sessionId", expires_at AS "expiresAt"`,
      [owner, source, JSON.stringify(candidates)])
      return rows[0]
    },
    async cancel(owner, id) {
      const { rows } = await db.query(`DELETE FROM import_sessions
        WHERE owner_id=$1 AND id=$2 AND NOT confirmed RETURNING id`, [owner, id])
      return rows.length > 0
    },
    async list(owner) {
      const { rows } = await db.query(`SELECT ${projection} FROM assignments
        WHERE owner_id=$1 ORDER BY due_at, id`, [owner])
      return rows
    },
    async confirm(owner, id, fields) {
      const { rows: sessions } = await db.query(`SELECT candidates FROM import_sessions
        WHERE owner_id=$1 AND id=$2 AND expires_at > now()`, [owner, id])
      if (!sessions.length) return null
      const { method, fields: original } = sessions[0].candidates
      const parsed = {}
      const corrections = {}
      for (const [name, value] of Object.entries(fields)) {
        const candidate = original[name]
        const changed = candidate?.value !== value
        parsed[name] = { ...candidate, value, origin: changed ? 'manual' : method }
        if (changed && candidate) corrections[name] = { before: candidate.value, after: value }
      }

      // The conditional update serializes confirmation and cancellation. Both writes roll back together.
      const { rows } = await db.query(`
        WITH claimed AS (
          UPDATE import_sessions SET confirmed=true
          WHERE owner_id=$1 AND id=$2 AND NOT confirmed AND expires_at > now()
          RETURNING source
        )
        INSERT INTO assignments (owner_id, session_id, source, course, title, due_at,
          deliverable, constraints, parsed_fields, corrections)
        SELECT $1, $2, source, $3, $4, $5, $6, $7, $8, $9 FROM claimed
        RETURNING ${projection}`, [owner, id, fields.course, fields.title, fields.deadline_at + ':00+08:00',
        fields.deliverable, fields.constraints, JSON.stringify(parsed), JSON.stringify(corrections)])
      if (rows.length) return { assignment: rows[0], created: true }
      const prior = await db.query(`SELECT ${projection} FROM assignments WHERE owner_id=$1 AND session_id=$2`, [owner, id])
      if (!prior.rows.length) return null
      const assignment = prior.rows[0]
      const same = Object.entries(fields).every(([name, value]) => assignment.parsedFields[name].value === value)
      return same ? { assignment, created: false } : { conflict: true }
    },
  }
}
