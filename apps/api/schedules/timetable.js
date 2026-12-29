import { ScheduleError, weekBounds } from './scheduler.js'

const clock = /^([01]\d|2[0-3]):[0-5]\d$/
const defaults = Array.from({ length: 7 }, (_, day) => ({
  day,
  start: '18:30',
  end: '21:30',
}))

function validate(rows, classes) {
  if (!Array.isArray(rows) || rows.length > 100 || (!classes && !rows.length)) {
    throw new ScheduleError('INVALID_WEEK', '请保留至少一个自习时段，课程和自习各不超过 100 条。')
  }
  const result = rows
    .map((row) => {
      const { day, start, end, name } = row ?? {}
      if (
        !Number.isInteger(day) ||
        day < 0 ||
        day > 6 ||
        typeof start !== 'string' ||
        typeof end !== 'string' ||
        !clock.test(start) ||
        !clock.test(end) ||
        start >= end
      ) {
        throw new ScheduleError('INVALID_SLOT', '请检查星期和时间，结束时间必须晚于开始时间。')
      }
      if (classes && (typeof name !== 'string' || !name.trim() || name.length > 60)) {
        throw new ScheduleError('INVALID_CLASS', '请输入 1 至 60 字的课程名称。')
      }
      return classes ? { day, start, end, name: name.trim() } : { day, start, end }
    })
    .sort((a, b) => a.day - b.day || a.start.localeCompare(b.start))
  for (let i = 1; i < result.length; i++) {
    if (result[i].day === result[i - 1].day && result[i].start < result[i - 1].end) {
      throw new ScheduleError(
        'OVERLAP',
        classes ? '同一天的课程不能重叠。' : '同一天的自习时段不能重叠。',
      )
    }
  }
  return result
}

export function expandWeek(profile, week) {
  const monday = Date.parse(week + 'T00:00:00Z')
  function range(row) {
    const date = new Date(monday + row.day * 86400000).toISOString().slice(0, 10)
    return { start: date + 'T' + row.start + '+08:00', end: date + 'T' + row.end + '+08:00' }
  }
  return {
    blocked: profile.classes.map((row) => ({ ...range(row), source: 'class', reason: row.name })),
    availability: profile.study.map((row) => ({
      ...range(row),
      confidence: 'confirmed',
      source: 'study',
    })),
  }
}

export async function getTimetable(db, owner, lock = false) {
  if (lock) await db.query('INSERT INTO timetables(owner_id) VALUES($1) ON CONFLICT DO NOTHING', [owner])
  const { rows } = await db.query(
    'SELECT profile, version FROM timetables WHERE owner_id=$1' + (lock ? ' FOR UPDATE' : ''),
    [owner],
  )
  return { classes: [], study: defaults, ...rows[0]?.profile, version: rows[0]?.version ?? 0 }
}

export function saveTimetable(db, owner, body, now) {
  const profile = { classes: validate(body?.classes, true), study: validate(body?.study, false) }
  return db.transaction(async (tx) => {
    const current = await getTimetable(tx, owner, true)
    if (body.version !== current.version) {
      throw new ScheduleError('STALE_TIMETABLE', '课表已变更，请刷新后再编辑。', 409)
    }
    const { rows } = await tx.query(
      "SELECT week, current FROM schedules WHERE owner_id=$1 AND status='ACTIVE' AND week >= $2",
      [owner, weekBounds(undefined, now).week],
    )
    for (const plan of rows) {
      const { blocked } = expandWeek(profile, plan.week)
      for (const item of plan.current.items) {
        if (Date.parse(item.end) <= now) continue
        const conflict = blocked.find(
          (c) =>
            Date.parse(c.start) < Date.parse(item.end) && Date.parse(c.end) > Date.parse(item.start),
        )
        if (conflict)
          throw new ScheduleError(
            'ACTIVE_CONFLICT',
            conflict.reason + '与已生效计划「' + item.title + '」冲突，请调整课程时段。',
            409,
          )
      }
    }
    await tx.query('UPDATE timetables SET profile=$2, version=version+1 WHERE owner_id=$1', [
      owner,
      JSON.stringify(profile),
    ])
    return { ...profile, version: current.version + 1 }
  })
}
