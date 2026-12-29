import { randomUUID } from 'node:crypto'
import { ScheduleError, parseInstant } from '../schedules/scheduler.js'
import { PgScheduleRepository, rowToRecord } from '../schedules/repository.js'
import { PgProgressRepository, rowToProgress } from './repository.js'
import { buildProgressSummary } from './summary.js'
import { bumpTaskProgressVersion } from './state.js'

const STATUSES = new Set(['partial', 'done', 'skipped'])
const MAX_ACTUAL_MINUTES = 1440
const MAX_REMAINING_MINUTES = 480

function validation(message, field, extra = {}) {
  return new ScheduleError('VALIDATION_ERROR', message, 400, { field, ...extra })
}

function requireInteger(value, field, { min, max } = {}) {
  if (!Number.isInteger(value)) throw validation(`${field} 必须是整数`, field)
  if (min != null && value < min) throw validation(`${field} 不能小于 ${min}`, field)
  if (max != null && value > max) throw validation(`${field} 不能大于 ${max}`, field)
  return value
}

function validateFeedback(body) {
  const status = String(body?.status ?? '')
  if (!STATUSES.has(status)) {
    throw validation('status 只能是 partial、done 或 skipped', 'status')
  }
  const actualMinutes = requireInteger(body.actualMinutes, 'actualMinutes', {
    min: 0,
    max: MAX_ACTUAL_MINUTES,
  })
  const remainingMinutes = requireInteger(body.remainingMinutes, 'remainingMinutes', {
    min: 0,
    max: MAX_REMAINING_MINUTES,
  })
  if (status === 'skipped' && actualMinutes !== 0) {
    throw validation('本次未做时，实际投入必须为 0', 'actualMinutes')
  }
  if (status !== 'skipped' && actualMinutes <= 0) {
    throw validation('未完成或已完成时，本次实际投入必须大于 0', 'actualMinutes')
  }
  if (status === 'done' && remainingMinutes !== 0) {
    throw validation('标记已完成时，剩余工时必须为 0', 'remainingMinutes')
  }
  if (status !== 'done' && (remainingMinutes < 1 || remainingMinutes > MAX_REMAINING_MINUTES)) {
    throw validation(
      `未完成或本次未做时，剩余工时必须在 1–${MAX_REMAINING_MINUTES} 分钟之间`,
      'remainingMinutes',
    )
  }
  return { actualMinutes, remainingMinutes, status }
}

export function progressRowToView(row) {
  return rowToProgress(row)
}

export class ProgressService {
  constructor({
    database,
    scheduleRepository,
    now = () => new Date(),
    idFactory = () => randomUUID(),
  } = {}) {
    this.database = database
    this.scheduleRepository = scheduleRepository ?? new PgScheduleRepository(database)
    this.progressRepository = new PgProgressRepository(database)
    this.now = now
    this.idFactory = idFactory
  }

  clockNowMs(value) {
    const raw = value ?? (typeof this.now === 'function' ? this.now() : this.now)
    return parseInstant(raw ?? new Date(), 'now').getTime()
  }

  async load(owner, id) {
    const record = await this.scheduleRepository.get(id)
    if (!record || record.owner !== owner) {
      throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期', 404)
    }
    return record
  }

  async loadActive(owner, id) {
    const record = await this.load(owner, id)
    if (record.status !== 'ACTIVE') {
      throw new ScheduleError('SCHEDULE_NOT_ACTIVE', '只有已生效的排期才能记录学习反馈或按剩余工时重排', 409, {
        status: record.status,
      })
    }
    return record
  }

  requireScheduleVersion(record, provided) {
    if (provided !== record.version) {
      throw new ScheduleError('VERSION_CONFLICT', '排期已变化，请刷新后重试', 409, {
        currentVersion: record.version,
        providedVersion: provided,
      })
    }
  }

  requireProgressVersion(record, provided) {
    const current = record.progressVersion ?? 0
    if (provided !== current) {
      throw new ScheduleError('PROGRESS_CONFLICT', '学习进度已变化，请重新预览后再确认', 409, {
        currentProgressVersion: current,
        providedProgressVersion: provided,
      })
    }
  }

  async rowsIn(tx, owner, scheduleId) {
    const { rows } = await tx.query(
      `SELECT * FROM task_progress
       WHERE owner_id = $1 AND schedule_id = $2
       ORDER BY recorded_at, item_id`,
      [owner, scheduleId],
    )
    return rows.map(rowToProgress)
  }

  async rowsActiveIn(executor, owner) {
    const { rows } = await executor.query(
      `SELECT tp.* FROM task_progress tp
       JOIN schedules s ON s.id = tp.schedule_id
       WHERE tp.owner_id = $1 AND s.owner_id = $1 AND s.status = 'ACTIVE'
       ORDER BY tp.recorded_at, tp.item_id`,
      [owner],
    )
    return rows.map(rowToProgress)
  }

  async activeRecordsIn(executor, owner) {
    const { rows } = await executor.query(
      `SELECT * FROM schedules
       WHERE owner_id = $1 AND status = 'ACTIVE'
       ORDER BY week, accepted_at, created_at`,
      [owner],
    )
    return rows.map(rowToRecord)
  }

  async activeProgress(owner, record, executor = this.database) {
    const rows = await this.rowsActiveIn(executor, owner)
    const records = await this.activeRecordsIn(executor, owner)
    return buildProgressSummary(record, rows, {
      progressVersion: record.progressVersion ?? 0,
      records,
    })
  }

  async get(owner, id) {
    const record = await this.load(owner, id)
    if (record.status !== 'ACTIVE') {
      const rows = await this.progressRepository.list(owner, id)
      return buildProgressSummary(record, rows, {
        progressVersion: record.progressVersion ?? 0,
        records: [record],
      })
    }
    return this.activeProgress(owner, record)
  }

  async record(owner, id, itemId, body = {}) {
    const feedback = validateFeedback(body)
    const scheduleVersion = requireInteger(body.scheduleVersion, 'scheduleVersion', { min: 0 })
    const revision = requireInteger(body.revision, 'revision', { min: 0 })
    // 是否已开始只能按服务器时钟判断，客户端请求体里的时间不能作为学习凭证。
    const nowMs = this.clockNowMs()
    const nowIso = new Date(nowMs).toISOString()

    return this.database.transaction(async tx => {
      // 锁住排期行，再用任务条件更新版本，保证并发保存和重排串行判断版本。
      const scheduleResult = await tx.query(
        'SELECT * FROM schedules WHERE id = $1 AND owner_id = $2 FOR UPDATE',
        [id, owner],
      )
      const record = rowToRecord(scheduleResult.rows[0])
      if (!record) throw new ScheduleError('SCHEDULE_NOT_FOUND', '找不到排期', 404)
      if (record.status !== 'ACTIVE') {
        throw new ScheduleError('SCHEDULE_NOT_ACTIVE', '只有已生效的排期才能记录学习反馈', 409, {
          status: record.status,
        })
      }
      this.requireScheduleVersion(record, scheduleVersion)
      const item = (record.current.items ?? []).find(candidate => candidate.id === itemId)
      if (!item) {
        throw new ScheduleError('ITEM_NOT_FOUND', '找不到要反馈的时间块', 404, { itemId })
      }
      if (parseInstant(item.start, 'item.start').getTime() > nowMs) {
        throw new ScheduleError('BLOCK_NOT_STARTED', '这个时间块还没开始，暂时不能记录学习结果', 409, {
          itemId,
          start: item.start,
        })
      }

      const rowsBefore = await this.rowsActiveIn(tx, owner)
      const recordsBefore = await this.activeRecordsIn(tx, owner)
      const existing =
        rowsBefore.find(row => row.scheduleId === record.id && row.itemId === itemId) ?? null
      const sameContent =
        existing &&
        existing.actualMinutes === feedback.actualMinutes &&
        existing.remainingMinutes === feedback.remainingMinutes &&
        existing.status === feedback.status

      if (sameContent) {
        return buildProgressSummary(record, rowsBefore, {
          progressVersion: record.progressVersion ?? 0,
          records: recordsBefore,
        })
      }

      if (existing) {
        if (existing.revision !== revision) {
          throw new ScheduleError('PROGRESS_REVISION_CONFLICT', '该时间块的反馈已被修改，请刷新后重试', 409, {
            itemId,
            currentRevision: existing.revision,
            providedRevision: revision,
          })
        }
      } else if (revision !== 0) {
        throw new ScheduleError('PROGRESS_REVISION_CONFLICT', '首次保存反馈时 revision 必须为 0', 409, {
          itemId,
          currentRevision: 0,
          providedRevision: revision,
        })
      }

      const summaryBefore = buildProgressSummary(record, rowsBefore, {
        progressVersion: record.progressVersion ?? 0,
        records: recordsBefore,
      })
      const taskSummary = summaryBefore.tasks.find(
        task => task.assignmentId === item.assignmentId && task.taskId === item.taskId,
      )
      if (taskSummary?.completed && body.confirmCompleted !== true) {
        throw new ScheduleError(
          'COMPLETION_CONFIRMATION_REQUIRED',
          '该任务已标记为完成，修改需要再次确认',
          409,
          { taskId: item.taskId, itemId },
        )
      }

      if (existing) {
        const updated = await tx.query(
          `UPDATE task_progress
           SET actual_minutes = $2, remaining_minutes = $3, status = $4,
               revision = revision + 1, recorded_at = $5
           WHERE id = $1 AND owner_id = $6 AND schedule_id = $7 AND revision = $8
           RETURNING *`,
          [
            existing.id,
            feedback.actualMinutes,
            feedback.remainingMinutes,
            feedback.status,
            nowIso,
            owner,
            record.id,
            existing.revision,
          ],
        )
        if (updated.rows.length !== 1) {
          throw new ScheduleError('PROGRESS_REVISION_CONFLICT', '该时间块的反馈已被修改，请刷新后重试', 409, {
            itemId,
            currentRevision: existing.revision,
            providedRevision: revision,
          })
        }
      } else {
        const inserted = await tx.query(
          `INSERT INTO task_progress
             (id, owner_id, schedule_id, item_id, assignment_id, task_id,
              actual_minutes, remaining_minutes, status, revision, recorded_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10)
           ON CONFLICT (owner_id, schedule_id, item_id) DO NOTHING
           RETURNING *`,
          [
            this.idFactory(),
            owner,
            record.id,
            itemId,
            item.assignmentId,
            item.taskId,
            feedback.actualMinutes,
            feedback.remainingMinutes,
            feedback.status,
            nowIso,
          ],
        )
        if (inserted.rows.length !== 1) {
          throw new ScheduleError('PROGRESS_REVISION_CONFLICT', '该时间块的反馈已被修改，请刷新后重试', 409, {
            itemId,
            currentRevision: null,
            providedRevision: revision,
          })
        }
      }

      const bumped = await tx.query(
        `UPDATE schedules
         SET progress_version = progress_version + 1
         WHERE id = $1 AND owner_id = $2
         RETURNING progress_version`,
        [record.id, owner],
      )
      // 同一任务的反馈可能从另一周被修改；任务级版本跨所有生效周累计，
      // 供重排预览和确认判断“这条任务的需求是否已被其他周改动”。
      await bumpTaskProgressVersion(tx, owner, item.assignmentId, item.taskId, nowIso)
      const rowsAfter = await this.rowsActiveIn(tx, owner)
      const recordsAfter = await this.activeRecordsIn(tx, owner)
      return buildProgressSummary(record, rowsAfter, {
        progressVersion: bumped.rows[0]?.progress_version ?? (record.progressVersion ?? 0) + 1,
        records: recordsAfter,
      })
    })
  }
}
