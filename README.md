# 智能作业排期与提醒助手

把课程作业说明转成可核对的任务，根据空闲时段生成排期草稿，学生接受后按已生效计划持久化提醒。项目包含 Web、API 和独立 Worker；PostgreSQL 是业务事实来源，Redis / BullMQ 负责可靠投递。

## 答辩演示

安装依赖后在仓库根目录执行 `npm run demo`，打开 http://127.0.0.1:5180/ 。右上角「演示用例」可重新开始六个场景，日期自动取北京时间下周。演示使用独立 Cookie 和内存 PGlite，服务重启后清空。提醒由同一进程每 2 秒扫描一次，不依赖 Redis。用例 05 可通过 QQ SMTP 发送真实邮件；用例 06 使用仅演示环境启用的模拟时钟，预置学习反馈与动态重排数据，不影响正式环境的严格时间校验。切换场景会移除当前演示邮箱绑定，请先选择用例再绑定。

### 个人中心与 QQ SMTP

1. 在 [QQ 邮箱网页版](https://mail.qq.com/) 的设置中找到「账号与安全 → 安全设置」，开启 IMAP/SMTP 或 POP3/SMTP，按提示完成身份确认并生成授权码。参见[授权码获取说明](https://consumer.huawei.com/cn/support/content/zh-cn16108643/)。
2. 在项目根目录创建 `.env`（已有则编辑，模板见 [.env.example](.env.example)）。填写 `QQ_SMTP_USER` 为完整发件邮箱，例如 `123456@qq.com`，`QQ_SMTP_AUTH_CODE` 为该账号的 SMTP 授权码。不要填 QQ 密码。不要把授权码提交到 Git、放入 VITE_ 变量或在投影上展示。程序使用 smtp.qq.com 465 端口和 TLS。
3. 执行 `npm run mail:check` 验证网络与认证，不发信。环境变量优先于文件。演示版刷新页面即可读取新配置。常规模式在根目录启动或重启 `npm run dev:api` 与 `npm run dev:worker`，两者需共用 PostgreSQL 与相同发件配置。只启动 API 可以发验证码和测试邮件，定时提醒还需要 Redis 和 Worker。
4. 进入「个人中心」，输入学生的收件邮箱，发送并填写六位验证码，点击「验证并绑定」。可发送测试邮件或更换、解绑。身份沿用浏览器 Cookie，邮箱验证不提供跨设备登录。验证码 10 分钟有效，输错 5 次或 API 重启后失效。同一身份或同一地址同类邮件限每 60 秒一次。验证和测试合计每个地址每小时最多 8 次，每个来源 IP 每小时最多 30 次。
5. 在「提醒中心 → 提醒设置」选择「邮件 → 站内」并保存。接受周计划后才生成提醒。用例 05 仅生成一份作业的一条截止提醒，提前量 43200 分钟，接受后会在扫描时补发。未配置或未绑定可用站内通道。SMTP 接受不保证进入收件箱，需检查实际收件及垃圾邮件。投递失败按规则重试或降级。解绑会移除待发邮件通道，已发出的请求无法撤回。

接口包括 `GET /api/profile`、`PUT /api/profile`（nickname）、`POST /api/profile/email/code`（email）、`POST /api/profile/email/verify`（email、code）、`POST /api/profile/email/test`（空 JSON 对象）和 `DELETE /api/profile/email`。测试与提醒的收件人由服务器查找，客户端无法指定其他收件人。配置 QQ SMTP 时优先于旧邮件 Webhook。生产环境对外开放前需替换开发身份并加强访问控制。

每周课表由 `GET/PUT /api/timetable` 按当前用户保存，课程和自习均使用北京时间，day 为 0（周一）至 6（周日），保存时带上读取的 version。排期时服务端自动扣除课程，即便手工提供空闲区间也要避课。未设置自习时默认每天 18:30–21:30。修改课表或新增作业后，草稿需全周重排。计划生效后，学生可预览并确认补排新增作业，原有时间块保持不动。

课堂演示建议先点用例 01 的「首页原型」查看容量计算。再用 03 增加周二 18:30–21:00 自习，保存后返回周计划，重新排期并打开「版本对比」。实际可排容量增加 120 分钟，缺口从 400 降至 280 分钟，工时排入比例从 20% 升至 44%。

### 课堂演示 · 作业比预计更费时

1. 选择用例 01，接受周计划。打开周五的「架构设计图」，点击「还没完成，重新安排」，也可以从周计划顶部的「未完成重排」选择任务。
2. 填写从现在起还需 190 分钟。周五已有 100 分钟，预览只增加周六 13:30–15:00 的 90 分钟。先取消展示版本不变，再次预览并确认。对比 V1 和 V2，原 5 个时间块保留，已排工时从 500 增至 590 分钟。
3. 再输入 190 分钟，已有安排足够，不能重复确认。若希望展示容量不足，可以改选截止更早的「首页原型」，查看缺口后取消。

已生效计划采用增量重排。手填 1–480 分钟代表该任务从现在起的全部剩余工时。系统扣除各生效周同任务的未来分钟，进行中的块只扣尚未过去的整分钟。新增块遵守所选周的自习、课程、原有时间块、缓冲和截止约束。已有时间块不会因为估时变小而缩短。没有足够空位时可只更新缺口，之后调整自习时段再预览，或在截止前的其他周排入。已接入实际耗时与剩余工时反馈，也接入了个性化的只读历史估时，见下文和[实现与验收记录](docs/个性化估时-实现与验收.md)。

### 课堂演示 · 学习进度与动态重排

1. 选择用例 06「学习进度与动态重排」。场景预置一项原估 100 分钟的任务：在模拟时间周日 08:50 生成并接受排期，周日 10:10 已投入 65 分钟、反馈还需 90 分钟；已有安排中未来可用 30 分钟（09:40–10:40 时间块尚未结束）。
2. 周计划右侧「学习进度」显示累计实际 1小时5分、剩余 1小时30分。点击顶部「未完成重排」，选择任务并填写 90 分钟，点击「预览重排」：页面显示已有安排可用 30 分钟、需再排 60 分钟，并预览周日 11:00–12:00 的新增时间块。
3. 点击「确认重排」生成 V2。原有时间块保持不变，新增 60 分钟全部排入；演示数据与服务端模拟时钟只在本演示用例中生效。

### 本机 Qwen3:8B 评测

阅读[评测报告](eval/评测报告.md)、[50 条合成通知及标准答案](eval/cases.mjs)和[逐条原始结果](eval/results.jsonl)。在根目录运行 `npm run eval:report` 即可离线重新计分。重新实测前先启动本机 Ollama，确保 `ollama list` 中有 `qwen3:8b`，再执行 `npm run eval:qwen`。脚本固定使用本机 11434 端口、20 秒单条超时和生产解析器，完成后替换上次结果。请勿把真实学生的未脱敏通知或模型原文提交到仓库。

组内分工见[组员 A · 实际耗时与剩余工时反馈](docs/组员A-实际耗时与剩余工时反馈.md)和[组员 B · 历史数据个性化估时](docs/组员B-历史数据个性化估时.md)。

## 本地启动

安装 Node.js 24 和 npm，克隆仓库后在根目录执行：

```sh
git clone https://github.com/AraZobayan/assignment-scheduler.git
cd assignment-scheduler
npm ci
npm test
npm run build
```

只启动导入与排期 API、网页时：

```sh
npm run dev:api
npm run dev:web
```

打开 http://localhost:5173，在「我的课表」录入课程及自习时段，再到「作业导入」点击「填入示例 → 解析说明 → 确认入库」，前往周计划生成并接受排期。周计划中可在已开始的时间块记录学习进度，并按剩余工时预览、确认重排。默认使用 **同一个 PGlite 实例**保存导入记录、排期、学习反馈和提醒设置，数据目录默认为 `.data/assignments`，可用 `DATA_DIR` 修改。开发身份由浏览器 HttpOnly 的 `scheduler_owner` Cookie 隔离。独立 Worker 需要下文的 PostgreSQL 配置。完整演示步骤见 [学习进度与重排使用指南](docs/学习进度与重排使用指南.md)。

### 完整提醒链路（PostgreSQL 16 + Redis 7 + Worker）

PGlite 同一时刻只能被一个进程安全读写，因此 API 与独立 Worker 联调时**必须使用同一个 PostgreSQL 数据库**。先启动 Compose，再分别启动 API 和 Worker。

PowerShell：

```powershell
docker compose up -d --wait

$env:DATABASE_URL = 'postgresql://scheduler:local-dev-only@127.0.0.1:5432/scheduler'
npm run dev:api

# 另开一个 PowerShell 终端
$env:DATABASE_URL = 'postgresql://scheduler:local-dev-only@127.0.0.1:5432/scheduler'
npm run dev:worker
```

bash / zsh：

```sh
docker compose up -d --wait

export DATABASE_URL='postgresql://scheduler:local-dev-only@127.0.0.1:5432/scheduler'
npm run dev:api

# 另开一个终端
export DATABASE_URL='postgresql://scheduler:local-dev-only@127.0.0.1:5432/scheduler'
npm run dev:worker
```

Worker 未设置 `DATABASE_URL` 会直接退出并提示，不会自行打开一个看不到 API 写入的 PGlite 文件。需要展示 Worker 处理过程时，可临时把两个进程的 `WORKER_TICK_MS` 设为 `5000`（默认 `60000`）。`npm run queue:probe` 仍可用，会向独立的开发探针队列发送任务，用来检查 Redis 与 Worker 是否连通。

### 作业导入与确认（UC-01、UC-03）

每次导入一份作业。可手填、粘贴说明或邮件正文，也可在浏览器读取 TXT、MD、DOCX、带文字层的 PDF 和 EML。文件上限 5 MB，PDF 上限 50 页。对于包含多项作业的大纲，先在文本框里保留本次作业的内容，最多 12000 字。

本地规则识别带标签的字段和明确的年月日、时分。置信度是规则匹配强度或模型返回的分数，低于 80% 的候选项和缺失的必填项会标黄。取消会删除草稿，保留输入框中的文字供修改。确认后才会生成可供排期使用的作业。

发布时间、相对日期、缺少具体时间或冲突的截止日期需要人工核对。多处日期中只有一个明确截止候选时会标黄。AI 给出的截止时间和原文证据都要与本地提取结果一致，否则重试并回退到本地规则。可手动确认过期作业，系统只保留导入记录。

可选 AI 解析由 API 进程读取环境变量 `IMPORT_AI_URL`（完整的 Chat Completions 兼容地址）、`IMPORT_AI_MODEL` 和 `IMPORT_AI_KEY`。配置地址和模型后，页面会提供勾选项。勾选后服务端会遮盖常见的姓名、学号和邮箱标记，再发给模型。默认总超时 8 秒，最多重试一次，失败时切换到本地规则；可用 `IMPORT_AI_TIMEOUT_MS` 调整超时。使用本地 Ollama + Qwen3 时，设置 `IMPORT_AI_URL=http://127.0.0.1:11434/v1/chat/completions`、`IMPORT_AI_MODEL=qwen3:8b`，并建议设置 `IMPORT_AI_REASONING_EFFORT=none` 关闭思考模式，否则可能因思考耗时超过超时而回退。

| 接口 | 请求及响应 |
| --- | --- |
| `POST /api/imports` | 传入 `{source, text, useAI}`。来源取 `text / email / file / manual`，手填可省略正文。返回 `sessionId`、7 天有效期、解析方式和含原文依据的候选字段。 |
| `DELETE /api/imports/:id` | 取消未确认的草稿。 |
| `POST /api/imports/:id/confirm` | 传入 `{fields: {course, title, deadline_at, deliverable, constraints}}`，仅 constraints 选填。时间使用北京时间 `YYYY-MM-DDTHH:mm`。首次写入返回 201，同内容重试返回 200，冲突返回 409，会话失效返回 410。 |
| `GET /api/assignments` | 读取当前浏览器的已确认作业。排期端取 `assignments[]` 的 `id, course, title, dueAt, deliverable, constraints`，其中 `dueAt` 为 UTC ISO 时间。字段来源及修正保存在 `parsedFields` 和 `corrections`。 |

### 排期草稿与接受（UC-05、UC-06）

| 接口 | 说明 |
| --- | --- |
| `GET /api/estimates?week=YYYY-MM-DD` | 仅返回已确认且本次可新排的规则任务建议 `{week, minimumSampleCount, historyUnavailable, usePersonalized, changed, estimates[]}`。每条建议含 `taskId, assignmentId, title, course, baseEstimateMin, estimateMin, sampleCount, factor, medianRatio, estimateSource, estimateBasis, fallbackReason`；`medianRatio` 是原始中位比，`factor` 是夹紧到上下限后的实际系数。不返回原始学习明细。历史查询失败时返回 200 和规则回退值，`historyUnavailable: true`。 |
| `GET /api/schedules?week=YYYY-MM-DD` | 返回周计划、已确认作业、跨周工时 `workload`、草稿失效标志和生效计划实时缺口 `currentGaps`。 |
| `POST /api/schedules` | 传入 `week, availability, blocked, preferences, tasks`，可选 `usePersonalized`（默认 `false`）。服务器读取当前时间、已确认作业与课表，忽略请求中的 `now, assignments, fixedItems, lockedItems`，也不采用客户端传入的 `factor, sampleCount, baseEstimateMin, estimateSource, estimateBasis, history`。同一用户同一周重复生成返回 409 `SCHEDULE_EXISTS`。开启时只对本次自动生成的规则任务按当前 owner 的历史批量读取一次并重算；无足够样本或历史失败回退规则。 |
| `GET /api/schedules/:id?version=N` | 读取当前或指定历史版本。`decisions` 解释时间块容量和约束，`comparison` 对比上一版。其他用户读到 404。 |
| `PATCH /api/schedules/:id` | 传入 `{version, actions?, replan?, adoptEstimates?}`。仅允许修改版本匹配的草稿，冲突返回 409。移动时间块会自动锁定，重排保留锁定块。普通重排保留原估时。使用 `{replan:true, adoptEstimates:true}` 可反复采纳最新建议，学生已确认的反馈需求保持不变。采纳时历史读取失败返回 503 `ESTIMATE_HISTORY_UNAVAILABLE`，草稿和版本不变，恢复后可重试。 |
| `POST /api/schedules/:id/accept` | 只传入 `{version}`。同一有效版本并发接受时恰好一个请求成功，其余返回 409。重复接受返回 `SCHEDULE_ALREADY_ACCEPTED`，并发修改返回 `VERSION_CONFLICT`，作业或跨周工时变化返回 `STALE_ASSIGNMENTS`。 |
| `POST /api/schedules/:id/supplement` | 传入 `{version}`，预览新增作业在空余容量中的安排和缺口，预览不写库。 |
| `POST /api/schedules/:id/supplement/accept` | 传入 `{version, preview}`，服务端重新计算。结果变化时返回 409，确认成功生成新的 ACTIVE 版本。 |

首次接受和补排确认都在数据库事务中按用户锁定课表记录，重新检查作业范围、其他周已排工时与课表版本。每个生效版本只写一条 `schedule.accepted` Outbox 事件。PATCH 使用乐观锁，旧编辑无法覆盖已生效的计划。

历史个性化估时的规则集中在 `apps/api/schedules/estimates.js` 的 `PERSONALIZED_ESTIMATE_CONFIG`：首版取本人同课程最近 10 个不同已完成任务，有效样本至少 3 条；样本先剔除缺失完成时间、时间非法或晚于统计时点的记录，再按任务去重、取最近 10 条并判断是否满 3 条；`actualMinutes / baseEstimateMin` 取中位数并限制在 0.75–1.75，乘规则基准后就近取整到 5 分钟，单项限制 15–480 分钟。说明区分原始中位比和实际采用系数（例如中位比 3.00 时按上限采用 1.75）。**这些是首版可调参数，不是实测最佳值。** 预览、首次生成、草稿全周重排的新增作业、生效后补排的新作业共用 `personalizeEstimate(baseEstimateMin, course, history)` 与新任务回调；手工提供任务、跨周已有拆解、锁定块和未完成重排沿用原快照，不再次乘系数。`listCompletedTaskKeys` 用于排除所有已完成任务，`listCompletedTasks` 只给估时模块提供有效样本；手工估时任务完成后也不再排期，但不会进入历史。重排/恢复维护的 `initialMin` 与 `demandVersion` 不由估时逻辑静默覆盖，反馈确认的需求在主动采纳时也原样保留。快照保存 `baseEstimateMin, estimateMin, sampleCount, factor, medianRatio, estimateSource, estimateBasis, fallbackReason`；草稿启用了个性化时，接受前前端拉取 `GET /api/estimates` 的最新建议并展示变化，默认保留原快照（例如 140），学生也可明确选择「按最新建议重新预览」（例如 145）：`PATCH /api/schedules/:id` 传 `{version, replan: true, adoptEstimates: true}` 会从原始规则基准重算，并保留锁定块和反馈需求，普通重排仍不改快照。

未完成重排调用 `POST /api/schedules/:id/recover`，提交 `{version, progressVersion, taskId, remainingMinutes}` 获取预览。预览同时返回任务级 `taskProgressVersion`，用于覆盖同一任务在其他周次的反馈变化。确认时向 `POST /api/schedules/:id/recover/accept` 提交相同参数及完整的 `preview`。服务端重算结果，并在事务内校验计划、课表、跨周需求版本、周级与任务级学习进度版本及任务完成状态；完成后生成新版本并保留历史。预览不写入，确认成功后才递增生效版本并写入提醒事件。遇到 409 时先刷新再预览。

允许提前安排未来到期的作业。排期器从最新确认的任务总需求中扣除其他已生效周的时间块，草稿不占用工时。工时排入比例只衡量计划覆盖度，不能据此判断学生是否完成。一个长时段允许连续拆块，所有块共用同一份时段容量，默认单块 15–120 分钟，时段保留 20% 缓冲。若没有可用容量，可以只启用截止提醒。

### 学习进度与按剩余工时重排（本次新增）

在「周计划」页面按北京时间周查看课表生成的周计划；生成草稿后点击「接受计划」生效。**只有 ACTIVE 排期能记录学习反馈**，草稿和未开始的时间块都不能提交。点击已开始的时间块可「记录进度」；已反馈且未完成的任务会在右侧「学习进度」出现「预览重排」，也可使用页面顶部的「未完成重排」。

| 接口 | 说明 |
| --- | --- |
| `GET /api/schedules/:id/progress` | 返回当前周时间块的反馈、任务跨周汇总和 `scheduleVersion / progressVersion`。 |
| `PUT /api/schedules/:id/items/:itemId/progress` | 传入 `{scheduleVersion, revision, actualMinutes, remainingMinutes, status, confirmCompleted?}`。`status` 为 `partial / done / skipped`，`actualMinutes` 为 0–1440 的整数，`remainingMinutes` 为 0–480；已完成剩余必须为 0，本次未做实际必须为 0。首次 `revision=0`，修改旧反馈时递增；同内容重提不会重复计入，旧版本返回 409。`confirmCompleted: true` 用于确认修改已完成任务。为了兼容，请求体中即使携带 `now` 也会被忽略，是否已开始完全由服务器时钟决定。 |
| `POST /api/schedules/:id/recover` | 传入 `{version, progressVersion, taskId, remainingMinutes}`。只读预览：保留已有时间块并扣除未来已排时间，只为缺少的剩余工时追加时间块；不修改排期。预览携带周级 `progressVersion` 和任务级 `taskProgressVersion`；学习进度已变化时返回 409 `PROGRESS_CONFLICT`，已完成任务返回 409 `TASK_COMPLETED`。 |
| `POST /api/schedules/:id/recover/accept` | 传入相同参数和完整的 `preview` 确认重排；确认事务中会校验计划版本、周级与任务级学习进度版本及任务完成状态。同一任务任一 ACTIVE 周次修改反馈后，旧预览都会返回 409 `PROGRESS_CONFLICT`。成功后生成新版本并保留原排期历史。 |

- 每个时间块的 `actualMinutes` 填“这个块累计投入了多少”，不是“本次新增多少”；再次保存会覆盖该块旧反馈。修改已完成任务、或重排已完成任务时必须由前端显式确认。
- **剩余工时**是“从现在起完成整个任务还需要投入的总分钟数”，包含已排在未来的时间块，不能简单用“计划时长 − 累计实际”推算。任务跨周汇总时，累计实际取所有 ACTIVE 排期的有效反馈之和，剩余工时和状态取“时间块结束时间最晚”的一条反馈；之后补改较早周的记录只增加累计实际，不会覆盖较晚周次的剩余工时。
- `apps/api/progress/history.js` 拆分两种用途：
  - `listCompletedTaskKeys(db, owner)` 返回所有最近有效状态为“已完成”的任务键，供排期过滤使用。`weeklyWorkload` 在生成、周查询、部分/全量重排、接受和补排中统一过滤这些任务；即使手动估时任务也会停止出现在后续排期。
  - `listCompletedTasks(db, owner)` 只供个性化估时历史样本使用，要求规则基线和实际投入大于 0。手工估时即使提交 `baseEstimateMin` 也不会被当作规则基线。
- 与组员 B 的接口字段保持为 `{assignmentId, taskId, course, title, baseEstimateMin, actualMinutes, completedAt}`。完整浏览器验收步骤见 [学习进度与重排使用指南](docs/学习进度与重排使用指南.md)。

### 提醒规则、投递与恢复（UC-07、UC-08、UC-13）

提醒只从 `ACTIVE` 计划生成。默认规则：

- 每个作业截止前 `1440`、`60` 分钟各一条（`deadline`）；
- 每个已排时间块开始前 `10` 分钟一条（`task_start`）；
- 新用户默认站内提醒，旧邮件网关模式保留 `webpush → email → in_app`。已有用户按保存的规则投递。`in_app` 永远保留在最后作为降级。
- 默认不启用免打扰。设置后，`quietHours` 格式为 `{start:"22:00", end:"08:00", timeZone:"Asia/Shanghai"}`，原定触发时刻落入窗口会顺延；**真正领取/补发时若当前正处在此窗口，也会再次顺延到窗口结束**。结束时刻按 IANA 时区的真实本地时间计算，已覆盖夏令时春季前拨/秋季回拨，不会把墙上时钟分钟差直接当作 UTC 毫秒。

- 截止提醒（`deadline`）按 `owner + assignmentId + 截止时间 + leadMinutes + 主通道` 去重，不包含排期 ID。同一份作业进入两个不同周的 ACTIVE 计划时，相同截止时间的同一提前量仍只有一条提醒。
- 任务开始提醒（`task_start`）按 `owner + 时间块（itemId/taskId/开始时间）+ leadMinutes + 主通道` 去重；不同周的不同时间块各自提醒。

重复扫描、接受事件重投或 Worker 重启都不会重复生成业务提醒。

规则修改（`PUT /api/reminder-settings`）不再整批删除 PENDING 再重建，而是按“业务提醒发生实例”（kind + owner + 目标 + referenceAt + lead）与现有记录**增量对账**：

- 正在投递（`lease_until > now`）的 PENDING 不删除、不清空 attempts/投递日志/租约/重试时间，也不插入同一实例的第二条提醒；只更新通道策略字段，使本次失败后的下一次重试或降级能读取到用户最新通道。
- 未受此次设置变化影响的提醒原样保留。例如只修改任务开始提前量时，已失败的截止提醒仍保留原 ID、attempts、失败日志和下次重试时间。
- 同一实例仍然有效、只是通道或免打扰/触发时间变化时原地更新字段；保留 ID、attempts 与历史日志。失败重试时间与免打扰延期时间分别存入 `retry_at` / `quiet_until`，`next_attempt_at` 只作为二者算出的有效投递时间；关闭免打扰时清除旧 `quiet_until`，保留 `retry_at` 并立即重新到期。
- 新规则不再需要的空闲 PENDING 置为 `SUPERSEDED`（规则停用，区别于用户主动 `MUTED`）并保留历史、删除旧 Outbox。此后重新启用同一规则时，原 reminder 记录恢复为 `PENDING`、重新计算时间并重建 `reminder.created` Outbox；用户主动静音的 `MUTED` 不会被恢复。
- 终态提醒对齐新去重键，避免换通道后把已投递实例再次发送。
- 对未派发的 Outbox 更新 `available_at`；已派发且仍在 BullMQ 延迟中的同 jobId 任务由恢复扫描 `promote()` 提前，或由 Worker 的 `next_attempt_at` 领取校验/手动延期保证按数据库时间执行。
- 读取规则使用 `reminder_settings` 行锁（`SELECT ... FOR UPDATE`）与设置更新事务串行化：如果定时扫描已读取旧规则，设置更新会等待扫描提交后再对账，旧规则扫描不会在设置更新后插入旧的 Web Push/Email 重复提醒。

启动升级迁移：`openDatabase()` 在建表后、处理任何请求前运行 `schema_migrations` 内的幂等迁移。`2026-12-27-reminder-canonical-dedupe` 把旧版带 `scheduleId/scheduleVersion` 的 `dedupe_key` 规范化为当前业务键：旧 `DELIVERED` 行不会重新生成 PENDING，旧 PENDING 行保留原 reminder id 和 Outbox 继续投递；如果旧版本已产生重复行，则优先保留已投递行，其余 PENDING 置 `MUTED` 并删除其 Outbox，重复的终态历史行用 `superseded:<id>` 键保留。`2026-12-27-reminder-split-retry-and-quiet` 把旧数据中单一的 `next_attempt_at` 按 attempts 回填为 `retry_at`/`quiet_until`。迁移与迁移记录同事务提交，重复启动不重复执行。

后续迁移 `reminder-recover-retired-and-quiet-v1` 也适用于已执行上述迁移的数据库。旧版规则停用会删除 Outbox，主动静音会保留它。迁移只处理缺失事件、设置有修改记录、去重键规范且没有重复实例的旧静音行。若旧失败记录在退避到期后又被免打扰推迟，迁移会核对失败日志、更新时间和免打扰结束时间。无法确认原因时保留原静音或退避。

| 接口 | 说明 |
| --- | --- |
| `GET /api/reminders` | 返回 `{reminders: [...]}`。每条含 `kind, course, title, triggerAt, referenceAt, leadMinutes, status, channels, deliveredChannel, attempts, nextAttemptAt, ackedAt, lastError` 等字段。 |
| `POST /api/reminders/:id/ack` | 记录 `ackedAt`。这是单独的确认字段，不会改变投递状态，也不等于“已读回执”。 |
| `POST /api/reminders/:id/mute` | 静音这一条 PENDING 提醒并置 `MUTED`；已投递终态返回 409 `REMINDER_NOT_MUTABLE`。重复静音幂等。 |
| `GET /api/reminder-settings` | 读取当前 owner 的规则；首次读取会把默认规则落库。 |
| `PUT /api/reminder-settings` | 部分更新 `leadMinutes, startLeadMinutes, quietHours, channels`。`leadMinutes` 为 1–10 个 0–43200 的整数；`startLeadMinutes` 可为整数或 `null`（关闭开始前提醒）；`channels` 支持 `webpush/email/in_app`，`in_app` 自动补到末尾。 |

提醒状态：`PENDING`（已持久化待投递）、`DELIVERED`（主通道接受）、`FALLBACK_DELIVERED`（降级通道接受）、`MUTED`（用户主动静音）、`SUPERSEDED`（规则变更停用，可随规则重新启用恢复）、`FAILED`。`ackedAt` 可叠加在投递状态上。每次通道尝试另存 `reminder_deliveries`，包括通道、尝试序号、结果、错误与供应商消息 ID；通道接受不等于用户已读。

运行时链路：

1. 接受草稿写 `schedule.accepted` Outbox。
2. Worker 轮询 Outbox，按 `available_at` 到点转发到 BullMQ `assignment-events` 队列。入队成功后才记 `dispatched_at`；失败则保留待转发。
3. `schedule.accepted` 处理器幂等生成 Reminder 和 `reminder.created` Outbox；Worker 每分钟扫描所有 ACTIVE 计划补齐遗漏。
4. `reminder.created` 处理器先检查用户当前免打扰设置：若当前处于免打扰则不改状态、不调用通道，只把 `quiet_until` 写到窗口结束并保留 `retry_at`，`next_attempt_at` 取较晚者。否则按通道顺序投递；外部调用失败后、安排重试或降级前重新读取最新通道策略；可重试失败默认每通道最多 3 次、指数退避，主通道耗尽后在同一作业内继续降级，全部失败才置 `FAILED` 并保留错误。
5. Worker 启动及每个 tick 都会调用恢复扫描：Redis 清空或任务丢失后，按数据库中仍 `PENDING` 且到期的 Reminder 用原 Outbox ID 作为 BullMQ `jobId` 补投；重复消费不会再次调用已进入终态的通道。

重试不是只靠 BullMQ 入队时的退避配置：`DeliveryService` 的数据库领取条件包含 `next_attempt_at <= now`，尚未到期的任务不会领取、不会调用通道，只返回 `deferred(retry_not_due, retryAt)`。事件处理器随后对**任何新旧任务**直接调用 BullMQ `job.moveToDelayed(retryAt毫秒, token)` 并抛 `DelayedError`；因此旧版用内置 `exponential 1s` 入队的任务也会按数据库时间延期。`backoffStrategy` 仅作为无法手动延期或非提醒事件异常重试的兜底。`REMINDER_RETRY_BASE_MS=60000` 的首个 HTTP 503 仍会在约 60 秒后才重试。

这是**至少一次投递**：数据库事务保证业务状态与 Outbox 一致，BullMQ jobId 与数据库唯一键减少重复。外部通道已接受但进程在落盘前崩溃的极端窗口仍可能重复，HTTP 适配器会携带稳定的 `Idempotency-Key` 供供应商去重，不宣称外部“恰好一次”。

可选的通用 Webhook 配置（未配置时对应通道记为未配置，直接进入下一降级通道）：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `REMINDER_WEBPUSH_URL`、`REMINDER_WEBPUSH_TOKEN` | 未配置 | Web Push 网关地址与可选 Bearer Token |
| `QQ_SMTP_USER`、`QQ_SMTP_AUTH_CODE` | 未配置 | 系统发件邮箱与 QQ SMTP 授权码，API 和 Worker 共用 |
| `REMINDER_EMAIL_URL`、`REMINDER_EMAIL_TOKEN` | 未配置 | 未启用 QQ SMTP 时兼容旧邮件网关与可选 Bearer Token，演示版不使用 |
| `REMINDER_HTTP_TIMEOUT_MS` | `8000` | 单次通道超时 |
| `REMINDER_MAX_ATTEMPTS` | `3` | 每个通道最大尝试次数 |
| `REMINDER_RETRY_BASE_MS` | `1000` | 每次失败写 `next_attempt_at` 的指数退避基数；BullMQ 按该时间延迟 |
| `REMINDER_LEASE_MS` | `30000` | Reminder 投递租约，过期后可由恢复扫描接管 |
| `WORKER_TICK_MS` | `60000` | Worker 扫描/转发周期，最小 1000 |
| `WORKER_CONCURRENCY` | `4` | 事件 Worker 并发数 |
| `REDIS_URL` 或 `REDIS_HOST/REDIS_PORT/REDIS_PASSWORD/REDIS_DB` | `127.0.0.1:6379` | BullMQ Redis 连接 |

Webhook 请求体为 `{type:"reminder.delivery", channel, attempt, idempotencyKey, reminder}`，其中 `reminder` 只含白名单字段 `id, kind, assignmentId, taskId, itemId, course, title, referenceAt, triggerAt, leadMinutes`。**不会发送 `owner`、`scheduler_owner` Cookie 值、排期 ID 或其他内部投递状态**。`Idempotency-Key` 请求头为 `reminderId:channel`；返回任意 2xx 视为通道接受，408/429/5xx 可重试，其余 4xx 视为该通道永久失败并转下一通道。

Web 提供作业导入、周计划、我的课表、提醒中心，以及周计划中的学习进度记录和按剩余工时重排。提醒中心可设置提前量、通道与免打扰，查看待提醒、已读、未读、静音和失败记录。已经发出的请求可以正常完成。如果投递期间关闭提醒或更换提前量，失败后只保留日志并停用旧实例。每次选择备用通道前，Worker 按设置、提醒的顺序加行锁，读取最新规则并在事务结束后调用网关。

## 验证

```sh
npm test
npm run build
```

2026 年 12 月 30 日在 Node.js 24.19.0 下运行 `npm test`，配置独立的 PostgreSQL 16 测试库后共 124 项全部通过。未配置 `TEST_DATABASE_URL` 时，3 项真实数据库并发测试会跳过。前端类型检查和构建均通过。

- 运行 `node eval/schedule-benchmark.mjs` 可复现单周规模测试。每次输入 50 份合成作业的 300 个子任务，逐任务验证时间块与缺口合计。100 次调用的 P95 为 6.64 毫秒，仅计本机排期函数，耗时随硬件和负载变化。
- 运行 `node eval/personalized-estimate-replay.mjs` 可查看 18 项合成任务的平均绝对误差。回放仅使用完成时间严格早于目标任务的记录。规则与个性化估时分别为 52.56 和 19.17 分钟，不能据此判断真实学生的收益。
- 回归覆盖三周工时分配、多次采纳后旧草稿失效、手动调整超过目标时段单块上限和任务需求。其他周已有生效记录时，草稿不能仅凭较大的需求版本号覆盖已确认的反馈。

若 Docker Compose 已启动，可用真实 PostgreSQL 16 再跑并发测试。

PowerShell：

```powershell
$env:TEST_DATABASE_URL = 'postgresql://scheduler:local-dev-only@127.0.0.1:5432/scheduler'
npm test
```

bash / zsh：

```sh
TEST_DATABASE_URL='postgresql://scheduler:local-dev-only@127.0.0.1:5432/scheduler' npm test
```

重点回归项：

- 20 个同版本 accept：PGlite 与 PostgreSQL 16 都是恰好 1 个成功，其余 409；最终 `ACTIVE`，Outbox 恰好 1 条；
- 20 个同版本 PATCH：只有 1 个成功，不产生同一版本的两个快照；
- 接受先提交、旧 PATCH 后保存：旧 PATCH 收到 409，不覆盖 `ACTIVE`；
- DRAFT 不生成提醒；重复扫描、重复接受事件、重复投递事件保持幂等；
- 同一作业进入两个不同周 ACTIVE 计划：相同截止提前量只提醒一次，不同时间块各自提醒；
- 实际投递时处于免打扰（如原定 21:30、23:00 才补发）会顺延到次日 08:00；
- 配置 `REMINDER_RETRY_BASE_MS=60000` 时，BullMQ 中任务保持 delayed 60 秒而不是约 1 秒；
- 外部通知请求只含白名单展示字段，不包含 `owner` 或排期内部 ID；
- 旧格式 `dedupe_key` 升级迁移：旧 DELIVERED 不重发、旧 PENDING 不重复生成，旧重复数据清理正确且迁移可重复启动；
- 修改规则采用增量对账：在途提醒不删除、不重复发送；只改任务开始设置不会清空截止提醒的 attempts、失败日志或重试时间；
- 规则关闭后重新启用：`SUPERSEDED` 提醒恢复原 ID/原记录为 PENDING 并重建 Outbox；用户主动静音的 `MUTED` 保持静音；
- PostgreSQL 真实并发：旧规则扫描持有 settings 行锁时，设置更新等待扫描提交后再对账，最终只有最新 Email 通道提醒，不会同时出现 Web Push + Email；
- 投递中修改为仅 Email：Web Push 失败后的下一次重试自动使用 Email 成功，不再重试旧 Web Push；
- 失败重试落入免打扰后：`retry_at` 保持原失败重试时间、`quiet_until` 单独记录睡眠窗口；关闭免打扰后清空 `quiet_until` 并按 `retry_at` 立即恢复投递；
- 关闭免打扰后原地提前同一提醒的 `next_attempt_at`，恢复扫描把旧延迟 job `promote()` 后只成功投递一次；
- 未到数据库 `next_attempt_at` 的旧队列任务不调用通道；旧 `exponential 1s` 任务在真实 BullMQ 中被精确延期到数据库时间；
- 纽约 2027-03-14 春季前拨与 2027-11-07 秋季回拨的免打扰结束时刻按 IANA 时区计算正确；
- 可重试失败先重试再降级；全通道失败保持 `FAILED`；Redis 数据丢失后从数据库恢复；
- 导入 → 排期 → 接受 → Worker → 应用内兜底的真实 HTTP/PostgreSQL/Redis 联调；
- 学习反馈累计投入、重复提交不重复计数、修改旧记录、输入校验和未开始时间块拒绝；
- 跨周汇总：累计实际相加，剩余工时/完成状态取结束时间最晚的记录，后补修改旧周不覆盖后续结果；
- 按剩余工时重排：扣除未来已排时间只追加差额，保留未来锁定块，预览不改排期，版本/进度冲突返回 409；
- 已完成任务不再次进入后续排期，且 `listCompletedTasks` 每个任务只返回一行、排除未完成/无规则基线/实际为 0 的任务。

## 架构与资料

Web 使用 React 19、TypeScript 和 Vite。Fastify 5 承载模块化单体 API，路由调用应用服务，排期规则放在领域层。AI、日历、通知与存储通过端口接入。长任务由独立 Worker 执行，以 PostgreSQL 为业务事实来源，Redis 7 与 BullMQ 承担投递。当前 Compose 用于本地开发，生产部署拓扑见 D05。

- [软件需求规格说明书](docs/SRS.docx)
- [修订版系统设计说明书](docs/system-design.pdf)，第 3 章给出架构决策，第 6 章记录需求修订。
- [设计模型索引](docs/models/00_模型清单.md)，包含可编辑模型、时序图和界面原型。
- [PR #2 审查问题修复说明](docs/PR2-审查修复说明.md)，逐项对应并发保存、PGlite 事务、测试和提醒模块。
