import { ArrowRight, ChevronRight, GitCompareArrows } from 'lucide-react'
import { type Block, type ChangeKind, type Plan, type Preview, local, when } from './shared'

const time = (value: string) => local(value).slice(11)
const hours = (b: { start: string; end: string }) => time(b.start) + '–' + time(b.end)
const period = (b: Block) => when(b.start) + '–' + time(b.end)
const percent = (value: number) => Math.round(100 * value) + '%'
export const changeLabels: Record<ChangeKind, string> = {
  added: '新增', moved: '调整', removed: '移出', kept: '保留锁定', locked: '锁定', unlocked: '解锁',
}

export function DecisionPanel({ block, plan }: { block: Block; plan: Plan }) {
  const d = plan.decisions[block.id]
  if (!d) return <p className="reason">{block.reason}</p>
  const { original, window, capacityMinutes, usedMinutes } = d
  const withinLimit = block.minutes >= d.minChunk && block.minutes <= d.maxChunk
  return (
    <div className="decision">
      <strong>排期依据 · {block.adjusted ? '手动调整' : block.locked ? '保留锁定时段' : '截止时间优先'}</strong>
      <dl>
        <dt>任务需求</dt>
        <dd>本周 {d.taskMinutes} 分钟，{d.earlierDeadlines ? '另有 ' + d.earlierDeadlines + ' 份作业更早截止' : '本版中最早截止'}</dd>
        <dt>自习时段</dt>
        <dd>{hours(original)} · {original.minutes} 分钟，固定占用 {d.blockedMinutes} 分钟</dd>
        <dt>选用区间</dt>
        <dd>{hours(window)} · 连续空闲 {window.minutes} 分钟</dd>
        <dt>可排容量</dt>
        <dd>{d.confidenceFactor === 1
          ? window.minutes + ' − ' + (window.minutes - capacityMinutes) + '（预留 ' + percent(plan.preferences.bufferRatio) + '） = '
          : window.minutes + ' × (' + percent(d.confidenceFactor) + ' 可信度 − ' + percent(plan.preferences.bufferRatio) + ' 缓冲) ≈ '}
          <b>{capacityMinutes} 分钟</b></dd>
        <dt>本次安排</dt>
        <dd>本块 {block.minutes} 分钟，区间共排 {usedMinutes} 分钟</dd>
      </dl>
      <div className="checks">
        <span>{d.noOverlap ? '✓ 无冲突' : '有重叠'}</span>
        <span>{withinLimit ? '✓' : '超出'} 单块 {d.minChunk}–{d.maxChunk} 分钟</span>
        <span>{d.beforeDeadline ? '✓' : '已超过'} {when(d.dueAt)} 截止</span>
      </div>
      {usedMinutes > capacityMinutes && <p>已超出建议容量 {usedMinutes - capacityMinutes} 分钟。</p>}
    </div>
  )
}

export function coverage(s: Pick<Plan['summary'], 'scheduledMinutes' | 'unscheduledMinutes'>) {
  const total = s.scheduledMinutes + s.unscheduledMinutes
  if (!total) return 0
  return Math.min(s.unscheduledMinutes ? 99 : 100, Math.round(100 * s.scheduledMinutes / total))
}
const delta = (n: number) => (n > 0 ? '+' : '') + n
export function CompareButton({ plan, open }: { plan: Plan; open: () => void }) {
  const prior = plan.comparison
  if (!prior) return null
  return (
    <button className="compareButton" onClick={open}>
      <GitCompareArrows />版本对比 · V{prior.version} → V{plan.version}
      <span>缺口 {delta(plan.summary.unscheduledMinutes - prior.summary.unscheduledMinutes)} 分钟</span>
      <ChevronRight />
    </button>
  )
}

export function Comparison({ plan, select }: { plan: Plan; select: (block: Block) => void }) {
  const prior = plan.comparison!
  const prev = prior.summary
  const next = plan.summary
  const total = (summary: Plan['summary']) => summary.scheduledMinutes + summary.unscheduledMinutes
  const rows = [
    ['总需求分钟', total(prev), total(next)],
    ['已排分钟', prev.scheduledMinutes, next.scheduledMinutes],
    ['缺口分钟', prev.unscheduledMinutes, next.unscheduledMinutes],
    ['排入比例', coverage(prev), coverage(next)],
    ['时间块数', prev.itemCount, next.itemCount],
  ] as const
  return (
    <>
      <table className="compareTable">
        <thead><tr><th>指标</th><th>V{prior.version}</th><th>V{plan.version}</th><th>变化</th></tr></thead>
        <tbody>{rows.map(([label, a, b]) => {
          const ratio = label === '排入比例'
          return <tr key={label}>
            <td>{label}</td><td>{a}{ratio && '%'}</td><td>{b}{ratio && '%'}</td>
            <td>{delta(b - a)}{ratio && ' 个百分点'}</td>
          </tr>
        })}</tbody>
      </table>
      <p className="muted">
        {prior.operation === 'supplement' ? '每版按当时的总需求计算比例。补排保留原有时间块。'
          : prior.operation === 'recover' ? '已按剩余工时更新计划，原有时间块全部保留。计划分钟包含已过去的安排，不代表实际用时。'
          : prior.operation === 'replan' ? '重排保留锁定块。点击当前时间块查看排期依据。'
            : '本次手动调整的时间块'}
      </p>
      {!prior.changes.length && <p>时间块与上一版一致。</p>}
      {prior.changes.map(({ kind, before, after }) => (
        <button className="changeRow" key={kind + (before ?? after)!.id} disabled={!after}
          onClick={() => after && select(after)}>
          <span className={'changeTag ' + kind}>{changeLabels[kind]}</span>
          <span><b>{(after ?? before)!.title}</b>
            {before && kind === 'moved' && <small>{period(before)} <ArrowRight /></small>}
            <small>{period((after ?? before)!)}</small>
          </span>
          {after && <ChevronRight />}
        </button>
      ))}
    </>
  )
}

export function SupplementDetails({ preview }: { preview: Preview }) {
  return (
    <>
      <AddedBlocks preview={preview} />
      <p className="muted">确认后生成 V{preview.version + 1}，按提醒设置同步新作业的截止时间和已排入的时间块。</p>
    </>
  )
}

export function AddedBlocks({ preview }: { preview: Pick<Plan, 'items' | 'gaps' | 'summary'> }) {
  return (
    <>
      <p>原有时间块保持不变。可新增 {preview.items.length} 个时间块，共 {preview.summary.scheduledMinutes} 分钟。</p>
      {preview.items.map(b => (
        <div className="changeRow" key={b.id}>
          <span className="changeTag added">新增</span>
          <span><b>{b.title}</b><small>{period(b)} · {b.minutes} 分钟</small></span>
        </div>
      ))}
      {preview.gaps.map(g => (
        <p className="banner" key={g.taskId}>{g.title} 仍有 {g.remainingMinutes} 分钟未排入</p>
      ))}
      {preview.gaps.length > 0 && (
        <p>当前可用时段无法容纳全部需求。可调整自习时段后再预览，或在截止前的其他周安排缺口。</p>
      )}
    </>
  )
}
