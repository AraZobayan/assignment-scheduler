# 组员 A · 实际耗时与剩余工时反馈（P0）

## 交付目标

让学生在已生效的时间块上记录一次学习结果，查到累计投入和剩余预估，并能选择是否按剩余时间重排。负责数据库迁移、API、周计划里的反馈表单与状态展示、测试。已有的重排窗口和排期算法由主线维护，个性化估时归组员 B。

**答辩场景**　计划做 100 分钟，实际只学了 65 分钟，学生判断还要 90 分钟。保存后展示「累计 65 分钟 · 还需 90 分钟」，允许直接打开重排预览。取消重排仍保留这次反馈。不能用 100 − 65 自动得出剩余时间，也不能把时间块到点当作完成。

## 前端

1. 从 `apps/web/src/SchedulePage.tsx` 的生效时间块详情进入「记录进度」。新建 `ProgressDialog.tsx`，显示课程、任务名、计划时长、已有累计值。草稿不展示入口。
2. 选择「未完成」「已完成」或「本次未做」。输入本次实际分钟和从现在起还需的总分钟。已完成时将剩余设为 0，本次未做时将本次实际设为 0。允许实际耗时超过计划。提示剩余时间包含已排的未来时段。
3. 保存期间禁用提交。失败时保留输入，冲突时提示刷新。成功后更新周计划卡片、任务详情和再次打开时的默认值。支持更正同一时间块上的反馈，显示最近一次记录时间。状态不能只靠颜色表达。
4. 未完成时提供「预览重排」，调用现成的 `openRecovery(taskId, remainingMinutes)`。传入 90，服务端负责扣除未来时间。不要主动调用确认接口。已完成任务隐藏重排入口、从重排下拉框排除，原计划保留作历史。同步在服务端拒绝已完成任务的重排及跨周新分配，保留历史查询。

## 后端与数据约定

以下为待实现接口。沿用项目 Cookie 身份，所有查询带 owner。参考 `apps/api/database.js`、`apps/api/schedules/routes.js`、`apps/api/schedules/service.js` 和 `apps/api/timetable.test.js`。

- 建议表 `task_progress` 按 owner、scheduleId、itemId 唯一。保存 assignmentId、taskId、actualMinutes、remainingMinutes、status、revision、记录时间。服务端从生效计划校验块归属，拒绝不存在、他人、草稿和未开始的块。一个块可分多次学习，编辑时填写该块累计值，更新覆盖该块旧值。
- `PUT /api/schedules/:id/items/:itemId/progress` 接收 scheduleVersion、revision、actualMinutes、remainingMinutes、status（partial / done / skipped）。首写 revision 为 0，更新使用乐观锁，重复传同一内容不得累计两次。校验实际为 0–1440 的整数，partial 和 done 要大于 0，skipped 必须为 0。done 剩余为 0，其余为 1–480。事务内检查任务归属、计划与反馈版本，返回最新汇总。
- `GET /api/schedules/:id/progress` 按当前周的任务返回逐块记录和跨周汇总。按 owner、assignmentId、taskId 汇总，每块只取有效版本。实际分钟求和，剩余和状态取最近一次学习结果，按时间块结束时间排序，修正早期记录不能覆盖后来进度。无记录显示「未反馈」。已完成后更正需要明确二次确认。
- 保存反馈与更新排期是两个独立操作。保存不写排期版本或提醒事件。确认重排时才更新需求。给现有 `recover` 预览加入进度版本，确认时在事务内校验，反馈已变则返回 409。没有反馈仍兼容现有手填流程。不得把 `initialMin`、`remainingMin` 或已排分钟当作实际用时。

## 与组员 B 的接口

在 `apps/api/progress/history.js` 导出 `listCompletedTasks(db, owner)`。两人先用下列样例联调。每个完成任务只返回一行，跨周、重排和修改反馈都不能复制样本。排除未完成、仅跳过、缺少规则基准、零耗时和手工估时的记录。规则基准读 B 保存的 baseEstimateMin，旧数据仅在确认原始来源是 rules 时才使用 estimateMin。

```json
[{"assignmentId":"a1","taskId":"t1","course":"交互设计","baseEstimateMin":100,"actualMinutes":155,"completedAt":"2030-01-09T11:00:00Z"}]
```

## 验收

- [ ] 100 分钟的块填 65 / 90，保存并刷新仍显示 65 / 90。重试后仍为 65。改为 60 后累计为 60。
- [ ] 下一块填 95 并完成，累计 155，剩余 0。B 的接口只有一条记录。更正首块后同步更新汇总。
- [ ] 本次未做也能进入预览。还有 30 分钟未来安排时，填 90，预览只追加 60。取消后进度已保存、排期版本不变。
- [ ] 测试跨用户访问、过时版本、非法状态、未开始的块、并发保存和进度变化后再确认旧预览。提交迁移、接口测试、表单及成功状态两张截图，在项目根目录通过 npm test 和 npm run build。
