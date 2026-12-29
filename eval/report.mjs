import { cases, keys } from './cases.mjs'
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

const path = name => new URL(name, import.meta.url)
const [{meta}, ...rows] = (await readFile(path('results.jsonl'),'utf8')).trim().split('\n').map(s => JSON.parse(s))
assert.equal(meta.dataset, createHash('sha256').update(JSON.stringify(cases)).digest('hex'), '测试集已变更，请重新运行评测')
assert.deepEqual(rows.map(r=>r.id), cases.map(c=>c.id), '结果不完整')
const methods = ['纯规则','模型首次 · 只看取值','模型首次 · 要求 value 结构','系统最终结果']
const labels = ['课程','标题','截止时间','交付物','其他要求']
const normalize = (v,k) => k==='deadline_at' ? v : v?.normalize('NFKC').trim().replace(/\s+/g,' ').replace(/[。.,;]+$/u,'') || null
const scores = rows.flatMap((row,i) => [row.rules,row.attempts[0]?.fields,row.attempts[0]?.fields,row.final.fields].flatMap((fields,m) =>
  keys.map((k,j) => {
    const {id,group,gold} = cases[i]
    const field = fields?.[k]
    const v = m===1 && typeof field==='string' ? field : field?.value
    const invalid = !fields || typeof fields !== 'object' || Array.isArray(fields) ||
      (fields[k]!=null && typeof v !== 'string' && v!==null)
    const value = typeof v==='string' && v.trim() ? v : null
    return {id,group,m,j,gold:gold[k],value,invalid,correct:!invalid && normalize(value,k)===normalize(gold[k],k)}
  })))
const ratio = (x,n) => n ? x+'/'+n+' ('+(100*x/n).toFixed(1)+'%)' : '—'
const rate = a => ratio(a.filter(s=>s.correct).length,a.length)
const table = (header,values) => [header,header.map(()=> '---'),...values]
  .map(line=>'| '+line.map(v=>String(v??'空').replaceAll('|','\\|').replace(/\s+/g,' ')).join(' | ')+' |').join('\n')
const compare = (name,groups,key) => table([name,...methods],groups.map((g,i)=>[
  g,...methods.map((_,m)=>rate(scores.filter(s=>s.m===m && key(s,g,i))))]))
const totals = methods.map((name,m)=>{
  const all = scores.filter(s=>s.m===m)
  const empty = all.filter(s=>s.gold===null)
  return [name,rate(all),rate(all.filter(s=>s.gold!==null)),ratio(empty.filter(s=>s.value!==null).length,empty.length),
    ratio(rows.length-new Set(all.filter(s=>!s.correct).map(s=>s.id)).size,rows.length)]
})
const timings = list => {
  const ms = list.filter(Number.isFinite).sort((a,b)=>a-b)
  return [ms.length,(ms.reduce((a,b)=>a+b,0)/ms.length).toFixed(2),ms[Math.ceil(ms.length*.95)-1]]
}
const count = fn => rows.filter(fn).length
const errors = scores.filter(s=>s.m===3 && !s.correct)
const deadlines = scores.filter(s=>s.m===3 && s.j===2)
const firstAccepted = count(r=>r.attempts.length===1 && r.final.method==='ai')
const bare = count(r=>Object.values(r.attempts[0]?.fields ?? {}).some(v=>typeof v==='string'))
const lines = [
  '# 本机 Qwen3:8B 作业提取评测',
  '本轮使用 '+cases.length+' 条预先标注的合成通知。结果仅描述本机本次运行，不能替代设计文档中真实脱敏样本的验收，也没有测量学生实际修改率。',
  '## 字段与整条通知',
  table(['方法','全部字段正确率','有答案的字段正确率','应留空却填值的比例 ↓','五项全部正确'],totals),
  compare('字段',labels,(s,g,i)=>s.j===i),
  compare('分组的字段正确率',[...new Set(cases.map(c=>c.group))],(s,g)=>s.group===g),
  '系统截止时间分项中，明确给出时间的正确率为 '+rate(deadlines.filter(s=>s.gold!==null))+'，需要留空的正确率为 '+rate(deadlines.filter(s=>s.gold===null))+'。留空表示需要学生补充。纯规则也单独使用了同一套日期识别逻辑。',
  '## 调用情况',
  table(['路径','次数','平均毫秒','P95 毫秒'],[['纯规则',...timings(rows.map(r=>r.ruleMs))],
    ['模型首请求',...timings(rows.map(r=>r.attempts[0]?.ms))],['系统解析全程',...timings(rows.map(r=>r.ms))]]),
  '首请求未得到 JSON 字段对象 '+count(r=>!r.attempts[0]?.fields || typeof r.attempts[0].fields!=="object" || Array.isArray(r.attempts[0].fields))+' 条，发生重试 '+count(r=>r.attempts.length>1)+' 条，最终使用纯规则 '+count(r=>r.final.method==='rules')+' 条。',
  '首次调用直接通过生产解析器完整校验的比例为 '+ratio(firstAccepted,rows.length)+'。有 '+bare+' 条首答含裸字符串字段，虽然值可能正确，但缺少要求的证据与置信度，无法直接导入。',
  '## 如何读数',
  '每条分别运行纯规则和启用模型的生产解析器。首次输出用两种口径重复计分。只看取值时也读取裸字符串，要求 value 结构时只读字段对象的 value。两者都不校验置信度与证据。生产解析器会整条校验字段、原文证据及日期，失败时重试一次，再失败则整条回退规则。每条独立实例，无跨样本熔断。预热后串行单次测量，耗时不含预热、入库和界面，P95 取升序第 ⌈0.95n⌉ 项。',
  '截止时间按北京时间精确到分钟，字符串需完全相符。其他值做 NFKC 规范化、合并连续空白并去除末尾句号、逗号和分号，再逐项比对。语义近似也可能判错。标准答案为空时省略或空值算对，无有效 JSON 对象则该条五项全错。只评估取值，模型自报置信度不作为正确依据。',
  '## 系统最终结果的全部差异',
  table(['编号','类型','字段','预期','实际'],errors.map(s=>[s.id,s.group,labels[s.j],s.gold,s.invalid?'格式无效':s.value])),
  '## 复现信息',
  '本机 Ollama 已加载对应模型后，在项目根目录运行 npm run eval:qwen 会重新生成 results.jsonl 和报告。只按保存的记录重新计分可运行 npm run eval:report。dataset 和 parser 分别标识样本与解析器的 SHA-256。',
  '```json\n'+JSON.stringify(meta,null,2)+'\n```',
]
await writeFile(path('评测报告.md'),lines.join('\n\n')+'\n')
console.log(lines[3])
