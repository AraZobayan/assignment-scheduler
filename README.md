# 智能作业排期与提醒助手

把课程作业说明转成可核对的任务，根据空闲时段生成排期草稿，学生接受后按计划提醒。首个提交提供 Web、API 和独立 Worker 的开发入口。业务功能从下列三项任务开始。

## 本地启动

安装 Node.js 24 和 npm，克隆仓库后在根目录执行：

```sh
git clone https://github.com/AraZobayan/assignment-scheduler.git
cd assignment-scheduler
npm ci
npm test
npm run build
```

分别在两个终端运行 `npm run dev:api` 和 `npm run dev:web`。打开 http://localhost:5173，点击「填入示例 → 解析说明」，修改作业名称后点「确认入库」。刷新后从「已导入作业」核对保存结果。API 进程健康端点为 `GET /api/health`。

### 作业导入与确认（UC-01、UC-03）

每次导入一份作业。可手填、粘贴说明或邮件正文，也可在浏览器读取 TXT、MD、DOCX、带文字层的 PDF 和 EML。文件上限 5 MB，PDF 上限 50 页。对于包含多项作业的大纲，先在文本框里保留本次作业的内容，最多 12000 字。

本地规则识别带标签的字段和明确的年月日、时分。置信度是规则匹配强度或模型返回的分数，低于 80% 的候选项和缺失的必填项会标黄。取消会删除草稿，保留输入框中的文字供修改。确认后才会生成可供排期使用的作业。

开发环境默认用 PGlite 保存到 `.data/assignments`。可在启动 API 前设置 `DATABASE_URL=postgresql://scheduler:local-dev-only@127.0.0.1:5432/scheduler` 连接下方 Compose 中的 PostgreSQL。开发版使用浏览器的 HttpOnly Cookie 区分用户，联调请保持同一主机名和 Cookie。接入账号系统时将 `req.owner` 绑定到已登录用户。

可选 AI 解析由 API 进程读取环境变量 `IMPORT_AI_URL`（完整的 Chat Completions 兼容地址）、`IMPORT_AI_MODEL` 和 `IMPORT_AI_KEY`。配置地址和模型后，页面会提供勾选项。勾选后服务端会遮盖常见的姓名、学号和邮箱标记，再发给模型。总超时 8 秒，最多重试一次，失败时切换到本地规则。

| 接口 | 请求及响应 |
| --- | --- |
| `POST /api/imports` | 传入 `{source, text, useAI}`。来源取 `text / email / file / manual`，手填可省略正文。返回 `sessionId`、7 天有效期、解析方式和含原文依据的候选字段。 |
| `DELETE /api/imports/:id` | 取消未确认的草稿。 |
| `POST /api/imports/:id/confirm` | 传入 `{fields: {course, title, deadline_at, deliverable, constraints}}`，仅 constraints 选填。时间使用北京时间 `YYYY-MM-DDTHH:mm`。首次写入返回 201，同内容重试返回 200，冲突返回 409，会话失效返回 410。 |
| `GET /api/assignments` | 读取当前浏览器的已确认作业。排期端取 `assignments[]` 的 `id, course, title, dueAt, deliverable, constraints`，其中 `dueAt` 为 UTC ISO 时间。字段来源及修正保存在 `parsedFields` 和 `corrections`。 |

开发后台任务时，先启动 Docker，再运行：

```sh
docker compose up -d --wait
npm run dev:worker
```

另开终端执行 `npm run queue:probe`，核对生产端的作业 ID 与 Worker 的 `Probe processed` 日志。探针使用专用开发队列。PostgreSQL 在 localhost:5432，数据库及用户名均为 scheduler，本地密码见 compose.yaml。Redis 在 localhost:6379。用 `docker compose stop` 停止基础服务并保留数据。

## 三人并行开发建议

| 首轮任务 | 入口与设计依据 | 第一个可验收结果 |
| --- | --- | --- |
| 作业导入与字段确认 | apps/web、apps/api；D06、D09 | 粘贴说明后展示字段依据，允许手改；模型不可用时可手填。确认后才创建作业。 |
| 排期与草稿接受 | apps/api；D07、D10、D15 | 用固定样例生成无冲突时间块，列出排不下的工时；调整保留固定块，接受时校验草稿版本。 |
| 提醒、持久化与恢复 | apps/worker、PostgreSQL；D02、D12 | 接受排期时在同一事务写业务记录与 Outbox；后台转发并幂等消费，重启后补扫到期提醒。 |

先约定已确认作业、草稿版本与草稿接受事件的字段，再分别开功能分支提交 PR。首轮联调用一份作业说明贯穿三项任务。后续接入日历写入与撤销（D11、D13）及小组会议表决（D17）。外部写入和小组通知各自需要用户确认；日历调用结果未知时先对账。

## 架构与资料

Web 使用 React 19、TypeScript 和 Vite。Fastify 5 承载模块化单体 API，路由调用应用服务，排期规则放在领域层。AI、日历、通知与存储通过端口接入。长任务由独立 Worker 执行，目标设计以 PostgreSQL 为业务事实来源，Redis 7 与 BullMQ 承担投递。当前 Compose 用于本地开发，生产部署拓扑见 D05。

- [软件需求规格说明书](docs/SRS.docx)
- [修订版系统设计说明书](docs/system-design.pdf)，第 3 章给出架构决策，第 6 章记录需求修订。
- [设计模型索引](docs/models/00_模型清单.md)，包含可编辑模型、时序图和界面原型。
