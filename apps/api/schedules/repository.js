import { randomUUID } from 'node:crypto'
import { isUuid } from '../identity.js'
import { getTimetable } from './timetable.js'
import { ScheduleError } from './scheduler.js'
import {
  getTaskProgressVersion,
  lockTaskProgressVersion as lockTaskVersionRow,
} from '../progress/state.js'

export const SCHEDULE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS timetables (
    owner_id uuid PRIMARY KEY,
    profile jsonb,
    version integer NOT NULL DEFAULT 0
  );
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
`

function iso(value) {
  if (value == null) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

export function rowToRecord(row) {
  if (!row) return null
  return {
    id: row.id,
    owner: row.owner_id,
    week: row.week,
    status: row.status,
    version: row.version,
    progressVersion: row.progress_version ?? 0,
    input: row.input,
    current: row.current,
    history: row.history,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    acceptedAt: iso(row.accepted_at),
  }
}

function recordValues(record) {
  return [
    record.id,
    record.owner,
    record.week,
    record.status,
    record.version,
    Number.isInteger(record.progressVersion) ? record.progressVersion : 0,
    JSON.stringify(record.input),
    JSON.stringify(record.current),
    JSON.stringify(record.history),
    record.createdAt,
    record.updatedAt,
    record.acceptedAt,
  ]
}

export class PgScheduleRepository {
  constructor(database) {
    this.database = database
  }

  get db() {
    return this.database.raw
  }

  async get(id) {
    if (!isUuid(id)) return null
    const { rows } = await this.database.query('SELECT * FROM schedules WHERE id = $1', [id])
    return rowToRecord(rows[0])
  }

  async findByOwnerWeek(owner, week) {
    if (!isUuid(owner)) return null
    const { rows } = await this.database.query(
      'SELECT * FROM schedules WHERE owner_id = $1 AND week = $2',
      [owner, week],
    )
    return rowToRecord(rows[0])
  }

  async otherActive(owner, week, tx = this.database) {
    const { rows } = await tx.query(
      `SELECT input->'tasks' AS tasks, current->'items' AS items FROM schedules
       WHERE owner_id=$1 AND week<>$2 AND status='ACTIVE' ORDER BY week`, [owner, week])
    return rows
  }

  async taskProgressVersion(owner, assignmentId, taskId, tx = this.database) {
    return getTaskProgressVersion(this.database, owner, assignmentId, taskId, tx)
  }

  async lockTaskProgressVersion(owner, assignmentId, taskId, tx = this.database) {
    return lockTaskVersionRow(this.database, owner, assignmentId, taskId, tx)
  }

  /**
   * 只创建，不覆盖。并发创建同一 owner/week 时由唯一约束裁决，返回 false 交给
   * 服务层转换为 SCHEDULE_EXISTS，而不是静默更新另一条排期。
   */
  async create(record) {
    const { rows } = await this.database.query(
      `INSERT INTO schedules (id, owner_id, week, status, version, progress_version, input, current, history,
         created_at, updated_at, accepted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      recordValues(record),
    )
    return rows.length === 1
  }

  /**
   * 数据库层乐观锁：只有仍为 DRAFT 且版本等于读取时版本，才允许写入新版本。
   * 接受请求先提交时 UPDATE 0 行，绝不能把刚生效的 ACTIVE 覆盖回 DRAFT。
   */
  async save(record, { expectedVersion, expectedStatus = 'DRAFT' } = {}) {
    if (!Number.isInteger(expectedVersion)) {
      throw new TypeError('save 必须提供读取时的 expectedVersion')
    }
    const { rows } = await this.database.query(
      `UPDATE schedules
       SET status = $1, version = $2, input = $3, current = $4, history = $5,
           updated_at = $6, accepted_at = $7
       WHERE id = $8 AND owner_id = $9 AND status = $10 AND version = $11
       RETURNING *`,
      [
        record.status,
        record.version,
        JSON.stringify(record.input),
        JSON.stringify(record.current),
        JSON.stringify(record.history),
        record.updatedAt,
        record.acceptedAt,
        record.id,
        record.owner,
        expectedStatus,
        expectedVersion,
      ],
    )
    return rowToRecord(rows[0])
  }

  /**
   * 按学习反馈后的剩余工时重排已生效排期。进度版本也必须匹配，避免反馈提交后
   * 仍用旧预览覆盖掉新的学习结果。
   */
  async recover(record, { expectedVersion, expectedProgressVersion } = {}) {
    if (!Number.isInteger(expectedVersion) || !Number.isInteger(expectedProgressVersion)) {
      throw new TypeError('recover 必须提供 expectedVersion 和 expectedProgressVersion')
    }
    const { rows } = await this.database.query(
      `UPDATE schedules
       SET version = $2, input = $3, current = $4, history = $5, updated_at = $6
       WHERE id = $1 AND owner_id = $7 AND status = 'ACTIVE'
         AND version = $8 AND progress_version = $9
       RETURNING *`,
      [
        record.id,
        record.version,
        JSON.stringify(record.input),
        JSON.stringify(record.current),
        JSON.stringify(record.history),
        record.updatedAt,
        record.owner,
        expectedVersion,
        expectedProgressVersion,
      ],
    )
    return rowToRecord(rows[0])
  }

  /**
   * 接受草稿与写 Outbox 在同一事务提交。PGlite 必须使用它的 transaction() 互斥
   * 接口；PostgreSQL 则使用单独连接上的 BEGIN/COMMIT。条件 UPDATE 是并发裁决点：
   * 同版本只有一个请求能把 DRAFT 改为 ACTIVE。
   */
  async acceptWithOutbox(record, eventPayload, { validate, supplement = false, expectedProgressVersion } = {}) {
    return this.database.transaction(async tx => {
      // 先锁排期行，再执行 validate 中的周工作量/任务反馈版本检查。学习反馈
      // 同样先锁该排期再累加任务版本，固定加锁顺序可避免确认旧预览与并发反馈
      // 互相遗漏，也防止旧重排覆盖新学习结果。
      const locked = await tx.query(
        'SELECT id FROM schedules WHERE id=$1 AND owner_id=$2 FOR UPDATE',
        [record.id, record.owner],
      )
      if (locked.rows.length === 0) return { applied: false }
      const profile = await getTimetable(tx, record.owner, true)
      if (profile.version !== (record.input.timetableVersion ?? 0)) {
        throw new ScheduleError('STALE_TIMETABLE', '课表已变更，请先重新排期再接受。', 409)
      }
      await validate?.(tx)
      const progressGuard = Number.isInteger(expectedProgressVersion)
      const updated = supplement ? await tx.query(
        `UPDATE schedules SET version=$3, input=$4, current=$5, history=$6,
           updated_at=$7, accepted_at=$7
         WHERE id=$1 AND owner_id=$2 AND status='ACTIVE' AND version=$8
           AND ($9::integer IS NULL OR progress_version=$9) RETURNING *`,
        [record.id, record.owner, record.version, JSON.stringify(record.input),
          JSON.stringify(record.current), JSON.stringify(record.history), record.acceptedAt, record.version - 1,
          progressGuard ? expectedProgressVersion : null],
      ) : await tx.query(
        `UPDATE schedules
         SET status = $2, updated_at = $3, accepted_at = $4
         WHERE id = $1 AND owner_id = $6 AND status = 'DRAFT' AND version = $5
         RETURNING *`,
        [
          record.id,
          record.status,
          record.updatedAt,
          record.acceptedAt,
          record.version,
          record.owner,
        ],
      )
      if (updated.rows.length === 0) return { applied: false }

      const eventId = randomUUID()
      const eventKey = `schedule.accepted:${record.id}:${record.version}`
      const inserted = await tx.query(
        `INSERT INTO outbox
           (id, event_key, aggregate_type, aggregate_id, event_type, payload, available_at, created_at)
         VALUES ($1, $2, 'schedule', $3, 'schedule.accepted', $4, $5, $5)
         ON CONFLICT (event_key) DO NOTHING
         RETURNING id`,
        [eventId, eventKey, record.id, JSON.stringify(eventPayload), record.acceptedAt],
      )
      if (inserted.rows.length !== 1) {
        // 状态更新成功却缺少唯一事件说明数据已损坏；抛错使状态更新一并回滚。
        throw new Error(`schedule.accepted 事件已存在：${eventKey}`)
      }
      return { applied: true, record: rowToRecord(updated.rows[0]), eventId }
    })
  }
}
