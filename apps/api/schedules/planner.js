/**
 * 规则版任务拆解与工时估算（模型不可用时的降级方案）。
 * 只读取已确认作业的标题、交付物和要求，结果确定、可解释，不承诺替代人工估时。
 */

const MIN_TOTAL_MINUTES = 30
const MAX_TOTAL_MINUTES = 480
const MIN_TASK_MINUTES = 15
const MAX_SUBTASKS = 4

// 仅用于服务端生成或已保存的任务。旧规则任务可以用原估时补基准，
// 个性化任务必须有独立的规则基准，不能把调整后的用时再当作基准。
export function ruleBaselineMinutes(task) {
  if (task?.estimateSource !== 'rules' && task?.estimateSource !== 'personalized') return null
  const base = task.baseEstimateMin ?? (task.estimateSource === 'rules' ? task.estimateMin : null)
  return Number.isInteger(base) && base > 0 && base <= MAX_TOTAL_MINUTES ? base : null
}

const COMPONENT_RULES = [
  {
    key: 'code',
    label: '实现与调试',
    pattern: /源代码|源码|代码|程序|编程|算法|开发|仓库|git|github|系统实现|项目实现/i,
    weight: 1,
    add: 80,
  },
  {
    key: 'report',
    label: '撰写与校对',
    pattern: /报告|论文|文档|说明书|设计说明|综述|调研|读后感|总结/i,
    weight: 0.75,
    add: 50,
  },
  {
    key: 'presentation',
    label: '制作演示材料',
    pattern: /ppt|演示|汇报|答辩|展示|演讲|视频/i,
    weight: 0.35,
    add: 25,
  },
  {
    key: 'design',
    label: '完成设计制作',
    pattern: /课程设计|大作业|综合设计|项目设计|系统设计|毕业设计|原型|交互设计|界面设计|设计图|设计稿|海报|作品/i,
    weight: 0.75,
    add: 60,
  },
  {
    key: 'experiment',
    label: '完成实验与数据处理',
    pattern: /实验|测量|数据采集|数据分析|统计/i,
    weight: 0.55,
    add: 40,
  },
  {
    key: 'exercise',
    label: '完成习题与整理',
    pattern: /习题|练习|题目|测验|考试|阅读|笔记|作业/i,
    weight: 0.35,
    add: 20,
  },
]

function contentVolumeMinutes(text) {
  let minutes = 0
  for (const match of text.matchAll(/(\d{2,6})\s*字/g)) {
    // 中文写作每小时约 1500–2000 字，留出查资料和修改时间。
    minutes = Math.max(minutes, Math.ceil(Number(match[1]) / 30 / 5) * 5)
  }
  for (const match of text.matchAll(/(\d{1,3})\s*页/g)) {
    minutes = Math.max(minutes, Number(match[1]) * 10)
  }
  for (const match of text.matchAll(/(\d{1,3})\s*(?:道|题)/g)) {
    minutes = Math.max(minutes, Number(match[1]) * 8)
  }
  return minutes
}

function roundToFive(minutes) {
  return Math.round(minutes / 5) * 5
}

function allocateMinutes(total, components) {
  const weightSum = components.reduce((sum, component) => sum + component.weight, 0)
  const allocations = []
  let allocated = 0
  components.forEach((component, index) => {
    if (index === components.length - 1) {
      allocations.push(total - allocated)
      return
    }
    const remainingSlots = components.length - index - 1
    const raw = roundToFive((total * component.weight) / weightSum)
    const minutes = Math.max(
      MIN_TASK_MINUTES,
      Math.min(raw, total - allocated - remainingSlots * MIN_TASK_MINUTES),
    )
    allocations.push(minutes)
    allocated += minutes
  })
  return allocations
}

function totalMinutesFor(text, components) {
  let total = 40
  for (const component of components) total += component.add
  if (/小组|团队|分组|人一组|协作/.test(text)) total += 15
  total = Math.max(total, contentVolumeMinutes(text))
  total = Math.min(MAX_TOTAL_MINUTES, Math.max(MIN_TOTAL_MINUTES, roundToFive(total)))
  return total
}

/**
 * 为每份未拆解的已确认作业生成 1–4 个规则子任务。
 * 相同输入始终得到相同结果；每个任务都带有 estimateSource 与 estimateBasis。
 *
 * @param {Array<{id:string, title:string, deliverable?:string, constraints?:string}>} assignments
 */
export { personalizeEstimate, PERSONALIZED_ESTIMATE_CONFIG } from './estimates.js'

export function planTasksForAssignments(assignments) {
  const tasks = []
  for (const assignment of assignments ?? []) {
    const title = String(assignment.title ?? '').trim()
    const deliverable = String(assignment.deliverable ?? '').trim()
    const constraints = String(assignment.constraints ?? '').trim()
    const text = `${title} ${deliverable} ${constraints}`.toLowerCase()

    const matched = COMPONENT_RULES.filter(rule => rule.pattern.test(text)).slice(0, MAX_SUBTASKS)
    const components =
      matched.length > 0
        ? matched
        : [{ key: 'general', label: '完成与检查', weight: 1, add: 0 }]
    const total = totalMinutesFor(text, matched)
    const allocations = allocateMinutes(total, components)
    const hasKeywordBreakdown = matched.length > 0
    const summary = components
      .map((component, index) => `${component.label} ${allocations[index]} 分钟`)
      .join('、')
    const basis = hasKeywordBreakdown
      ? `规则估算（未使用 AI）：根据作业标题、交付物和要求中的关键词拆分，总估时 ${total} 分钟（${summary}）。可在任务中人工修正。`
      : `规则估算（未使用 AI）：未识别到明确交付类型，按普通作业基准估算 ${total} 分钟。可在任务中人工修正。`

    components.forEach((component, index) => {
      tasks.push({
        id: `auto-${assignment.id}-${index + 1}`,
        assignmentId: assignment.id,
        title: title ? `${title} · ${component.label}` : component.label,
        estimateMin: allocations[index],
        risk: 'normal',
        estimateSource: 'rules',
        estimateBasis: basis,
      })
    })
  }
  return tasks
}
