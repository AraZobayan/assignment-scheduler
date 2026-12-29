export const IMPORT_SCHEMA = `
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

export async function createImportStore(database) {
  const cleanup = () => database.query('DELETE FROM import_sessions WHERE expires_at <= now()')
  await cleanup()
  const timer = setInterval(() => cleanup().catch(() => console.error('Import cleanup failed')), 3600000)
  timer.unref()
  const projection = `id, source, course, title, due_at AS "dueAt", deliverable, constraints,
      parsed_fields AS "parsedFields", corrections, status`
  return {
    close() {
      clearInterval(timer)
    },
    async create(owner, source, candidates) {
      const { rows } = await database.query(`INSERT INTO import_sessions (id, owner_id, source, candidates)
        VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id AS "sessionId", expires_at AS "expiresAt"`,
      [owner, source, JSON.stringify(candidates)])
      return rows[0]
    },
    async cancel(owner, id) {
      const { rows } = await database.query(`DELETE FROM import_sessions
        WHERE owner_id=$1 AND id=$2 AND NOT confirmed RETURNING id`, [owner, id])
      return rows.length > 0
    },
    async list(owner) {
      const { rows } = await database.query(`SELECT ${projection} FROM assignments
        WHERE owner_id=$1 ORDER BY due_at, id`, [owner])
      return rows
    },
    async listForPlanning(owner, tx = database) {
      const { rows } = await tx.query(`SELECT id, course, title, due_at AS "dueAt",
        deliverable, constraints, status FROM assignments
        WHERE owner_id=$1 AND status='confirmed' ORDER BY due_at, id`, [owner])
      return rows
    },
    async confirm(owner, id, fields) {
      const { rows: sessions } = await database.query(`SELECT candidates FROM import_sessions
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

      // 与接受计划共用用户课表行锁。若导入先提交，接受必须看到新增作业。
      const { rows } = await database.transaction(async tx => {
        await tx.query('INSERT INTO timetables(owner_id) VALUES($1) ON CONFLICT DO NOTHING', [owner])
        await tx.query('SELECT owner_id FROM timetables WHERE owner_id=$1 FOR UPDATE', [owner])
        return tx.query(`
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
      })
      if (rows.length) return { assignment: rows[0], created: true }
      const prior = await database.query(`SELECT ${projection} FROM assignments WHERE owner_id=$1 AND session_id=$2`, [owner, id])
      if (!prior.rows.length) return null
      const assignment = prior.rows[0]
      const same = Object.entries(fields).every(([name, value]) => assignment.parsedFields[name].value === value)
      return same ? { assignment, created: false } : { conflict: true }
    },
  }
}
