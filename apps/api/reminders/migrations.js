import { canonicalReminderDedupeKey, deferForQuietHours } from './rule.js'
import { ReminderService } from './service.js'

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

export const REMINDER_POLICY_MIGRATION = 'reminder-recover-retired-and-quiet-v1'

// 单独认领，兼容已经执行过 split-retry-and-quiet 的数据库。
async function recoverLegacyPolicy(database) {
  return database.transaction(async tx => {
    const claimed = await tx.query(
      `INSERT INTO schema_migrations (name) VALUES ($1)
       ON CONFLICT (name) DO NOTHING RETURNING name`,
      [REMINDER_POLICY_MIGRATION],
    )
    if (!claimed.rows.length) return { applied: false, changed: 0 }

    // 旧版主动静音保留 Outbox，规则停用会删除它。跳过去重归档、同一实例
    // 的重复行和缺少设置变更证据的行，避免恢复主动静音或重复投递。
    const retired = await tx.query(
      `SELECT r.* FROM reminders r JOIN reminder_settings s ON s.owner_id = r.owner_id
       WHERE r.status = 'MUTED' AND s.version > 1 AND r.next_attempt_at IS NULL
         AND r.delivered_at IS NULL AND r.lease_until IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM outbox o WHERE o.aggregate_type = 'reminder' AND o.aggregate_id = r.id
         )
         AND NOT EXISTS (
           SELECT 1 FROM reminders d WHERE d.id <> r.id AND d.owner_id = r.owner_id
             AND d.kind = r.kind AND d.reference_at = r.reference_at AND d.lead_minutes = r.lead_minutes
             AND ((r.kind = 'deadline' AND d.assignment_id = r.assignment_id)
               OR (r.kind = 'task_start' AND d.item_id = r.item_id AND d.task_id = r.task_id))
         )
       ORDER BY r.owner_id FOR UPDATE OF r`,
    )
    const owners = new Set()
    let changed = 0
    for (const row of retired.rows) {
      if (canonicalReminderDedupeKey(row) !== row.dedupe_key) continue
      await tx.query("UPDATE reminders SET status = 'SUPERSEDED' WHERE id = $1", [row.id])
      owners.add(row.owner_id)
      changed++
    }

    // 旧版只有一个延期时间。只有上一次失败之后确实再次进入了免打扰，
    // 且延期时间与窗口结束完全吻合，才认定退避已到期。其余情况保留原退避。
    const deferred = await tx.query(
      `SELECT r.id, r.updated_at, r.next_attempt_at, s.settings
       FROM reminders r JOIN reminder_settings s ON s.owner_id = r.owner_id
       WHERE r.status = 'PENDING' AND r.attempts > 0 AND r.quiet_until IS NULL
         AND r.retry_at = r.next_attempt_at AND r.next_attempt_at > r.updated_at
         AND r.lease_until IS NULL
         AND (SELECT MAX(d.attempted_at) FROM reminder_deliveries d
              WHERE d.reminder_id = r.id AND d.outcome = 'retryable_failure') < r.updated_at
       FOR UPDATE OF r`,
    )
    for (const row of deferred.rows) {
      const end = deferForQuietHours(row.updated_at, row.settings.quietHours)
      if (end.getTime() !== new Date(row.next_attempt_at).getTime()) continue
      await tx.query(
        'UPDATE reminders SET quiet_until = next_attempt_at, retry_at = updated_at WHERE id = $1',
        [row.id],
      )
      changed++
    }

    // 若升级前已重新启用该规则，立即复用原 ID 并恢复 Outbox，无需再改一次设置。
    const service = new ReminderService({ database })
    const now = new Date()
    for (const owner of owners) {
      const { settings } = await service.ensureSettings(tx, owner, now.toISOString())
      await service.reconcileForSettings(tx, owner, settings, now)
    }
    return { applied: true, changed }
  })
}

export async function runReminderMigrations(database) {
  const dedupe = await runDedupeMigration(database)
  const timing = await runTimingMigration(database)
  const policy = await recoverLegacyPolicy(database)
  return {
    ...dedupe,
    applied: dedupe.applied || timing.applied || policy.applied,
    scanned: dedupe.scanned ?? 0,
    changed: (dedupe.changed ?? 0) + timing.changed + policy.changed,
    muted: dedupe.muted ?? 0,
    duplicateGroups: dedupe.duplicateGroups ?? 0,
    timing,
    policy,
  }
}
