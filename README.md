# 智能作业排期与提醒助手
- 已经发出的请求可以正常完成。如果投递期间关闭提醒或更换提前量，失败后只保留日志并停用旧实例。每次选择备用通道前，Worker 按设置、提醒的顺序加行锁，读取最新规则并在事务结束后调用网关。
把课程作业说明转成可核对的任务，根据空闲时段生成排期草稿，学生接受后按已生效计划持久化提醒。项目包含 Web、API 和独立 Worker；PostgreSQL 是业务事实来源，Redis / BullMQ 负责可靠投递。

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

打开 http://localhost:5173，点击「填入示例 → 解析说明」，修改作业名称后点「确认入库」。页面顶部可切换到「排期与学习进度」：可按周生成、接受排期，接受后在已开始的时间块记录学习进度，并按剩余工时预览、确认重排。默认使用 **同一个 PGlite 实例**同时保存导入记录、排期草稿、学习反馈和提醒设置，数据目录默认为 `.data/assignments`，可用 `DATA_DIR` 修改。开发身份由浏览器 HttpOnly 的 `scheduler_owner` Cookie 隔离；导入、排期、进度和提醒接口共用该身份。完整演示步骤见 [学习进度与重排使用指南](docs/学习进度与重排使用指南.md)。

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

可选 AI 解析由 API 进程读取环境变量 `IMPORT_AI_URL`（完整的 Chat Completions 兼容地址）、`IMPORT_AI_MODEL` 和 `IMPORT_AI_KEY`。配置地址和模型后，页面会提供勾选项。勾选后服务端会遮盖常见的姓名、学号和邮箱标记，再发给模型。总超时 8 秒，最多重试一次，失败时切换到本地规则。

| 接口 | 请求及响应 |
| --- | --- |
| `POST /api/imports` | 传入 `{source, text, useAI}`。来源取 `text / email / file / manual`，手填可省略正文。返回 `sessionId`、7 天有效期、解析方式和含原文依据的候选字段。 |
| `DELETE /api/imports/:id` | 取消未确认的草稿。 |
| `POST /api/imports/:id/confirm` | 传入 `{fields: {course, title, deadline_at, deliverable, constraints}}`，仅 constraints 选填。时间使用北京时间 `YYYY-MM-DDTHH:mm`。首次写入返回 201，同内容重试返回 200，冲突返回 409，会话失效返回 410。 |
| `GET /api/assignments` | 读取当前浏览器的已确认作业。排期端取 `assignments[]` 的 `id, course, title, dueAt, deliverable, constraints`，其中 `dueAt` 为 UTC ISO 时间。字段来源及修正保存在 `parsedFields` 和 `corrections`。 |

### 排期草稿与接受（UC-05、UC-06）

| 接口 | 说明 |
| --- | --- |
| `POST /api/schedules` | 传入 `now, week, availability, blocked, preferences, tasks`。`assignments` 只能由服务端读取已确认作业，请求体里的同名字段被忽略。生成 DRAFT v1；同一 owner 同一周重复生成返回 409 `SCHEDULE_EXISTS`。 |
| `GET /api/schedules/:id?version=N` | 读取当前草稿或指定历史版本；其他 owner 读到 404。 |
| `PATCH /api/schedules/:id` | 传入 `{version, actions?, replan?}`，每次成功产生新版本。条件更新只允许写入仍为 DRAFT 且版本等于读取版本的记录，冲突返回 409。移动时间块会自动锁定，重排保留锁定块。 |
| `POST /api/schedules/:id/accept` | 只传入 `{version}`。同一版本并发接受**恰好一个 200**，其余为 409：先到者成功后，后续请求为 `SCHEDULE_ALREADY_ACCEPTED`；期间被 PATCH 改了版本则为 `VERSION_CONFLICT`。不再把重复接受当成幂等成功。 |

接受时，`status: DRAFT → ACTIVE` 与唯一一条 `schedule.accepted` Outbox 事件在同一数据库事务提交。PATCH 使用数据库层乐观锁，先开始的旧编辑不能在接受成功后把状态覆盖回草稿。

### 学习进度与按剩余工时重排（本次新增）

「排期与学习进度」页面按北京时间周（周一至周日）读取已有排期；没有排期时可选择可用时间生成草稿，再点击「接受排期」。**只有 ACTIVE 排期能记录学习反馈**，草稿和未来时间块都不能提交。

| 接口 | 说明 |
| --- | --- |
| `GET /api/schedules?week=YYYY-MM-DD` | 读取当前浏览器在该周的排期（无排期时返回 `schedule: null`）。 |
| `GET /api/schedules/:id/progress` | 返回当前周时间块的反馈、任务跨周汇总和 `scheduleVersion / progressVersion`。 |
| `PUT /api/schedules/:id/items/:itemId/progress` | 传入 `{scheduleVersion, revision, actualMinutes, remainingMinutes, status, confirmCompleted?, now?}`。`status` 为 `partial / done / skipped`，`actualMinutes` 为 0–1440 的整数，`remainingMinutes` 为 0–480；已完成剩余必须为 0，本次未做实际必须为 0。首次 `revision=0`，修改旧反馈时递增；同内容重提不会重复计入，旧版本返回 409。`confirmCompleted: true` 用于确认修改已完成任务。 |
| `POST /api/schedules/:id/recover/preview` | 传入 `{scheduleVersion, progressVersion, taskId, remainingMinutes, now?}`。只读预览：保留未来已锁定块和未来已排时间，只计算还需追加的差额、将要移除并重排的目标任务未锁定未来块、缺口与风险，不修改排期。 |
| `POST /api/schedules/:id/recover/confirm` | 同上请求体。确认后生成新版本、写入任务新的剩余工时需求；保留原排期历史；版本或进度版本变化返回 409。 |

- 每个时间块的 `actualMinutes` 填“这个块累计投入了多少”，不是“本次新增多少”；再次保存会覆盖该块旧反馈。修改已完成任务、或重排已完成任务时必须由前端显式确认。
- **剩余工时**是“从现在起完成整个任务还需要投入的总分钟数”，包含已排在未来的时间块，不能简单用“计划时长 − 累计实际”推算。任务跨周汇总时，累计实际取所有 ACTIVE 排期的有效反馈之和，剩余工时和状态取“时间块结束时间最晚”的一条反馈；之后补改较早周的记录只增加累计实际，不会覆盖较晚周次的剩余工时。
- `apps/api/progress/history.js` 暴露 `listCompletedTasks(db, owner)` 供后续排期/重排使用：每个任务只返回一行，跨周、重排和调整反馈不会重复；只返回最近有效状态为“已完成”、有实际投入且保留规则基线（`baseEstimateMin`，兼容旧版 `estimateSource='rules'` 的 `estimateMin`）的任务；手动估时、缺少规则基线、只标记“本次未做”或实际投入为 0 的不纳入。排期生成时会过滤已完成任务，因此已完成的作业不会在后续周次再次排入。
- 与组员 B 的接口字段为 `{assignmentId, taskId, course, title, baseEstimateMin, actualMinutes, completedAt}`。完整浏览器验收步骤见 [学习进度与重排使用指南](docs/学习进度与重排使用指南.md)。

### 提醒规则、投递与恢复（UC-07、UC-08、UC-13）

提醒只从 `ACTIVE` 计划生成。默认规则：

- 每个作业截止前 `1440`、`60` 分钟各一条（`deadline`）；
- 每个已排时间块开始前 `10` 分钟一条（`task_start`）；
- 通道顺序 `webpush → email → in_app`；`in_app` 永远保留在最后作为降级；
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
| `REMINDER_EMAIL_URL`、`REMINDER_EMAIL_TOKEN` | 未配置 | 邮件网关地址与可选 Bearer Token |
| `REMINDER_HTTP_TIMEOUT_MS` | `8000` | 单次通道超时 |
| `REMINDER_MAX_ATTEMPTS` | `3` | 每个通道最大尝试次数 |
| `REMINDER_RETRY_BASE_MS` | `1000` | 每次失败写 `next_attempt_at` 的指数退避基数；BullMQ 按该时间延迟 |
| `REMINDER_LEASE_MS` | `30000` | Reminder 投递租约，过期后可由恢复扫描接管 |
| `WORKER_TICK_MS` | `60000` | Worker 扫描/转发周期，最小 1000 |
| `WORKER_CONCURRENCY` | `4` | 事件 Worker 并发数 |
| `REDIS_URL` 或 `REDIS_HOST/REDIS_PORT/REDIS_PASSWORD/REDIS_DB` | `127.0.0.1:6379` | BullMQ Redis 连接 |

Webhook 请求体为 `{type:"reminder.delivery", channel, attempt, idempotencyKey, reminder}`，其中 `reminder` 只含白名单字段 `id, kind, assignmentId, taskId, itemId, course, title, referenceAt, triggerAt, leadMinutes`。**不会发送 `owner`、`scheduler_owner` Cookie 值、排期 ID 或其他内部投递状态**。`Idempotency-Key` 请求头为 `reminderId:channel`；返回任意 2xx 视为通道接受，408/429/5xx 可重试，其余 4xx 视为该通道永久失败并转下一通道。

当前 Web 界面覆盖导入与确认、排期生成与接受、学习进度记录和按剩余工时重排；提醒的后端规则、持久化、HTTP API 与 Worker 已补全，尚未新增提醒页面。应用内兜底数据可从 `GET /api/reminders` 读取；`in_app` 适配器接受后状态为 `FALLBACK_DELIVERED`。

## 验证

```sh
npm test
npm run build
```

默认 `npm test` 使用内存 PGlite，共 70 项测试，其中 67 项通过、3 项 PostgreSQL 集成测试按环境跳过（未配置 `TEST_DATABASE_URL` 时）。新增学习进度/重排测试位于 `apps/api/progress.test.js` 与 `apps/api/progress.http.test.js`。若 Docker Compose 已启动，可用真实 PostgreSQL 16 再跑并发测试：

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
