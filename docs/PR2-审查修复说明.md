# PR #2 审查问题修复说明

对应分支：`fix/pr-2-review`（基于 PR #2 head `0c1335f`，并合入当时的 `main` / PR #3 `78d60a5`，保留排期周范围、规则估时、手动移动自动锁定等服务端修复）。

## 一、问题 1：并发编辑把已生效计划覆盖回草稿

### 原实现为什么会出错

`ScheduleService.patch()` 先 `get()` 读 DRAFT v1，在内存中改成 v2，最后调用 `PgScheduleRepository.save()`。原 `save()` 是 `INSERT ... ON CONFLICT (id) DO UPDATE`，`SET status = EXCLUDED.status`，没有检查读取时的版本或当前状态。

因此下面时序会稳定重现问题：

1. 编辑请求读到 DRAFT v1 并算出 v2；
2. 接受请求的条件更新成功，数据库变成 ACTIVE v1，同时在 Outbox 写入 `schedule.accepted`；
3. 旧编辑请求随后执行无条件的 UPSERT，把 ACTIVE 覆盖为 DRAFT v2；
4. 数据库看起来又是草稿，但后台已经收到计划生效事件。

### 修改方法

- 在 `PgScheduleRepository.save(record, { expectedVersion, expectedStatus: 'DRAFT' })` 中改为单条条件 UPDATE：

  ```sql
  UPDATE schedules
     SET status = $1, version = $2, ...
   WHERE id = $8 AND owner_id = $9 AND status = 'DRAFT' AND version = $11
  RETURNING *
  ```

  返回 0 行时向服务层返回 `null`；服务层重新读取记录并返回 409（ACTIVE 时为 `SCHEDULE_NOT_EDITABLE`，版本变化时为 `VERSION_CONFLICT`），绝不返回一个没有落库的新版本。

- `save` 现在必须提供 `expectedVersion`；不再允许没有条件的覆盖写。
- `generate()` 改用独立的 `create()`：`INSERT ... ON CONFLICT DO NOTHING RETURNING id`，只创建不覆盖，并发的同一 owner/week 请求由 `(owner_id, week)` 唯一约束裁决。
- `patch()` 在副本上组装下一版本；数据库更新成功后才返回该副本。`MemoryScheduleRepository` 也实现同样的 `create / save(expectedVersion) / acceptWithOutbox` 语义，单元测试不会掩盖数据库问题。
- 相关代码：`apps/api/schedules/repository.js`、`apps/api/schedules/service.js`，回归用例：`apps/api/schedules.persistence.test.js`、`apps/api/postgres.integration.test.js`。

## 二、问题 2：PGlite 并发接受返回成功但被回滚，以及 409 语义不统一

### PGlite 根因

PGlite 是单连接 WASM PostgreSQL。原来的 `acceptWithOutbox()` 用同一个连接手工交错执行 `BEGIN → UPDATE → INSERT → COMMIT/ROLLBACK`。多个请求并发时语句会串到另一事务里，出现“调用方收到成功，但另一个事务的 ROLLBACK 把已提交的数据撤掉”，最终 ACTIVE 为 0、Outbox 也可能为 0。

### PGlite / PostgreSQL 统一事务实现

新增 `apps/api/database.js`，统一提供 `query(sql, params)`、`transaction(callback)` 和 `close()`：

- PGlite：调用 `raw.transaction(tx => callback(tx))`，使用 PGlite 自己的互斥事务队列，不能在连接上手工 `BEGIN/COMMIT`；
- PostgreSQL：从 `pg.Pool` 取独立客户端，`BEGIN → callback(client) → COMMIT`，失败 `ROLLBACK`，最后 `release()`。

`acceptWithOutbox()` 在同一事务中执行：

1. 条件 UPDATE：`WHERE id = $1 AND owner_id = $6 AND status = 'DRAFT' AND version = $5`；
2. 只有 UPDATE 返回该排期，才插入唯一一条 `schedule.accepted` Outbox；
3. Outbox 插入异常或事件键冲突时抛错，使状态更新一起回滚；提交成功后才返回 `{ applied: true }`。

Outbox 增加 `event_key` 唯一索引（`schedule.accepted:<scheduleId>:<version>`）；新表直接创建完整列，旧 PR #2 的 outbox 表会通过 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`、回填 `event_key` 后加非空/唯一约束，原数据不丢。

### 响应语义统一为 D10

设计要求是“同版本并发接受恰好一次成功，其余 409”，不是幂等返回成功。现在：

- 只有仍是 DRAFT 且 `body.version === record.version` 的请求能进入条件 UPDATE；
- 20 个并发请求中恰好 1 个返回 200；其余 19 个重新读取当前记录后返回 409；
- 如果先成功的是接受，其余请求为 409 `SCHEDULE_ALREADY_ACCEPTED`；
- 如果先成功的是编辑，接受请求为 409 `VERSION_CONFLICT`（或 `SCHEDULE_NOT_EDITABLE`）；
- 顺序重复接受同版本同样返回 409，不再返回成功。

对应测试：

- `apps/api/schedules.persistence.test.js`：PGlite 下 20 次并发接受、20 次并发编辑、确定性复现“接受先提交，旧 PATCH 后保存”；
- `apps/api/postgres.integration.test.js`：用真实 PostgreSQL 16 重跑 20 次并发接受和接受/编辑竞争；
- `apps/api/http.integration.test.js`：通过真实 Fastify HTTP 路由，20 个请求的状态码严格为 `[200, 409 × 19]`。

## 三、问题 3：自动化测试失败

### 根因与修复

1. **路由测试 mock 对象缺 `addHook`**：持久化仓库在插件初始化阶段打开并注册 `onClose`，但 `createHarness()` 没有 `addHook`。补齐 `addHook('onClose', ...)`、`close()`，也补上提醒路由需要的 `put()`；并在每个用例通过 `t.after(() => app.close())` 关闭 PGlite。
2. **`service.get` / `service.patch` / `service.accept` 改成异步后仍按同步调用**：所有调用改为 `await`；异步拒绝一律用 `await assert.rejects(...)`，不再使用会吞掉 Promise 的 `assert.throws(...)`。
3. **旧测试把“接受幂等成功”当成约定**：按 D10 改成第二次接受必须 409 `SCHEDULE_ALREADY_ACCEPTED`。
4. **测试脚本覆盖 Worker**：`package.json` 的 `test` 改为运行 `apps/api/*.test.js` 和 `apps/worker/*.test.js`，并使用 `--test-isolation=none` 避免 Windows 沙箱/部分终端下 `node --test` 再派生测试子进程时的限制；测试文件彼此独立、均使用随机 UUID owner 或内存库。

## 四、问题 4：补齐提醒模块

新增 `apps/api/reminders/` 与 `apps/api/outbox/`，并重写 Worker 主入口。现在不是只有 `probe`。

### 1. 提醒规则计算与持久化

- `reminders/rule.js`：纯函数规则引擎。
  - 默认截止前 `1440` / `60` 分钟（`leadMinutes`），时间块开始前 `10` 分钟（`startLeadMinutes`）；
  - 有限范围、类型、通道集合校验；`leadMinutes` 去重降序；
  - 支持 `quietHours {start, end, timeZone}`，落在免打扰时段的触发时刻顺延到该时段结束；
  - `channels` 中 `in_app` 自动保留在最后，作为最终兜底；
  - 生成稳定去重键和目标时刻，输出可直接落库的候选列表。
- `reminders/service.js`：
  - `getSettings / updateSettings` 将规则保存到 `reminder_settings`（settings JSONB + version）；规则更新按业务提醒 occurrence 做增量对账（第五轮最终方案，见第十节），不删除在途记录，也不清空失败日志与重试状态；
  - `scan()` / `materializeSchedule()` 只读 ACTIVE 计划，在事务内写 `reminders` 与 `reminder.created` Outbox；`dedupe_key` 唯一，重复扫描 `ON CONFLICT DO NOTHING`；
  - `list / ack / mute`：owner 隔离；`ackedAt` 是独立字段，静音仅改状态为 `MUTED`。
- 数据表（`reminders/schema.js`）：`reminder_settings`、`reminders`、`reminder_deliveries`。保存规则快照（channels JSON）、触发时刻、参考时刻、提前量、状态、尝试次数、下次重试时间、租约、投递通道、最后错误与确认时间。投递日志按 `(reminder_id, channel, attempt_no)` 唯一。

### 2. Outbox 事件转发

- `outbox/relay.js` 的 `OutboxRelay.dispatchPending()`：
  - 事务内用带过期时间的 `locked_at / locked_by` 领取（PostgreSQL 下 `FOR UPDATE SKIP LOCKED`，PGlite 事务互斥）；
  - 到 `available_at` 才转发；BullMQ `jobId` 固定为 Outbox 记录的 UUID；
  - 入队成功才写 `dispatched_at`；入队失败释放锁，保留 `last_error`，下一 tick 重试；
  - 崩溃只会导致至少一次重投，不会丢失未入队事件。
- 事件类型：`schedule.accepted`（接受事务里同写）和 `reminder.created`（提醒物化事务里同写），均带唯一 `event_key`。

### 3. BullMQ Worker 幂等消费

- `apps/worker/processor.js` 是可直接测试的事件处理器：
  - `schedule.accepted` → `materializeSchedule`（唯一键保证重放不重复建提醒）；
  - `reminder.created` → `DeliveryService.deliver`（终态记录直接返回，不再调用通道）；
  - 可重试失败或免打扰顺延时先通过 `job.moveToDelayed(next_attempt_at, token)` + `DelayedError` 精确延期（新旧队列任务一致），自定义 `backoffStrategy` 作为兜底。
- `apps/worker/main.js` 同时运行事件 Worker 与原有 `development-probe` Worker；创建 `assignment-events` 队列、OutboxRelay、ReminderService、DeliveryService，注册 `completed/failed/error` 日志与优雅关闭。
- 队列：`OUTBOX → BullMQ(assignment-events) → Worker`；Redis 只是投递通道，不是唯一事实来源。

### 4. 重启恢复扫描

- Worker 启动时立即执行一次 tick，此后按 `WORKER_TICK_MS` 周期执行：
  1. `reminderService.scan()`：从 ACTIVE 计划补齐遗漏提醒和 Outbox；
  2. `relay.dispatchPending()`：转发未转发 Outbox；
  3. `relay.recoverDueDeliveries()`：按 `reminders.status='PENDING' AND next_attempt_at <= now AND 租约空闲` 找回业务上仍待投递的提醒，用原 Outbox UUID 作为 jobId 幂等补投。若旧 job 处于 failed/completed，会先移除再补；若在 delayed 且数据库已到期，会 `promote()` 回 waiting；waiting/active 保持原任务。
- 因此进程重启或 Redis 数据丢失后，已持久化的待投递提醒可以恢复；重复的 `schedule.accepted` / `reminder.created` 不会重复建业务提醒，也不会再次调用已进入终态的通道。

### 5. 提醒投递、失败重试与降级

- `reminders/delivery.js`：
  - `webpush` / `email` 是通用 JSON webhook 适配器（`REMINDER_WEBPUSH_URL` / `REMINDER_EMAIL_URL` 及可选 `_TOKEN`）；`in_app` 始终可用，作为最终兜底；
  - 每个通道对 408/429/5xx 或网络错误可重试（默认 3 次、指数退避，并把真实 `next_attempt_at` 作为 BullMQ 绝对延期时间）；其它 4xx 为永久失败，立即转下一通道；
  - 数据库领取条件校验 `next_attempt_at <= now`，未到期的旧队列任务不会被提前发送；
  - 状态：`PENDING → DELIVERED`（主通道接受）、`FALLBACK_DELIVERED`（降级通道接受）、`MUTED`（用户静音）、`SUPERSEDED`（规则停用，可恢复）、`FAILED`（全通道失败）；`retry_at`、`quiet_until`、`next_attempt_at`、`attempts`、`last_error`、`delivered_channel`、`delivered_at` 与日志都持久化；
  - 以 `lease_until` 租约领取；租约过期可被恢复扫描接管；
  - HTTP 请求带稳定 `Idempotency-Key`，但按设计只承诺至少一次，不把通道接受说成用户已读，也不承诺外部恰好一次。
- Webhook 如未配置，该通道视为不可用并立即降级；这样本地无外部服务时仍能通过 `in_app` 看到真实状态 `FALLBACK_DELIVERED`。

## 五、额外必须说明的修改

### 共享数据库与身份

- 原 API 中导入存储和排期存储各自打开 PGlite 目录，多个 PGlite 实例看不到彼此的写入并可能用旧快照覆盖文件。`createApp()` 现在通过 `apps/api/database.js` 只打开一个数据库适配器，imports、schedules、reminders 共用它。
- `apps/api/identity.js` 将 `scheduler_owner` Cookie 的生成/读取放到根作用域 hook：导入、排期、提醒使用同一个 owner；Fastify 插件各自封装 hook 时不会再产生两套身份。PGlite 与 PostgreSQL 的 `schedules.owner_id` 保持 UUID 类型。
- imports 的 SQL 仍保留原有表结构，但存储层改为接收共享 database；所有查询、清理定时器与 `onClose` 关闭行为保持。

### 测试与构建

- 首轮新增 18 项提醒/恢复/并发测试与 2 项 PostgreSQL 可选集成测试；第二轮再补 5 项；第三轮补 8 项升级/延期/时区回归测试；第四轮补 3 项在途/重试状态/旧队列任务测试；第五轮补 3 项规则恢复/通道刷新/时间拆分测试及 1 项 PostgreSQL 并发测试。
- `npm test`：57 项通过，PostgreSQL 可选 3 项跳过；设置 `TEST_DATABASE_URL` 后 60 项全部通过。
- `npm run build`：`tsc --noEmit` 与 Vite 生产构建通过。
- 已用 `docker compose up -d --wait` 启动真实 PostgreSQL 16 / Redis 7，运行 API + Worker 端到端：接受排期后 Worker 经 BullMQ 处理，未配置外部通道时两条即时提醒落为 `FALLBACK_DELIVERED` / `in_app`，一条未来提醒保持 `PENDING`。

## 六、应用这些改动

本地完整代码在 `assignment-scheduler` 目录的 `fix/pr-2-review` 分支。若要把更新写回原 PR 分支：

```sh
git push origin fix/pr-2-review:feat/schedules-persistence
```

不要再用旧 PR #2 的 `apps/api/schedules/repository.js` 覆盖本分支；它包含数据库迁移、条件更新和 PGlite 事务修复。升级已有数据库无需手工删表：启动时 `openDatabase()` 会执行幂等建表及 `outbox` 旧列回填。

> 范围说明：本次补齐的是提醒的后端规则、持久化、HTTP API 和 Worker；Web 端尚未新增提醒页面。外部 Web Push/邮件通过通用 webhook 接入，未配置时使用应用内兜底并由 `GET /api/reminders` 提供数据。

## 七、第二轮审查反馈修复

### 1. 外部通知不再接收 owner 身份凭据

原 `DeliveryService` 把内部 `reminderView(row)` 直接交给通知适配器，其中包含 `owner`；通知网关因此拿到了与 `scheduler_owner` Cookie 相同的身份值。这是不必要的凭据外泄。

现在在 `reminders/service.js` 增加 `reminderNotificationView(row)`，由 `DeliveryService` 调用通道时传入。它采用**白名单投影**，只有 `id, kind, assignmentId, taskId, itemId, course, title, referenceAt, triggerAt, leadMinutes`，不包含 `owner`、排期 ID、版本、ACK 或投递重试等内部字段。以后内部视图新增字段也不会自动泄漏。对应 HTTP 测试会校验实际发送的 JSON 不含 owner 或 scheduleId。

### 2. 同一作业跨周不再重复截止提醒

原截止提醒去重键包含 `scheduleId + scheduleVersion`，同一份已确认作业分别进入两个不同周的 ACTIVE 计划后，自然键不同，会生成并投递两条相同截止提醒。

现在 `reminders/rule.js` 中：

- `deadline` 自然键改为 `owner + assignmentId + dueAt + leadMinutes + 主通道`，不包含排期 ID/版本；
- `task_start` 自然键为 `owner + item.id + taskId + 开始时刻 + startLeadMinutes + 主通道`，仍按真实时间块去重。

数据库的 `reminders.dedupe_key` 唯一约束继续保证并发扫描/事件重放时只有第一条写入、只有第一条 Outbox 事件。测试创建两个不同周且都包含同一作业的 ACTIVE 计划，确认两条截止提前量规则各一条提醒、两处不同周时间块各有一次开始提醒，并实际投递验证调用次数。

### 3. 在真正投递时再次检查免打扰

原 `computeReminderTrigger` 只围绕“原定触发时刻”处理免打扰：若原定 21:30 不在免打扰内，23:00 才被接受/恢复扫描时就会立即补发，尽管 23:00 已在 22:00–08:00 窗口内。

`reminders/rule.js` 新增纯函数 `deferForQuietHours(time, quietHours)`。`DeliveryService.deliver()` 取得租约后、调用任何通道前读取当前规则；如果当前时刻在窗口内，不调用通道、不增加 attempts、不写投递失败日志，只把 `next_attempt_at` 设为窗口结束并释放租约，返回 `status: 'deferred'`。Worker 把它作为可重试错误交回 BullMQ；到窗口结束后再次投递前会重新判断当前规则。正常到期作业、人工补投和重启恢复共用这一检查。

### 4. BullMQ 重试延迟与数据库 next_attempt_at 对齐

原 `EVENT_JOB_OPTIONS` 固定使用 BullMQ 内置指数退避 `{type:'exponential', delay:1000}`，没有读取 `REMINDER_RETRY_BASE_MS` 和数据库的 `next_attempt_at`；例如配置 60 秒，首次 503 后约 1.1 秒就重试。

现在：

- `reminders/delivery.js` 计算并持久化 `next_attempt_at`（从 `REMINDER_RETRY_BASE_MS` 起指数退避；免打扰取窗口结束）；
- `apps/worker/processor.js` 的最终实现（第四轮）先调用 `job.moveToDelayed(Date.parse(retryAt), token)` 并抛 `DelayedError`，不再依赖入队时的 backoff；同时保留 `retryAfterMs` 作为无法手动延期时的兜底；
- `apps/api/outbox/relay.js` 的 job backoff 类型为自定义 `database-retry-at`；
- `apps/worker/main.js` 给事件 Worker 配置 `settings.backoffStrategy = createRetryBackoff()`，只在兜底路径或非提醒事件异常重试时使用。

因此 BullMQ 的延迟与数据库 `next_attempt_at` 使用同一时刻。第二轮曾用真实 Redis/BullMQ 验证新任务的 `retryAfterMs=60000` 会保持 delayed；第四轮进一步验证了入队时带旧 `exponential 1s` 配置的任务也按数据库时间延期（见第九节）。

还用真实 API + Worker 跑了第二轮端到端场景：配置 `REMINDER_RETRY_BASE_MS=60000` 并让模拟 Webhook 对首轮请求返回 HTTP 503。两条即时提醒在首轮失败后 3.5 秒仍为 `PENDING`、`attempts=1`、`next_attempt_at - updated_at=60000ms`，Webhook 调用次数没有增加；抓到的请求只含 10 个展示字段，没有 `owner` 或 `scheduleId`。验证结束后已清理 Docker 测试容器和卷。

## 八、第三轮审查反馈修复

### 1. 旧 `dedupe_key` 与旧 Outbox 的升级迁移

第二轮的跨周去重改了键格式，但已存在的旧行仍保留带 `scheduleId/scheduleVersion` 的旧键。新扫描只会对新键 `ON CONFLICT`，导致同一业务提醒出现“旧 DELIVERED/旧 PENDING + 新 PENDING”，并可能重发。

现在新增 `apps/api/reminders/migrations.js`，`openDatabase()` 在执行完幂等 schema 脚本后、返回数据库适配器前运行 `runReminderMigrations(adapter)`：

- `schema_migrations` 表保存迁移名；`INSERT ... ON CONFLICT DO NOTHING RETURNING` 原子认领迁移，整个迁移与认领记录在同一事务提交，重复启动不会重复执行；
- 迁移读取所有 reminders，用 `canonicalReminderDedupeKey(row)` 从数据库字段重建当前业务键，既覆盖旧 deadline 键，也覆盖旧 task_start 键；
- **保留原 reminder.id**，因此旧 Outbox 的 `aggregate_id`、`event_key=reminder.created:<id>` 与已有 BullMQ jobId 都不变；旧 PENDING 行继续关联原来的 Outbox，不会丢事件；
- 若旧数据已经产生同一业务键的多条记录：优先保留 `DELIVERED/FALLBACK_DELIVERED`，其次保留当前规范格式的 PENDING；其余 PENDING 改为 `MUTED`，清空 `next_attempt_at/lease_until`，删除其全部 `reminder.created` Outbox（已入队的旧 job 将来执行也只会看到 MUTED/no-op）。终态重复行保留作审计，若与 canonical 键冲突则改为稳定的 `superseded:<id>` 键；
- 迁移失败会回滚规范化和迁移记录，启动失败不会让应用带着半迁移状态运行。

`apps/api/reminders.migration.test.js` 覆盖：真实关闭并重新打开数据库（升级启动路径）的旧 DELIVERED；旧 PENDING 原 id/原 Outbox 保留且仅投递一次；旧-旧重复；旧 DELIVERED 与中间版本的新格式 PENDING 碰撞；重复启动迁移 applied=false。

### 2. 设置更新时处理延期中的 PENDING（第四轮已替换为增量对账）

第三轮曾把“删除该 owner 的所有 PENDING 并重建”作为修复，解决了旧 `trigger_at > now` 条件漏掉延期行的问题；但第四轮审查指出该方案会打断正在投递的记录并清空无关提醒的失败日志/重试状态。该方案现已完全移除，当前实现是按业务 occurrence 增量对账（详见第九节），代码中不存在整批删除 PENDING 的路径。

### 3. DST 春季前拨/秋季回拨的免打扰结束时刻

原 `deferForQuietHours()` 把“本地时钟分钟差 × 60000”直接加到 UTC 时间戳。纽约 2027-03-14 春季前拨日，22:00 EST 进入 22:00–08:00 免打扰，旧算法加到 13:00Z（09:00 EDT），晚了一小时；正确结束时刻是 12:00Z（08:00 EDT）。

现在 `reminders/rule.js` 先按墙上时钟得到候选结束点，再用真实 UTC 分钟校验：若候选仍处于免打扰（秋季回拨少走一小时）就向后找到第一个离开窗口的时刻；若候选已经离开窗口（春季前拨多走一小时）就向前回退到窗口结束边界。`localMinuteOfDay` 也缓存 `Intl.DateTimeFormat`。回归测试验证：

- `America/New_York` 2027-03-14 03:00Z（22:00 EST）→ `2027-03-14T12:00:00.000Z`（08:00 EDT）；
- 2027-11-07 02:00Z（22:00 EDT）→ `2027-11-07T13:00:00.000Z`（08:00 EST）。

此外在真实 PostgreSQL 16 上手工执行了旧 DELIVERED 升级验证：迁移后状态仍为 `DELIVERED`、dedupe_key 规范化、reminder id 不变、旧 Outbox 仍为 1 条、随后扫描 `created=0`、再次迁移 `applied=false`；最终 Worker 在迁移后的 PostgreSQL schema 上正常启动并进入 ready。

## 九、第四轮审查反馈修复

> 本节记录第四轮实现。第五轮又根据新审查修订了在途通道策略刷新、规则停用状态（`SUPERSEDED`）可恢复及 `retry_at`/`quiet_until` 独立计时，当前行为以第十节为准。

### 1. 设置更新改为按业务 occurrence 增量对账，不再整批删除 PENDING

第三轮使用“删除该 owner 所有 PENDING → 扫描重建”的方案。新审查复现了严重竞态：

1. Worker 已领取截止提醒、租约有效，正在等待通知网关返回；
2. 用户修改任务开始提醒的提前时间（本不应影响该截止提醒）；
3. 原实现删除全部 PENDING，连同在途截止提醒一起删除并新建；
4. 原通道发送成功，但写 `reminder_deliveries` 时外键失败；新提醒随后又发送一次。

同时，无关的任务开始设置变化会把已失败截止提醒的 attempts 从 1 清成 0、投递失败日志从 1 清成 0，并把原本 60 秒后的重试改成立即可重试。

当前 `ReminderService.reconcileForSettings()` 使用稳定业务身份（`kind + owner + 目标/时间块 + referenceAt + lead`，不含主通道和由免打扰推导的触发时刻）与已有提醒记录分组，再逐组对账：

- **正在投递**（`lease_until > now`）的 PENDING：不删除、不改配置/attempts/日志/租约；只清理同一 occurrence 的空闲重复行，并让该在途行占用当前 `dedupe_key` 以阻止扫描在投递期间插入第二条。释放租约后的成功写库可以正常完成。
- **未受影响的 PENDING**：候选的 dedupe_key、channel/channels、trigger、title 等完全一致时不执行任何 UPDATE，因此原 ID、attempts、失败日志、next_attempt_at 原样保留。只改 `startLeadMinutes` 时 deadline 群组走这条路径。
- **仍有效但配置变化的空闲 PENDING**：原地更新（新通道、新触发时刻、新去重键等），保留原 ID、attempts 和全部历史日志；`channel_index` 映射到新通道列表。已失败过的提醒（attempts > 0）保留原重试时间；新触发时刻更晚时取较晚者，保证不提前发送。从未尝试过的延期提醒（attempts = 0）才根据新规则重新计算有效到期时间，例如关闭免打扰后同一个 deferred 行立即到期。
- **新规则不再需要的空闲 PENDING**（例如旧的任务开始提前量）：置为 `MUTED` 保留历史，同时删除它的 `reminder.created` Outbox；不会清除 attempts 或日志。其旧 BullMQ job 到期执行只会返回 `muted`/no-op。
- **已投递/失败的终态记录**：如果同一 occurrence 仍需要存在，则对齐到当前候选的通道/去重键（不改变状态、attempts、投递日志和 delivered 信息），使后续扫描不会因换通道而再次创建并发送同一业务提醒；同一 occurrence 的重复终态行在键冲突时归档到 `superseded:<id>`。

对于**同一 occurrence 且因免打扰被延期**的 PENDING，`next_attempt_at` 会被原地提前，旧 Outbox 保留；Worker 每个 tick 的 `recoverDueDeliveries()` 若发现数据库已到期而相同 jobId 仍处于 BullMQ `delayed`，会调用 `job.promote()` 将其提回 waiting，再按数据库新的有效时间投递。这样既保留原记录，也解决上一轮“关闭免打扰后仍等次日 08:00”的问题。

### 2. 保留失败记录、重试次数和重试时间

`ReminderService` 不再删除其他 PENDING 记录，也不再对未受影响的记录做任何写操作。`updatePendingFromCandidate()` 只在确有差异时更新受影响字段；`suppressPending()` 仅对真正不再需要的空闲 PENDING 置 `MUTED` 并删除 Outbox，**不会删除 reminder 行及其 `reminder_deliveries`**。因此失败记录、总 attempts、`last_error`、已存在的 `next_attempt_at` 均被保留。

新增回归测试锁定两个审查场景：

- **在途截止提醒 + 修改任务开始提前量**：通知网关被 gate 暂停，期间调用 `updateSettings({startLeadMinutes:20})`，原截止提醒仍只有一个 PENDING 记录、旧 Outbox 仍在；放行后只产生一次 accepted 日志，状态 DELIVERED，没有重复提醒。
- **失败一次后 + 修改任务开始提前量**：原 deadline 提醒 ID 不变，attempts 仍为 1、失败日志仍为 1、next_attempt_at 完全一致、last_error 一致；到原重试时间允许成功，成功日志与失败日志累计为 2，不丢历史。

### 3. 旧队列任务在数据库领取时校验 next_attempt_at，并按绝对时间延期

旧版入队的 BullMQ job 保存的是当时的内置 `exponential 1s` 退避配置。仅靠 Worker 的自定义 `backoffStrategy` 无法改变旧 job 的已存 opts，因此它会在数据库 `next_attempt_at` 之前执行。

最终修复分两层：

1. `DeliveryService.deliver()` 的原子领取 SQL 增加 `AND (next_attempt_at IS NULL OR next_attempt_at <= $now)`；未到期不会领取、不会调用通知网关。若未领取后读到 PENDING 且未到期，返回 `{status:'deferred', reason:'retry_not_due', retryAt:<数据库 next_attempt_at>}`，attempts、投递日志、last_error 均不变。
2. `createEventHandler(job, token)` 对 `retry/deferred/in_progress` 统一调用 `job.moveToDelayed(Date.parse(retryAt), token)`，随后抛 BullMQ 的 `DelayedError`。这使用绝对时间，不依赖 job 自身的 backoff 类型；旧队列任务的 `exponential 1s` 也会被覆盖为数据库要求的剩余毫秒数。`retryAfterMs` 与 Worker `backoffStrategy` 保留为无法手动延期时的兜底。

真实 Redis/BullMQ 验证：要求 60 秒后重试的提醒，在首轮失败后 3.5 秒仍为 PENDING、attempts=1，Webhook 无提前调用；第四轮另将 `exponential delay=1000` 的旧任务加入真实 BullMQ 队列且数据库设置 `next_attempt_at=now+60s`，2.5 秒后 job 状态仍为 `delayed`、`job.delay≈59977ms`、`attemptsMade=0`、通知网关调用 0 次，reminder 仍为 PENDING、attempts=0、next_attempt_at 未改变。旧 delayed job 的 `promote()` 也已在真实 BullMQ 上验证 delayed→waiting。

第四轮最终测试：默认 `npm test` **54 项通过、2 项 PostgreSQL 可选测试跳过**；设置 `TEST_DATABASE_URL` 后 **56 项全部通过**；`npm run build` 通过。真实 PostgreSQL 16 与 Redis 7 测试服务已在验证后清理。

## 十、第五轮审查反馈修复

### 1. 区分规则停用与用户静音，关闭后重新启用可恢复

第四轮把所有不再需要的空闲 PENDING 直接置为 `MUTED`，因此“截止前 24h → 1h → 24h”或任务开始提醒关闭→重新开启时，原记录看起来和用户主动静音完全相同；终态 `MUTED` 又会阻止重新生成提醒。

现在新增独立状态 `SUPERSEDED`（规则变更导致停用）：

- `mute()` 仍只把用户主动静音的提醒置为 `MUTED`；`MUTED`、`DELIVERED`、`FALLBACK_DELIVERED`、`FAILED` 是阻止同一 occurrence 再生成的终态。
- 规则变更不再需要的空闲 PENDING 改为 `SUPERSEDED`，删除它的 Outbox，但保留原 ID、attempts、失败日志以及 `retry_at`/`quiet_until`。
- 后续设置重新启用同一 occurrence（如 24h 变回启用）时，`reconcileForSettings()` 找到 `SUPERSEDED` 行后**恢复原记录**：状态改回 PENDING、按当前规则更新通道/提前量/触发时间（保留原 attempts/日志，按 `retry_at` 重新计算有效时间），并重建 `reminder.created` Outbox、清空旧的 `dispatched_at/last_error`。测试同时验证同一 `deadline 24h` 和 `task_start` 的关闭→重新启用。
- 已由用户主动 `MUTED` 的同 occurrence 仍被终态规则阻止，规则关闭再开启不会擅自恢复用户静音。

### 2. 定时扫描与设置更新通过 settings 行锁串行化

第四轮的 `scan()` 事务读取旧设置后，在写入提醒前可能被并发的 `updateSettings()` 抢先提交新通道，随后旧扫描继续把旧通道提醒写入，形成同一提醒的 Web Push 与 Email 两条记录。

现在 `ReminderService.ensureSettings()` 在事务内使用 `SELECT * FROM reminder_settings WHERE owner_id = $1 FOR UPDATE`。`scan()`、`materializeSchedule()` 与 `updateSettings()` 都要先取得同一 owner 的 settings 行锁，再读取/计算/写入：

- 扫描先取得锁：它用旧设置生成并提交提醒；设置更新必须等待，之后以最新设置对账，把刚写入的提醒原地改成新通道，不会产生第二条。
- 设置更新先取得锁：扫描的 `SELECT ... FOR UPDATE` 在锁释放后返回最新行，按新规则计算，不会写入旧规则提醒。

`apps/api/postgres.integration.test.js` 新增真实 PostgreSQL 16 并发测试：在 `insertPlanned()` 前暂停已读取旧 Web Push 设置的扫描事务；启动改为仅 Email 的 `updateSettings()`；确认设置更新在扫描提交前没有完成，释放扫描后最终只剩两条（两门样例作业各一条）Email `deadline lead60` 提醒，且已删除所有旧 Web Push 提醒；再次 scan 新增 0。

### 3. 在途投递失败后重新读取并应用最新通知通道

第四轮为了保护在途提醒不修改其通道快照。结果 Web Push 正在发送时用户改成仅 Email，Web Push 失败后仍按旧 `channels` 重试 Web Push。

现在：

- `reconcileForSettings()` 对仍在租约内的 PENDING 调用 `updateInflightPolicy()`：只更新 `channel / channels / channel_index / dedupe_key`，**不删除、不改 attempts、投递日志、租约、`retry_at`、`quiet_until`、`next_attempt_at`**；`channel_index` 会映射到新通道列表（主通道改变则从新主通道开始）。
- `DeliveryService.deliver()` 在任意外部通道失败后、决定“重试或切换通道”之前，重新从数据库读取 reminder 的最新通道策略。若最新活动通道与刚失败的旧通道不同，记为 `policySwitched`：可重试失败仍按该通道本轮失败写入 retry_at 并安排下次重试；永久失败/次数耗尽则直接从最新策略通道继续。
- 真实模拟：Web Push 被 gate 暂停，期间设置只允许 Email 后放行并令 Web Push 抛错；第一次结果仍记录 `webpush` 失败且返回 retry，数据库提醒已是 `['email','in_app']`；到 retry 时间第二次使用 Email 成功，调用序列严格为 `webpush → email`，不会再次调用 Web Push。

### 4. 失败重试时间与免打扰延期时间拆分

第四轮把失败退避与免打扰顺延都写入同一个 `next_attempt_at`：首次失败安排 60 秒后重试，重试时落入 22:00–08:00 免打扰后又把 `next_attempt_at` 推到次日 08:00；22:05 用户关闭免打扰时，系统无法知道原来的 `retry_at`，继续错误等待 08:00。

现在 reminders 增加由 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` 兼容升级的两个字段：

- `retry_at`：失败退避决定的最早重试时刻；
- `quiet_until`：实际投递时落入免打扰而顺延到的窗口结束时刻；
- `next_attempt_at`：实际领取门控时间，由有效触发、`retry_at`、`quiet_until` 计算（不再作为唯一原因字段）。

具体规则：

- 可重试失败：`retry_at = now + backoff`、`quiet_until = NULL`、`next_attempt_at = retry_at`。
- 实际投递处于免打扰：保留 `retry_at`，将 `quiet_until = 窗口结束`，`next_attempt_at = max(quiet_until, retry_at)`；不调用通道、不增加 attempts。
- 设置修改导致 `quietHours` 变化：对已失败 PENDING 保留 `retry_at`，丢弃旧 `quiet_until`，以 `max(新 triggerAt, retry_at, now)` 为基准按新免打扰规则重新计算有效 `next_attempt_at`（若仍在免打扰则写入新的 `quiet_until`）；未尝试过的提醒直接用新 `triggerAt`。仅改无关设置或通道时保留原 `retry_at/quiet_until/next_attempt_at`。
- 成功/最终失败会清空两个辅助时间；切到下一通道时清空退避状态并立即尝试新通道。
- 新迁移名 `2026-12-27-reminder-split-retry-and-quiet` 会把旧数据中 attempts=0 且 next 晚于 trigger 的视为旧免打扰延期、其余有 attempts 的 next 回填为 `retry_at`，与旧 schema 兼容。

新增回归：首次 Web Push 在 21:59 失败、`retry_at=22:00`；22:00 重试遇到免打扰，`quiet_until` 记到次日 00:00Z，attempts 仍为 1 且无新投递日志；22:05 关闭免打扰后 `retry_at` 仍为 22:00、`quiet_until` 清空、`next_attempt_at=22:05`，立即可投递成功。

第五轮最终测试：默认 `npm test` **57 项通过、3 项 PostgreSQL 可选测试跳过**；设置 `TEST_DATABASE_URL` 后 **60 项全部通过**；`npm run build` 通过。真实 PostgreSQL 16 与 Redis 7 测试服务已在验证后清理。
