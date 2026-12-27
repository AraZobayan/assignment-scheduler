import { canonicalReminderDedupeKey } from './rule.js'

export const REMINDER_DEDUPE_MIGRATION = '2026-12-27-reminder-canonical-dedupe'
export const REMINDER_TIMING_MIGRATION = '2026-12-27-reminder-split-retry-and-quiet'

const STATUS_PRIORITY = {
  DELIVERED: 50,
  FALLBACK_DELIVERED: 50,
  PENDING: 40,
  MUTED: 30,
  FAILED: 20,
}

function keeperScore(row, canonicalKey) {
  return (STATUS_PRIORITY[row.status] ?? 0) + (row.dedupe_key === canonicalKey ? 5 : 0)
}

/**
 * 升级迁移：把旧版本包含 scheduleId/scheduleVersion 的 dedupe_key 规范化为当前
 * 业务键。保留原 reminder.id，因此旧 Outbox 的 aggregate_id/event_key 和已存在
 * 的 BullMQ jobId 仍指向同一条业务提醒。
 *
 * 若旧版本已经造成同一业务键的重复行：优先保留已投递行（其次保留当前格式的
 * PENDING 行），其余 PENDING 行置 MUTED 并删除其尚未/已经转发的 Outbox；
 * 已经进入 BullMQ 的旧任务在 Worker 查不到 PENDING 行时只会 no-op。终态重复行
 * 保留作历史，如有键冲突则改为稳定的 superseded:<id> 键。整个迁移与迁移记录在
 * 同一事务提交，重复启动不会重复执行。
 */
async function runDedupeMigration(database) {
  return database.transaction(async tx => {
    const claimed = await tx.query(
      `INSERT INTO schema_migrations (name)
       VALUES ($1)
       ON CONFLICT (name) DO NOTHING
       RETURNING name`,
      [REMINDER_DEDUPE_MIGRATION],
    )
    if (claimed.rows.length === 0) {
      return { applied: false, scanned: 0, changed: 0, muted: 0, duplicateGroups: 0 }
    }

    const { rows } = await tx.query(
      `SELECT * FROM reminders ORDER BY created_at, id FOR UPDATE`,
    )
    const groups = new Map()
    for (const row of rows) {
      const canonicalKey = canonicalReminderDedupeKey(row)
      if (!canonicalKey) continue
      if (!groups.has(canonicalKey)) groups.set(canonicalKey, [])
      groups.get(canonicalKey).push(row)
    }

    const summary = {
      applied: true,
      scanned: rows.length,
      changed: 0,
      muted: 0,
      duplicateGroups: 0,
    }
    for (const [canonicalKey, group] of groups) {
      let keeper = group[0]
      let bestScore = keeperScore(keeper, canonicalKey)
      for (const row of group.slice(1)) {
        const score = keeperScore(row, canonicalKey)
        if (score > bestScore) {
          keeper = row
          bestScore = score
        }
      }
      if (group.length > 1) summary.duplicateGroups += 1

      for (const row of group) {
        if (row.id === keeper.id) continue
        const keyCollision = row.dedupe_key === canonicalKey
        if (row.status === 'PENDING') {
          const replacementKey = keyCollision ? `superseded:${row.id}` : row.dedupe_key
          await tx.query(
            `UPDATE reminders
             SET dedupe_key = $2, status = 'MUTED', next_attempt_at = NULL,
                 lease_until = NULL, updated_at = now()
             WHERE id = $1`,
            [row.id, replacementKey],
          )
          await tx.query(
            `DELETE FROM outbox WHERE aggregate_type = 'reminder' AND aggregate_id = $1`,
            [row.id],
          )
          summary.muted += 1
          if (keyCollision) summary.changed += 1
        } else if (keyCollision) {
          // 唯一约束下同一业务键最多只能有一条保留 canonical key；其余终态历史行
          // 改用稳定且唯一的归档键，保留审计与投递日志。
          await tx.query(
            `UPDATE reminders
             SET dedupe_key = $2, updated_at = now()
             WHERE id = $1`,
            [row.id, `superseded:${row.id}`],
          )
          summary.changed += 1
        }
      }

      if (keeper.dedupe_key !== canonicalKey) {
        await tx.query(
          `UPDATE reminders SET dedupe_key = $2, updated_at = now() WHERE id = $1`,
          [keeper.id, canonicalKey],
        )
        summary.changed += 1
      }
    }
    return summary
  })
}

async function runTimingMigration(database) {
  return database.transaction(async tx => {
    const claimed = await tx.query(
      `INSERT INTO schema_migrations (name)
       VALUES ($1)
       ON CONFLICT (name) DO NOTHING
       RETURNING name`,
      [REMINDER_TIMING_MIGRATION],
    )
    if (claimed.rows.length === 0) return { applied: false, changed: 0 }

    // 旧数据只有 next_attempt_at：有失败记录的行把它视作失败重试时间；从未尝试
    // 且 next 晚于原定触发的行视为旧版免打扰延期。新字段从此可以独立计算。
    const retries = await tx.query(
      `UPDATE reminders SET retry_at = next_attempt_at
       WHERE status = 'PENDING' AND attempts > 0
         AND retry_at IS NULL AND quiet_until IS NULL AND next_attempt_at IS NOT NULL
       RETURNING id`,
    )
    const deferred = await tx.query(
      `UPDATE reminders SET quiet_until = next_attempt_at
       WHERE status = 'PENDING' AND attempts = 0 AND retry_at IS NULL AND quiet_until IS NULL
         AND next_attempt_at IS NOT NULL AND next_attempt_at > trigger_at
       RETURNING id`,
    )
    return { applied: true, changed: retries.rows.length + deferred.rows.length }
  })
}

export async function runReminderMigrations(database) {
  const dedupe = await runDedupeMigration(database)
  const timing = await runTimingMigration(database)
  return {
    ...dedupe,
    applied: dedupe.applied || timing.applied,
    scanned: dedupe.scanned ?? 0,
    changed: (dedupe.changed ?? 0) + timing.changed,
    muted: dedupe.muted ?? 0,
    duplicateGroups: dedupe.duplicateGroups ?? 0,
    timing,
  }
}
