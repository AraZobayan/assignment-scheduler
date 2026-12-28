import { useState } from 'react'
import { ArrowRight, Check, Pencil, Plus, Trash2, GraduationCap, Coffee } from 'lucide-react'
import { api } from './api'
import { type Profile, type Go, type Slot, Modal, weekNames, message } from './shared'

type Key = 'classes' | 'study'
type Selection = { key: Key; index: number; slot: Slot }

export function Timetable({
  profile,
  setProfile,
  go,
}: {
  profile: Profile
  setProfile: (p: Profile) => void
  go: Go
}) {
  const [edit, setEdit] = useState<Selection>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [changed, setChanged] = useState(false)
  function close() {
    setEdit(undefined)
    setError('')
  }
  function add(key: Key, day = 0) {
    setEdit({
      key,
      index: -1,
      slot: {
        day,
        start: key === 'classes' ? '08:30' : '18:30',
        end: key === 'classes' ? '10:00' : '21:00',
      },
    })
  }
  function update(changes: Partial<Slot>) {
    if (edit) setEdit({ ...edit, slot: { ...edit.slot, ...changes } })
  }
  async function save(remove = false) {
    if (!edit) return
    setBusy(true)
    setError('')
    const { key, index, slot } = edit
    const rows = [...profile[key]]
    if (remove) rows.splice(index, 1)
    else if (index < 0) rows.push(slot)
    else rows[index] = slot
    try {
      setProfile(await api<Profile>('timetable', 'PUT', { ...profile, [key]: rows }))
      setChanged(true)
      close()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  const col = (key: Key, day: number) => (
    <div className="slots">
      {profile[key].map(
        (s, index) =>
          s.day === day && (
            <button key={index} className={key} onClick={() => setEdit({ key, index, slot: s })}>
              {s.name && <b>{s.name}</b>}
              {s.start}–{s.end}
              <Pencil />
            </button>
          ),
      )}
      <button
        className="plus"
        aria-label={weekNames[day] + '添加' + (key === 'classes' ? '课程' : '自习')}
        onClick={() => add(key, day)}
      >
        <Plus />
      </button>
    </div>
  )
  return (
    <main>
      <div className="heading">
        <h1>我的课表</h1>
        <div className="buttons">
          <button className="outline" onClick={() => add('study')}>
            <Plus />
            添加自习
          </button>
          <button className="primary" onClick={() => add('classes')}>
            <Plus />
            添加课程
          </button>
        </div>
      </div>
      <section className="tablePanel">
        <div className="split">
          <p>每周重复 · 北京时间。自习时段允许覆盖课程，自动排期会先扣除全部上课时间。</p>
          <button onClick={() => go('plan')}>
            返回周计划 <ArrowRight />
          </button>
        </div>
        {changed && (
          <p className="banner">
            <Check />
            课表已保存。已有草稿需重新排期，锁定时间块冲突时请先解锁。
          </p>
        )}
        <div className="trow labels">
          <b>星期</b>
          <b>
            <GraduationCap />
            课程 · {profile.classes.length} 节
          </b>
          <b>
            <Coffee />
            自习 · {profile.study.length} 段
          </b>
        </div>
        {weekNames.map((name, i) => (
          <div className="trow" key={name}>
            <b>{name}</b>
            {col('classes', i)}
            {col('study', i)}
          </div>
        ))}
      </section>
      {edit && (
        <Modal
          title={(edit.index < 0 ? '添加' : '编辑') + (edit.key === 'classes' ? '课程' : '自习时段')}
          close={close}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void save()
            }}
          >
            {edit.key === 'classes' && (
              <label>
                课程名称
                <input
                  required
                  autoFocus
                  maxLength={60}
                  placeholder="例如：数据库系统"
                  value={edit.slot.name ?? ''}
                  onChange={(e) => update({ name: e.target.value })}
                />
              </label>
            )}
            <label>
              每周
              <select value={edit.slot.day} onChange={(e) => update({ day: Number(e.target.value) })}>
                {weekNames.map((name, index) => (
                  <option key={name} value={index}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <div className="pair">
              {(['start', 'end'] as const).map((k) => (
                <label key={k}>
                  {k === 'start' ? '开始' : '结束'}时间
                  <input
                    required
                    type="time"
                    value={edit.slot[k]}
                    onChange={(e) => update({ [k]: e.target.value })}
                  />
                </label>
              ))}
            </div>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <div className="actions">
              {edit.index >= 0 && (
                <button disabled={busy} type="button" className="danger" onClick={() => void save(true)}>
                  <Trash2 />
                  删除
                </button>
              )}
              <button disabled={busy} type="button" onClick={close}>
                取消
              </button>
              <button className="primary" disabled={busy}>
                保存
              </button>
            </div>
          </form>
        </Modal>
      )}
    </main>
  )
}
