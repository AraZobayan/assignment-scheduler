# -*- coding: utf-8 -*-
"""D01-D06：C4 上下文/容器/组件、逻辑分层、部署、智能体运行时。

统一字号：TS 标题 / SS 说明。框内文字会自动换行并等比缩小以适配框高。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from canvas import (Canvas, INK, GRAY, LIGHT, LINE, BORDER, PANEL, WHITE, BLUE,
                    BLUEF, TEAL, TEALF, YELL, YELLF, RED, REDF, GREEN, GREENF,
                    PURPLE, PURPLEF, GRAYF)

OUT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TS, SS = 23, 18


def save(c, name):
    p = os.path.join(OUT, name + ".png")
    c.save(p)
    print("saved", name, c.w, "x", c.h)


# ---------------------------------------------------------------- D01
def d01():
    c = Canvas(1650, 860)
    c.box(575, 250, 500, 250, "智能作业排期与提醒助手",
          "Web 应用：读懂作业说明 → 生成排期草稿 → 按时提醒 → 小组会议\n"
          "原则：读与建议可自动，写日历/发消息必须经学生确认",
          fill=BLUEF, outline=BLUE, tcolor=BLUE, tsize=26, ssize=19)
    c.person(200, 250, "学生", "录入作业、确认排期、记录进度")
    c.person(200, 590, "教师", "发布作业说明与截止日期")
    c.box(1270, 140, 320, 120, "大模型服务", "第三方 LLM API（仅接收脱敏正文）",
          fill=GRAYF, outline=LIGHT, tsize=22, ssize=17)
    c.box(1270, 330, 320, 120, "日历服务", "Google / Microsoft 日历，OAuth 2.0",
          fill=GRAYF, outline=LIGHT, tsize=22, ssize=17)
    c.box(1270, 520, 320, 120, "消息推送服务", "Web Push / 邮件",
          fill=GRAYF, outline=LIGHT, tsize=22, ssize=17)
    c.box(560, 650, 530, 105, "邮件服务（SMTP / IMAP）", "转发作业说明到个人导入地址",
          fill=GRAYF, outline=LIGHT, tsize=21, ssize=17)
    c.arrow([(245, 250), (560, 300)], label="录入 / 确认 / 调整", lsize=17, loff=(0, -14))
    c.arrow([(560, 410), (245, 320)], label="提醒 / 建议 / 撤销入口", lsize=17, loff=(0, 18))
    c.arrow([(245, 580), (560, 455)], label="只读：作业说明与截止日期", lsize=17, loff=(0, 14))
    c.arrow([(1090, 300), (1260, 195)], label="解析请求（已脱敏）", lsize=17, loff=(0, -12))
    c.arrow([(1260, 260), (1090, 355)], label="字段 + 置信度 + 依据", lsize=17, loff=(0, 14))
    c.arrow([(1090, 390), (1260, 390)], label="只读忙闲 / 确认后写入 / 撤销", lsize=17)
    c.arrow([(1090, 465), (1260, 560)], label="提醒与小组通知", lsize=17, loff=(0, -10))
    c.arrow([(825, 650), (825, 500)], label="邮件轮询导入", lsize=17)
    c.text(825, 815, "图例：蓝色为本系统；灰色为外部系统。所有对外写入均需学生显式确认，并可单次撤销。",
           17, False, GRAY)
    save(c, "D01_C4_L1_系统上下文")


# ---------------------------------------------------------------- D02
def d02():
    c = Canvas(1650, 1010)
    c.person(150, 150, "学生", "浏览器 / 平板浏览器")
    c.box(55, 240, 380, 160, "Web 应用（SPA）",
          "React 19 + TypeScript + Vite\n表现层与导入/排期/提醒界面\n响应式布局，无原生客户端",
          fill=BLUEF, outline=BLUE, tcolor=BLUE, tsize=22, ssize=17)
    c.box(560, 240, 560, 160, "API 应用（模块化单体）",
          "Node.js 24 + TypeScript + Fastify 5\n作业采集 / 解析编排 / 排期 / 提醒 / 小组 / 日历同步\n"
          "同步请求 + 事务边界（PostgreSQL）",
          fill=BLUEF, outline=BLUE, tcolor=BLUE, tsize=22, ssize=17)
    c.box(560, 450, 560, 150, "工作进程（Worker）",
          "Outbox 转发 + BullMQ 消费（目标）\n排期批处理、提醒扫描、日历写入/对账/撤销",
          fill=TEALF, outline=TEAL, tcolor=TEAL, tsize=22, ssize=17)
    c.box(560, 660, 240, 140, "PostgreSQL 16",
          "主数据 + JSONB 快照\nOutbox / 幂等键",
          fill=PURPLEF, outline=PURPLE, tcolor=PURPLE, tsize=20, ssize=16)
    c.box(840, 660, 280, 140, "Redis 7",
          "任务队列 / 限流 / 缓存（目标）\n可重建，不是业务事实源",
          fill=PURPLEF, outline=PURPLE, tcolor=PURPLE, tsize=20, ssize=16)
    c.box(1270, 90, 330, 120, "AI 网关", "统一模型入口：提示词、schema、重试、预算",
          fill=YELLF, outline=YELL, tcolor=YELL, tsize=20, ssize=16)
    c.box(1270, 250, 330, 120, "大模型服务", "外部 LLM API（可切换供应商）",
          fill=GRAYF, outline=LIGHT, tsize=20, ssize=16)
    c.box(1270, 430, 330, 120, "日历适配器", "OAuth 令牌、忙闲读取、事件写入与撤销",
          fill=YELLF, outline=YELL, tcolor=YELL, tsize=20, ssize=16)
    c.box(1270, 600, 330, 120, "日历服务", "Google / Microsoft Graph",
          fill=GRAYF, outline=LIGHT, tsize=20, ssize=16)
    c.box(1270, 770, 330, 120, "推送适配器", "Web Push（VAPID）+ 邮件降级",
          fill=YELLF, outline=YELL, tcolor=YELL, tsize=20, ssize=16)
    c.box(1270, 920, 330, 70, "推送服务", "浏览器推送端点 / SMTP",
          fill=GRAYF, outline=LIGHT, tsize=18, ssize=15)
    c.arrow([(150, 200), (150, 240)], label="HTTPS", lsize=16)
    c.arrow([(435, 320), (560, 320)], label="HTTPS / JSON", lsize=16)
    c.arrow([(630, 660), (630, 610)], label="读 Outbox / 回写", lsize=15, loff=(92, 0))
    c.arrow([(1120, 300), (1270, 165)], label="结构化请求", lsize=16, loff=(0, -10))
    c.arrow([(1270, 205), (1120, 345)], label="JSON + 置信度", lsize=16, loff=(0, 12))
    c.arrow([(1270, 310), (1270, 250)], label="HTTPS", lsize=16, loff=(78, 0))
    c.arrow([(1120, 480), (1270, 490)], label="经确认的写请求", lsize=16)
    c.arrow([(1270, 550), (1270, 600)], label="OAuth 2.0", lsize=16)
    c.arrow([(1120, 550), (1270, 810)], label="投递任务", lsize=16, loff=(0, -12))
    c.arrow([(1270, 890), (1270, 920)], label="HTTPS", lsize=16)
    c.arrow([(565, 400), (500, 400), (500, 830), (680, 830), (680, 800)], label="事务写入", lsize=16, loff=(-124, 4))
    c.arrow([(960, 600), (960, 660)], label="队列 / 缓存", lsize=16)
    c.text(825, 985, "说明：API 应用为模块化单体，模块间通过显式接口调用；PostgreSQL Outbox 为可靠事件源，至少一次转发到 Redis/BullMQ；Worker 幂等消费，可从 Outbox 恢复。",
           16, False, GRAY)
    save(c, "D02_C4_L2_容器图")


# ---------------------------------------------------------------- D03
def d03():
    c = Canvas(1650, 1060)
    c.group(45, 60, 1560, 310, "接口层（Interface）")
    c.group(45, 395, 1560, 260, "应用层（Application）")
    c.group(45, 680, 1560, 195, "领域层（Domain）")
    c.group(45, 900, 1560, 130, "基础设施端口（Ports & Adapters）")

    c.box(90, 125, 300, 125, "REST API 控制器", "作业 / 排期 / 提醒 / 小组\n请求校验 + DTO 映射",
          fill=WHITE, outline=BLUE, tsize=21, ssize=17)
    c.box(430, 125, 300, 125, "鉴权与授权", "OIDC 会话、资源归属校验\n小组可见性规则",
          fill=WHITE, outline=BLUE, tsize=21, ssize=17)
    c.box(770, 125, 340, 125, "解析入口", "粘贴文本 / 大纲文件 / 邮件转发\n脱敏后送编排器",
          fill=WHITE, outline=BLUE, tsize=21, ssize=17)
    c.box(1150, 125, 410, 125, "写入确认闸门", "日历写入、消息发送、草稿生效\n统一二次确认与撤销令牌",
          fill=WHITE, outline=RED, tcolor=RED, tsize=21, ssize=17)

    c.box(90, 445, 300, 165, "作业应用服务", "导入 / 确认 / 归档\n修正记录与字段溯源",
          fill=BLUEF, outline=BLUE, tsize=21, ssize=17)
    c.box(430, 445, 300, 165, "排期应用服务", "草稿生成 / 调整 / 生效\n事务边界与版本校验",
          fill=BLUEF, outline=BLUE, tsize=21, ssize=17)
    c.box(770, 445, 340, 165, "提醒应用服务", "规则计算 / 投递编排\n免打扰与降级通道",
          fill=BLUEF, outline=BLUE, tsize=21, ssize=17)
    c.box(1150, 445, 410, 165, "小组应用服务", "看板 / 空闲收集 / 会议表决\n轮次与超时控制",
          fill=BLUEF, outline=BLUE, tsize=21, ssize=17)

    c.box(90, 725, 340, 130, "作业与字段模型", "Assignment / ParsedField\n确认状态机",
          fill=TEALF, outline=TEAL, tsize=21, ssize=17)
    c.box(470, 725, 340, 130, "排期引擎", "确定性贪心 + 局部调整\n硬约束校验、理由生成",
          fill=TEALF, outline=TEAL, tsize=21, ssize=17)
    c.box(850, 725, 320, 130, "提醒规则引擎", "提前量 / 免打扰 / 风险二次提醒",
          fill=TEALF, outline=TEAL, tsize=21, ssize=17)
    c.box(1210, 725, 350, 130, "会议协商", "空闲交集 / 高风险日避让 / 表决",
          fill=TEALF, outline=TEAL, tsize=21, ssize=17)

    for x, w, t, s in [(90, 300, "仓储接口", "AssignmentRepository 等"),
                       (430, 300, "AI 端口", "BriefParser / EffortEstimator"),
                       (770, 340, "日历端口", "BusyReader / EventWriter"),
                       (1150, 410, "推送端口 + 时钟", "Notifier / Clock")]:
        c.box(x, 925, w, 80, t, s, fill=GRAYF, outline=LIGHT, tsize=19, ssize=16)

    for x in (240, 580, 940, 1355):
        c.arrow([(x, 250), (x, 440)], color=LIGHT, width=1.8)
        c.arrow([(x, 610), (x, 720)], color=LIGHT, width=1.8)
        c.arrow([(x, 855), (x, 920)], color=LIGHT, width=1.8)
    c.text(825, 1035, "依赖规则：接口层 → 应用层 → 领域层 → 端口；领域层不依赖任何框架、数据库或第三方 SDK，故可独立单元测试。",
           16, False, GRAY)
    save(c, "D03_C4_L3_组件图")


# ---------------------------------------------------------------- D04
def d04():
    c = Canvas(1240, 900)
    layers = [
        (100, 110, "表现层 Presentation", "React SPA：总览 / 导入确认 / 周排期 / 小组看板", BLUEF, BLUE),
        (225, 115, "接口层 Interface", "REST 控制器、DTO 校验、鉴权、幂等键与确认令牌", BLUEF, BLUE),
        (355, 125, "应用层 Application", "用例编排、事务边界、领域事件发布（Outbox）", TEALF, TEAL),
        (495, 175, "领域层 Domain（核心，无外部依赖）",
         "实体与值对象：Assignment / Task / ScheduleDraft / Reminder\n"
         "领域服务：排期引擎、工时估算校准、提醒规则、会议协商", GREENF, GREEN),
        (690, 175, "基础设施层 Infrastructure",
         "仓储（PostgreSQL）、AI 网关、日历适配器、推送适配器、\n调度器（BullMQ）、审计日志", GRAYF, LIGHT),
    ]
    for y, h, t, s, f, o in layers:
        c.box(80, y, 1000, h, t, s, fill=f, outline=o, tsize=22, ssize=17, pad=18)
    c.arrow([(1130, 130), (1130, 830)], color=RED, width=3, dashed=True)
    c.text(1172, 470, "依赖方向\n（只允许向内）", 17, True, RED)
    c.text(80, 62, "分层与依赖规则（Ports & Adapters）", 23, True, INK, anchor="l")
    c.text(600, 875, "跨越边界的两种方式：① 端口接口 + 适配器实现；② 领域事件（Outbox）异步传播。实现阶段由导入规则或架构测试检查。",
           15, False, GRAY)
    save(c, "D04_逻辑分层与依赖规则")


# ---------------------------------------------------------------- D05
def d05():
    c = Canvas(1650, 1000)
    c.group(40, 70, 380, 320, "客户端环境")
    c.box(70, 130, 320, 220, "浏览器（Chrome / Edge / Safari）",
          "Web 应用（SPA 静态资源）\nService Worker：接收 Web Push\n本地缓存：只读展示",
          fill=BLUEF, outline=BLUE, tsize=21, ssize=17)
    c.group(470, 70, 1140, 640, "云主机（单节点，Docker Compose）")
    c.box(500, 140, 300, 130, "反向代理 nginx", "TLS 终止、静态资源、限流\nHTTPS 443",
          fill=GRAYF, outline=LIGHT, tsize=20, ssize=16)
    c.box(850, 140, 330, 130, "api 容器（×1 起步）", "Node.js 应用\n无状态，可水平扩展",
          fill=BLUEF, outline=BLUE, tsize=20, ssize=16)
    c.box(1230, 140, 340, 130, "worker 容器（×1）", "BullMQ 消费者\n排期/提醒/日历写入",
          fill=TEALF, outline=TEAL, tsize=20, ssize=16)
    c.box(850, 330, 330, 140, "postgres 容器", "数据卷 pgdata\n每日全量 + WAL 归档",
          fill=PURPLEF, outline=PURPLE, tsize=20, ssize=16)
    c.box(1230, 330, 340, 140, "redis 容器", "AOF 持久化\n队列与限流",
          fill=PURPLEF, outline=PURPLE, tsize=20, ssize=16)
    c.box(500, 330, 300, 140, "备份任务（cron）", "每日导出并上传异机副本\n保留 7 天；恢复目标待演练",
          fill=GRAYF, outline=LIGHT, tsize=20, ssize=16)
    c.box(500, 540, 700, 130, "运行环境约定",
          "Node.js 24 · PostgreSQL 16 · Redis 7 · 单区域部署\n环境变量注入密钥；日志与指标输出到 stdout",
          fill=WHITE, outline=BORDER, tsize=20, ssize=16)
    c.group(470, 740, 1140, 210, "外部 SaaS")
    c.box(500, 800, 330, 120, "大模型 API", "HTTPS / 供应商可切换",
          fill=GRAYF, outline=LIGHT, tsize=20, ssize=16)
    c.box(860, 800, 330, 120, "日历 API", "OAuth 2.0 / REST",
          fill=GRAYF, outline=LIGHT, tsize=20, ssize=16)
    c.box(1220, 800, 350, 120, "推送 / 邮件网关", "Web Push VAPID · SMTP",
          fill=GRAYF, outline=LIGHT, tsize=20, ssize=16)
    c.arrow([(390, 240), (500, 205)], label="HTTPS 443", lsize=16)
    c.arrow([(800, 205), (850, 205)], label="内网 :3000", lsize=16)
    c.arrow([(1180, 205), (1230, 205)], label="内网", lsize=16)
    c.arrow([(1015, 270), (1015, 330)], label="TCP 5432", lsize=16, loff=(50, 0))
    c.arrow([(1400, 270), (1400, 330)], label="TCP 6379", lsize=16, loff=(50, 0))
    c.arrow([(1400, 470), (1400, 540)], label="任务", lsize=16, loff=(32, 0))
    c.arrow([(700, 470), (700, 540)], label="备份", lsize=16, loff=(32, 0))
    c.arrow([(600, 670), (600, 800)], label="HTTPS", lsize=16, loff=(38, 0))
    c.arrow([(1015, 670), (1015, 800)], label="HTTPS", lsize=16, loff=(38, 0))
    c.arrow([(1400, 670), (1400, 800)], label="HTTPS", lsize=16, loff=(38, 0))
    c.text(825, 975, "部署形态：单节点 Docker Compose 起步，api / worker 无状态、可扩展；备份须异机保存，恢复能力以演练为准。",
           15, False, GRAY)
    save(c, "D05_部署图")


# ---------------------------------------------------------------- D06
def d06():
    c = Canvas(1650, 1010)
    c.group(40, 60, 900, 730, "固定 AI workflow（非自主 agent）")
    c.box(80, 120, 790, 155, "应用编排器（唯一）",
          "装配最小上下文 → 按固定顺序调用 → schema 校验 → 降级／确认\n"
          "超时、预算与审计由应用层控制；没有自由规划循环",
          fill=BLUEF, outline=BLUE, tcolor=BLUE, tsize=23, ssize=18)
    c.box(80, 340, 380, 225, "模型端口（仅纯计算）",
          "parse_brief(text) → 字段 + 依据\n"
          "decompose(assignment) → 子任务\n"
          "estimate_effort(task, history) → 工时\n\n"
          "输出经 JSON Schema 校验，失败重试一次后降级",
          fill=YELLF, outline=YELL, tcolor=YELL, tsize=21, ssize=17, align="l")
    c.box(490, 340, 380, 225, "应用服务（不受模型控制）",
          "Scheduler → 排期项＋确定性理由\n"
          "日历适配器 → 忙闲读取／对账\n"
          "会议服务 → 空闲交集与表决\n\n"
          "排期、交集与提醒不使用模型决定",
          fill=TEALF, outline=TEAL, tsize=21, ssize=17, align="l")
    c.box(80, 630, 790, 120, "人审与权限边界",
          "字段入库、草稿生效、日历写入、小组通知：确认后才执行\n"
          "模型没有 EventWriter / Notifier；普通提醒按学生预设规则投递",
          fill=REDF, outline=RED, tcolor=RED, tsize=20, ssize=17)

    c.group(980, 60, 630, 400, "记忆与业务状态")
    c.box(1010, 120, 270, 150, "调用上下文", "单次请求的最小必要输入\n不形成跨会话语境",
          fill=WHITE, outline=BORDER, tsize=20, ssize=16)
    c.box(1310, 120, 270, 150, "用户校准", "字段修正与工时记录\nPostgreSQL，可导出删除",
          fill=WHITE, outline=BORDER, tsize=20, ssize=16)
    c.box(1010, 300, 570, 145, "可恢复业务状态",
          "解析会话 · 草稿版本与 pinned 项 · 提醒 · 日历写入事务\n"
          "事实源为 PostgreSQL；Redis 仅保存可重建的队列与缓存",
          fill=WHITE, outline=BORDER, tsize=20, ssize=16)

    c.group(980, 490, 630, 400, "护栏 Guardrails")
    guards = [("输入最小化", "正文脱敏；日历只读忙闲"),
              ("输出准入", "结构、枚举、时间与数值范围校验"),
              ("预算与超时", "限制模型调用；连续失败熔断并降级"),
              ("权限隔离", "模型无写工具；Worker 只执行已确认事务"),
              ("审计留痕", "记录依据、修正、确认与真实通道结果")]
    y = 550
    for t, s in guards:
        c.text(1010, y, "● " + t, 19, True, INK, anchor="l")
        c.text(1190, y, s, 16, False, GRAY, anchor="l")
        y += 65
    c.arrow([(270, 275), (270, 330)], label="固定模型调用", lsize=16, loff=(95, 0))
    c.arrow([(680, 275), (680, 330)], label="直接应用调用", lsize=16, loff=(90, 0))
    c.arrow([(870, 200), (1000, 195)], label="读取校准", lsize=16, loff=(0, -12))
    c.arrow([(870, 700), (1000, 400)], label="保存状态／审计", lsize=16, loff=(0, -10))
    c.text(825, 985, "定位：AI 提供字段与规划建议；确定性服务分配时间、计算交集和调度提醒；外部写入只由应用层在确认后执行。",
           15, False, GRAY)
    save(c, "D06_智能体运行时与护栏")


if __name__ == "__main__":
    d01()
    d02()
    d03()
    d04()
    d05()
    d06()

