import { useRef, useState } from 'react'
import {
  ArrowRight,
  CalendarDays,
  Check,
  CheckCircle2,
  ClipboardList,
  FileText,
  FileUp,
  History,
  Inbox,
  Mail,
  PenLine,
  ScanText,
  Sparkles,
  X,
} from 'lucide-react'
import { addDay, local, monday, weekNames, type Profile, type Go } from './shared'
import { api } from './api'
import { readFile } from './readFile'

const example = (week: string) => `课程：系统设计
作业名称：智能排期助手原型设计
截止时间：${addDay(week, 4)} 23:59
交付物：交互原型链接与设计说明 PDF
其他要求：三人一组，说明文档不超过 10 页。`
const sources = [
  { id: 'text', name: '粘贴文本', icon: FileText },
  { id: 'file', name: '上传文件', icon: FileUp },
  { id: 'email', name: '邮件正文', icon: Mail },
] as const
const formFields = [
  { id: 'course', name: '课程名称', max: 120, hint: '填写所属课程' },
  { id: 'title', name: '作业名称', max: 200, hint: '填写作业标题' },
  { id: 'deadline_at', name: '截止时间', max: 16, hint: '北京时间' },
  { id: 'deliverable', name: '交付物', max: 1000, hint: '需提交的文件或成果' },
  { id: 'constraints', name: '其他要求', max: 1000, hint: '格式、字数或分组等限制（选填）' },
] as const
type Source = (typeof sources)[number]['id']
type Field = (typeof formFields)[number]['id']
type Values = Record<Field, string>
type Candidate = { value: string; confidence: number; evidence: string }
type Session = {
  sessionId: string
  method: 'rules' | 'ai' | 'manual'
  fields: Partial<Record<Field, Candidate>>
  fallback?: boolean
  deadlineWarning?: string
}
type Assignment = Omit<Values, 'deadline_at'> & { id: string; dueAt: string }
const empty = { course: '', title: '', deadline_at: '', deliverable: '', constraints: '' }

export default function ImportPage({
  week,
  setWeek,
  profile,
  go,
  data,
  onSaved,
}: {
  week: string
  setWeek: (w: string) => void
  profile: Profile
  go: Go
  data: { assignments: Assignment[]; aiAvailable: boolean }
  onSaved: (a: Assignment) => void
}) {
  const [source, setSource] = useState<Source>('text')
  const [text, setText] = useState('')
  const [fileName, setFileName] = useState('')
  const [session, setSession] = useState<Session>()
  const [values, setValues] = useState<Values>(empty)
  const assignments = data.assignments
  const [saved, setSaved] = useState<Assignment>()
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const available = data.aiAvailable
  const [useAI, setUseAI] = useState(false)
  const history = useRef<HTMLDialogElement>(null)
  const review = useRef<HTMLElement>(null)
  const locked = !!session || !!busy
  const tooLong = text.length > 12000
  const needsReview =
    session &&
    formFields.some(({ id }) => {
      const candidate = session.fields[id]
      return candidate
        ? candidate.confidence < 0.8 && candidate.value === values[id]
        : id !== 'constraints' && !values[id]
    })

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label)
    setError('')
    try {
      await action()
    } catch (e) {
      setError(e instanceof Error && !(e instanceof TypeError) ? e.message : '请检查 API 连接后重试。')
    } finally {
      setBusy('')
    }
  }

  function selectFile(file?: File) {
    if (!file) return
    void run('读取中', async () => {
      const content = (await readFile(file)).trim()
      if (!content) throw Error('文件中未找到文字，请改为粘贴说明或手动填写。')
      setFileName(file.name)
      setText(content)
    })
  }

  function start(manual: boolean) {
    void run('解析中', async () => {
      const draft = await api<Session>(
        'imports',
        'POST',
        manual ? { source: 'manual' } : { source, text, useAI },
      )
      const next = { ...empty }
      for (const { id } of formFields) next[id] = draft.fields[id]?.value ?? ''
      setValues(next)
      setSession(draft)
      requestAnimationFrame(() => {
        if (window.innerWidth < 800) review.current?.scrollIntoView({ block: 'start' })
        document.getElementById('course')?.focus({ preventScroll: true })
      })
    })
  }

  function cancel() {
    if (!session) return
    void run('取消中', async () => {
      const result = await fetch('/api/imports/' + session.sessionId, { method: 'DELETE' })
      if (!result.ok && result.status !== 410) throw Error('取消失败，请重试。')
      setSession(undefined)
      setValues(empty)
      window.scrollTo(0, 0)
    })
  }

  function confirm() {
    if (!session) return
    void run('保存中', async () => {
      const { assignment } = await api<{ assignment: Assignment }>(
        'imports/' + session.sessionId + '/confirm',
        'POST',
        { fields: values },
      )
      onSaved(assignment)
      setSaved(assignment)
      setSession(undefined)
      setValues(empty)
      setText('')
      setFileName('')
      window.scrollTo(0, 0)
    })
  }

  return (
    <>
      <main className="importPage">
        <div className="heading">
          <h1>作业导入</h1>
          <button className="outline" onClick={() => history.current?.showModal()}>
            <History />
            已导入作业 · {assignments.length}
          </button>
          <ol>
            {['录入说明', '核对信息', '完成'].map((label, index) => {
              const step = saved ? 2 : session ? 1 : 0
              return (
                <li
                  key={label}
                  className={index <= step ? 'active' : ''}
                  aria-current={index === step ? 'step' : undefined}
                >
                  <span>{index < step ? <Check size={14} /> : index + 1}</span>
                  {label}
                </li>
              )
            })}
          </ol>
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {saved ? (
          <section className="success">
            <CheckCircle2 size={40} />
            <h2>作业已确认入库</h2>
            <p>
              {saved.course} · {saved.title}
            </p>
            <p>截止于 {formatDate(saved.dueAt)}（北京时间）</p>
            <button className="outline" onClick={() => setSaved(undefined)}>
              继续导入
            </button>{' '}
            <button
              className="primary"
              onClick={() => {
                const dueWeek = monday(local(saved.dueAt).slice(0, 10))
                if (dueWeek < week || week < monday()) setWeek(dueWeek)
                setSaved(undefined)
                go('plan')
              }}
            >
              查看周计划
              <ArrowRight />
            </button>
          </section>
        ) : (
          <div className="columns">
            <section className="input-panel">
              <h2>
                <ScanText />
                作业说明
              </h2>
              <div className="tabs">
                {sources.map(({ id, name, icon: Icon }) => (
                  <button
                    key={id}
                    disabled={locked}
                    aria-pressed={id === source}
                    onClick={() => {
                      setSource(id)
                      setError('')
                      setFileName('')
                    }}
                  >
                    <Icon />
                    {name}
                  </button>
                ))}
              </div>
              {source !== 'text' && !session && (
                <label className="upload">
                  <FileUp />
                  {fileName ||
                    (source === 'email' ? '选择转发邮件（.eml）' : '选择 PDF、DOCX、TXT 或 MD 文件')}
                  <input
                    type="file"
                    disabled={locked}
                    accept={source === 'email' ? '.eml' : '.pdf,.docx,.txt,.md'}
                    onChange={(e) => {
                      selectFile(e.target.files?.[0])
                      e.target.value = ''
                    }}
                  />
                </label>
              )}
              <div className="editor">
                <textarea
                  aria-label="作业说明原文"
                  readOnly={locked}
                  value={text}
                  onChange={(e) => {
                    setText(e.target.value)
                    setFileName('')
                  }}
                  placeholder={
                    source === 'email'
                      ? '粘贴教师邮件正文，或选择 EML 文件…'
                      : '在这里粘贴一份作业说明…\n\n建议包含课程名称、作业标题、截止时间和提交要求。'
                  }
                />
                <div className="tools">
                  {!locked &&
                    (text ? (
                      <button
                        onClick={() => {
                          setText('')
                          setFileName('')
                        }}
                      >
                        清空
                      </button>
                    ) : (
                      <button onClick={() => {
                        const next = addDay(week, 4) < local().slice(0, 10) ? addDay(monday(), 7) : week
                        setWeek(next)
                        setText(example(next))
                      }}>
                        <ClipboardList />
                        填入示例
                      </button>
                    ))}
                  <span className={tooLong ? 'warn' : ''}>{text.length} / 12000</span>
                </div>
              </div>
              {tooLong && <p className="warn">请保留本次作业的说明，缩短至 12000 字以内。</p>}
              {available && !locked && (
                <label className="ai">
                  <input type="checkbox" checked={useAI} onChange={(e) => setUseAI(e.target.checked)} />
                  将脱敏后的说明发送给 AI 辅助解析
                </label>
              )}
              <div className="actions">
                {session ? (
                  <button onClick={cancel} disabled={!!busy}>
                    返回修改原文
                  </button>
                ) : (
                  <>
                    <button onClick={() => start(true)} disabled={locked}>
                      <PenLine />
                      手动填写
                    </button>
                    <button
                      className="primary"
                      disabled={locked || !text.trim() || tooLong}
                      onClick={() => start(false)}
                    >
                      <Sparkles />
                      {busy === '解析中' ? busy : '解析说明'}
                    </button>
                  </>
                )}
              </div>
            </section>
            <section ref={review}>
              <h2>
                <ClipboardList />
                核对信息
              </h2>
              {session && session.method !== 'manual' && (
                <p className="notice" role="status">
                  {session.fallback
                    ? 'AI 暂不可用，已切换到本地规则。'
                    : session.method === 'ai'
                      ? 'AI 解析结果。'
                      : '本地规则解析结果。'}
                  {needsReview ? '请重点核对标黄项。' : '请对照原文确认。'}
                </p>
              )}
              <div className="courseNote">
                <CalendarDays />
                <div>
                  <b>排期将避开每周 {profile.classes.length} 节课</b>
                  <button type="button" onClick={() => go('classes')}>
                    编辑课表
                  </button>
                  <small>
                    {profile.classes
                      .filter((c) => c.name === values.course.trim())
                      .map((c) => weekNames[c.day] + ' ' + c.start + '–' + c.end)
                      .join('、') ||
                      (profile.classes.length
                        ? '输入课程名称可匹配上课时间，所有课程均会避开。'
                        : '尚未添加课程，请先完善每周课表。')}
                  </small>
                  {values.deadline_at &&
                    profile.classes.some(
                      (c) =>
                        c.day === (new Date(values.deadline_at.slice(0, 10)).getUTCDay() + 6) % 7 &&
                        values.deadline_at.slice(11) >= c.start &&
                        values.deadline_at.slice(11) < c.end,
                    ) && <strong className="warn">截止时正在上课，建议课前提交。</strong>}
                </div>
              </div>
              <datalist id="courses">
                {Array.from(new Set(profile.classes.map((c) => c.name))).map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  confirm()
                }}
              >
                {formFields.map(({ id, name, max, hint }) => {
                  const field = session?.fields[id]
                  const edited = values[id] !== (field?.value ?? '')
                  const missing = !field && id !== 'constraints'
                  const warn =
                    session &&
                    session.method !== 'manual' &&
                    !edited &&
                    (missing || (field && field.confidence < 0.8))
                  const input = {
                    id,
                    disabled: !session || !!busy,
                    required: id !== 'constraints',
                    maxLength: max,
                    placeholder: hint,
                    value: values[id],
                    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
                      setValues({ ...values, [id]: e.target.value }),
                  }
                  return (
                    <div key={id} className={'field' + (warn ? ' attention' : '')}>
                      <label htmlFor={id}>
                        {name}
                        {id === 'deadline_at' && <small>北京时间</small>}
                        {edited ? (
                          <span>手动填写</span>
                        ) : field ? (
                          <span>
                            {warn && '请核对 · '}置信度 {Math.round(field.confidence * 100)}%
                          </span>
                        ) : warn ? (
                          <span>待补充</span>
                        ) : null}
                      </label>
                      {id === 'constraints' || id === 'deliverable' ? (
                        <textarea {...input} rows={2} />
                      ) : (
                        <input
                          {...input}
                          list={id === 'course' ? 'courses' : undefined}
                          type={id === 'deadline_at' ? 'datetime-local' : 'text'}
                        />
                      )}
                      {field && <small className="evidence">原文「{field.evidence}」</small>}
                      {id === 'deadline_at' && !edited && session?.deadlineWarning && (
                        <small className="warn">{session.deadlineWarning}</small>
                      )}
                      {id === 'deadline_at' && values[id] && values[id] <= local() && (
                        <small className="warn">截止时间已过。确认后仅保留导入记录，不会安排学习时间。</small>
                      )}
                    </div>
                  )
                })}
                <div className="actions">
                  <button type="button" disabled={!session || !!busy} onClick={cancel}>
                    取消
                  </button>
                  <button className="primary" disabled={!session || !!busy}>
                    <Check />
                    {busy === '保存中' ? busy : '确认入库'}
                  </button>
                </div>
              </form>
            </section>
          </div>
        )}
      </main>
      <dialog ref={history} aria-label="已导入作业">
        <h2>
          已导入作业
          <button aria-label="关闭" onClick={() => history.current?.close()}>
            <X />
          </button>
        </h2>
        {error && <p role="alert">{error}</p>}
        {!assignments.length && (
          <p className="empty">
            <Inbox />
            {busy || '还没有已确认的作业'}
          </p>
        )}
        {assignments.map((item) => (
          <details key={item.id}>
            <summary>
              {item.title}
              <small>
                {item.course} · {formatDate(item.dueAt)} 截止
              </small>
            </summary>
            <p>{item.deliverable}</p>
            <p>{item.constraints}</p>
          </details>
        ))}
      </dialog>
    </>
  )
}

function formatDate(date: string) {
  return new Date(date).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    dateStyle: 'medium',
    timeStyle: 'short',
    hour12: false,
  })
}
