import { createParser } from '../apps/api/imports/parser.js'
import { cases } from './cases.mjs'
import { readFile, writeFile, appendFile, rename } from 'node:fs/promises'
import { createHash } from 'node:crypto'

const base = 'http://127.0.0.1:11434'
const model = 'qwen3:8b'
const url = base + '/v1/chat/completions'
const timeoutMs = 20000
const file = new URL('./results.jsonl.partial',import.meta.url)
const api = async endpoint => (await fetch(base + '/api/' + endpoint, {redirect:'error'})).json()
const tag = (await api('tags')).models.find(m => m.name === model)
if (!tag) throw Error('本机未安装 ' + model)
const meta = { model, digest: tag.digest, quantization: tag.details.quantization_level,
  ollama: (await api('version')).version, timeoutMs, reasoningEffort: 'none',
  dataset: createHash('sha256').update(JSON.stringify(cases)).digest('hex'),
  parser: createHash('sha256').update(await readFile(new URL('../apps/api/imports/parser.js', import.meta.url))).digest('hex'),
  started: new Date().toISOString() }
// 单独预热，不用带答案的测例，避免冷启动耗时混入单条解析。
const warm = await fetch(base + '/api/generate', {method:'POST',redirect:'error',
  body: JSON.stringify({model, prompt:'', stream:false}),signal:AbortSignal.timeout(120000)})
if (!warm.ok) throw Error(await warm.text())
await warm.json()
const running = (await api('ps')).models.find(m => m.name === model)
meta.vramBytes = running?.size_vram
meta.context = running?.context_length
console.log(meta)
await writeFile(file, JSON.stringify({meta})+'\n')
for (const item of cases) {
  const attempts = []
  // 每条样本独立启动解析器，保留单条重试和回退，避免上条触发熔断后跳过模型。
  const parse = createParser({url, model, timeoutMs, reasoningEffort:'none',
    request: async (...args) => {
      const start = performance.now()
      const attempt = {}
      attempts.push(attempt)
      try {
        const res = await fetch(...args)
        attempt.status = res.status
        const content = (await res.clone().json()).choices?.[0]?.message?.content
        if (content) {
          try { attempt.fields = JSON.parse(content) }
          catch { attempt.error = 'invalid JSON' }
        }
        return res
      } catch (e) { attempt.error = e.name; throw e }
      finally { attempt.ms = Math.round(performance.now()-start) }
    }})
  const source = item.group==='邮件' ? 'email' : 'text'
  const t0 = performance.now()
  const rules = (await parse(source,item.text,false)).fields
  const t1 = performance.now()
  const final = await parse(source,item.text,true)
  const result = {id:item.id,ruleMs: +(t1-t0).toFixed(3),ms:Math.round(performance.now()-t1),rules,attempts,final}
  await appendFile(file,JSON.stringify(result)+'\n')
  console.log(item.id, final.method, attempts.length, result.ms, attempts[0]?.error??'')
}
// 中途停止时保留上一次完整运行的结果。
await rename(file, new URL('./results.jsonl', import.meta.url))
await import('./report.mjs')
