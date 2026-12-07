# -*- coding: utf-8 -*-
"""D14-D17：用户流程图与三张界面原型。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from canvas import (Canvas, INK, GRAY, LIGHT, LINE, BORDER, PANEL, WHITE, BLUE,
                    BLUEF, TEAL, TEALF, YELL, YELLF, RED, REDF, GREEN, GREENF,
                    PURPLE, PURPLEF, GRAYF)

OUT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def save(c, name):
    c.save(os.path.join(OUT, name + ".png"))
    print("saved", name, c.w, "x", c.h)


# ---------------------------------------------------------------- D14
def d14():
    c = Canvas(1650, 900)
    c.text(60, 46, "主用户流程与人工确认点（※ = 必须由学生确认的闸门）", 24, True, INK, anchor="l")

    W, H = 250, 105
    xs = [60, 380, 700, 1020, 1340]
    y1, y2 = 120, 420
    top = ["① 打开总览\n「下一步做什么」", "② 导入作业\n粘贴 / 上传 / 邮件",
           "③ 核对解析字段\n※ 确认后才入库", "④ 作业入库\n进入排期范围",
           "⑤ 生成排期草稿\n拆解 + 估算 + 填充"]
    bot = ["⑨ 完成并归档\n贡献统计", "⑧ 记录进度\n剩余工时更新",
           "⑦ 收到提醒\n打开对应子任务", "⑥ 计划生效\n不写日历",
           "接受 / 调整草稿\n※ 接受才生效"]
    for i, t in enumerate(top):
        gate = "※" in t
        c.box(xs[i], y1, W, H, t, "", fill=YELLF if gate else BLUEF,
              outline=YELL if gate else BLUE, tsize=19, ssize=14)
    for i, t in enumerate(bot):
        gate = "※" in t
        c.box(xs[i], y2, W, H, t, "", fill=YELLF if gate else BLUEF,
              outline=YELL if gate else BLUE, tsize=19, ssize=14)

    for i in range(4):
        c.arrow([(xs[i] + W, y1 + H / 2), (xs[i + 1], y1 + H / 2)], color=LINE)
    c.arrow([(xs[4] + W / 2, y1 + H), (xs[4] + W / 2, y2)], color=LINE,
            label="空闲足够", lsize=15, loff=(58, -66))
    for i in range(4, 0, -1):
        c.arrow([(xs[i], y2 + H / 2), (xs[i - 1] + W, y2 + H / 2)], color=LINE)

    # 说明性批注（短虚线，不跨越主路径）
    def note(cx, ytop, w, text, color=GRAY, fill=WHITE, parent_y=0, parent_cx=None):
        x = cx - w / 2
        c.arrow([(parent_cx if parent_cx else cx, parent_y), (cx, ytop)],
                color=color, width=1.6, dashed=True)
        c.rect(x, ytop, w, 86, fill=fill, outline=color, width=1.4, r=8)
        c.text(cx, ytop + 43, text, 14, False, color, maxw=w - 24)

    note(xs[1] + W / 2, 275, 330, "三通道导入：粘贴文本 / 上传大纲 /\n转发邮件到个人导入地址",
         parent_y=y1 + H)
    note(xs[2] + W / 2, 275, 330, "取消：丢弃解析结果，不写任何数据；\n低置信度字段高亮要求核对",
         color=RED, parent_y=y1 + H)
    note(xs[4] + W / 2, 275, 330, "空闲不足：显式列出缺口工时，\n建议延后低优任务或增加时段",
         color=YELL, parent_y=y1 + H)
    note(xs[4] + W / 2, 585, 330, "接受后计划生效，但不写日历；\n写入须走独立的确认流程",
         color=TEAL, parent_y=y2 + H)
    note(xs[1] + W / 2, 585, 330, "进度落后：风险预警 + 重排建议 ※；\n系统只建议，不自动改动计划",
         color=RED, parent_y=y2 + H)
    note(xs[0] + W / 2, 585, 330, "完成后可归档并按课程/时间检索；\n贡献统计仅小组成员可见",
         parent_y=y2 + H)

    c.box(60, 700, 1520, 80,
          "小组协作支线：小组看板 → 收集成员空闲 → 计算交集（避开高风险日）→ 主选 + 备选 → 成员表决 ※ → 发起人确认 ※ → 写入日历并通知",
          "", fill=PANEL, outline=LIGHT, tsize=17, ssize=14)
    c.text(825, 820, "实线为主成功路径；虚线为说明或例外路径。所有 ※ 节点都要求显式点击确认，且结果可撤销。",
           15, False, GRAY)
    c.text(825, 855, "注：⑤ 与「接受草稿」是同一段交互的两个时刻（草稿可反复调整），⑥ 之后才进入提醒与日历分支。",
           15, False, GRAY)
    save(c, "D14_用户流程图")


# ---------------------------------------------------------------- 通用界面构件
def chrome(c, url):
    c.rect(0, 0, c.w, 42, fill="#ECEFF3")
    for i, col in enumerate(["#FF5F56", "#FFBD2E", "#27C93F"]):
        c.d.ellipse([(22 + i * 24) * 2, 13 * 2, (36 + i * 24) * 2, 27 * 2], fill=col)
    c.rect(120, 9, c.w - 160, 24, fill=WHITE, outline="#D2D6DC", width=1, r=12)
    c.text(136, 21, url, 14, False, GRAY, anchor="l")


def sidebar(c, items, active, x0=0, y0=42, w=200, h=780, brand="作业助手"):
    c.rect(x0, y0, w, h, fill="#F4F6F9")
    c.text(x0 + 22, y0 + 34, brand, 20, True, BLUE, anchor="l")
    y = y0 + 96
    for name in items:
        if name == active:
            c.rect(x0 + 12, y - 18, w - 24, 38, fill="#DBEAFE", r=9)
            c.text(x0 + 30, y, name, 17, True, BLUE, anchor="l")
        else:
            c.text(x0 + 30, y, name, 17, False, INK, anchor="l")
        y += 52


def button(c, x, y, w, h, label, primary=True, enabled=True, size=16):
    if primary and enabled:
        c.rect(x, y, w, h, fill=BLUE, r=9)
        c.text(x + w / 2, y + h / 2, label, size, True, WHITE)
    else:
        c.rect(x, y, w, h, fill=WHITE if enabled else "#F1F3F6",
               outline=BLUE if enabled else "#C9D2DE", width=2, r=9)
        c.text(x + w / 2, y + h / 2, label, size, True, BLUE if enabled else LIGHT)


# ---------------------------------------------------------------- D15
def d15():
    c = Canvas(1200, 830)
    chrome(c, "studybuddy.app/schedule")
    sidebar(c, ["总览", "作业", "周排期", "小组协作", "设置"], "周排期")

    c.text(228, 82, "本周排期 · 草稿 v2", 24, True, INK, anchor="l")
    c.text(228, 112, "11/03 – 11/09 ｜ 5 项作业 ｜ 12 个子任务", 15, False, GRAY, anchor="l")
    c.pill(1040, 74, "未生效", size=14, fill=YELLF, color=YELL, h=26)
    c.pill(1108, 74, "可撤销", size=14, fill=GRAYF, color=GRAY, h=26)

    c.rect(228, 130, 940, 48, fill=REDF, outline=RED, width=1, r=8)
    c.text(244, 154, "⚠ 11/02 实验报告截止：剩余 4.0h，当前草稿恰好覆盖，无缓冲时间", 15, True, RED, anchor="l")

    rows = [("周一 11/03", "19:00 – 21:00", "数据结构 · 实验3（实验部分）",
             "距截止 3 天，晚间空闲且与课程内容衔接", "2h", GREEN, GREENF),
            ("周二 11/04", "14:00 – 16:00", "系统分析 · SRS 统稿",
             "明晚有课，提前排；本周唯一整块空闲", "2h", YELL, YELLF),
            ("周四 11/06", "20:00 – 21:00", "大学英语 · 演讲提纲",
             "轻量任务，填入碎片时段", "1h", GREEN, GREENF),
            ("周六 11/08", "09:00 – 11:00", "数据结构 · 实验报告撰写",
             "截止前最后缓冲，留出 1 天余量", "2h", GREEN, GREENF)]
    y = 196
    for day, tm, title, reason, dur, bc, bf in rows:
        c.rect(228, y, 600, 104, fill=WHITE, outline=BORDER, width=1, r=10)
        c.text(244, y + 26, day, 15, True, BLUE, anchor="l")
        c.text(244, y + 50, tm, 14, False, GRAY, anchor="l")
        c.text(360, y + 30, title, 16, True, INK, anchor="l")
        c.text(360, y + 58, "理由：" + reason, 14, False, GRAY, anchor="l", maxw=440)
        c.badge(800, y + 32, dur, size=13, fill=bf, color=bc)
        c.text(228 + 600 - 14, y + 82, "拖动可调整", 12, False, LIGHT, anchor="r")
        y += 118

    c.rect(848, 196, 320, 470, fill=PANEL, outline=BORDER, width=1, r=10)
    c.text(866, 224, "为什么这样排", 18, True, INK, anchor="l")
    bullets = ["硬约束：避开上课、睡眠与\n日历已有事件", "按截止时间由近到远填充，\n越早截止越靠前",
               "同一课程的任务不连续排，\n避免单科疲劳", "为每个截止日预留缓冲；\n不足时标红提示"]
    yy = 262
    for b in bullets:
        c.text(866, yy, "•", 18, True, BLUE, anchor="l")
        yy += c.text(882, yy, b, 14, False, GRAY, anchor="l", valign="t", maxw=270) + 12
    c.rect(866, 600, 284, 46, fill=WHITE, outline=BORDER, width=1, r=8)
    c.text(882, 623, "查看 12 个子任务明细", 14, True, BLUE, anchor="l")

    c.rect(228, 690, 940, 1, fill=BORDER)
    button(c, 228, 712, 150, 46, "接受草稿")
    button(c, 392, 712, 150, 46, "打回重排", primary=False)
    button(c, 556, 712, 210, 46, "写入日历（需确认）", primary=False)
    c.text(228, 786, "接受后计划才生效；写入日历是另一个独立确认步骤，写入后可一键撤销。", 14, False, GRAY, anchor="l")
    save(c, "D15_UI_排期草稿确认")


# ---------------------------------------------------------------- D16
def d16():
    c = Canvas(1200, 830)
    chrome(c, "studybuddy.app/schedule")
    # 背景（弱化）
    c.rect(0, 42, c.w, 788, fill="#F7F9FC")
    c.rect(0, 42, c.w, 788, fill="#E9EDF3")
    c.text(60, 90, "本周排期 · 已生效", 22, True, "#8C97A6", anchor="l")

    # 对话框
    c.rect(170, 110, 860, 560, fill=WHITE, outline=BORDER, width=2, r=14)
    c.text(200, 152, "写入日历（5 项）", 22, True, INK, anchor="l")
    c.text(200, 182, "确认后将调用日历服务写入事件；写入后可随时单次撤销。", 14, False, GRAY, anchor="l")
    c.text(990, 150, "✕", 18, False, GRAY)

    items = [("数据结构 · 实验3（实验部分）", "周一 19:00 – 21:00", True, None),
             ("系统分析 · SRS 统稿", "周二 14:00 – 16:00", True, None),
             ("大学英语 · 演讲提纲", "周四 19:00 – 20:00", True, ("冲突", RED, REDF)),
             ("数据结构 · 实验报告撰写", "周六 09:00 – 11:00", True, None),
             ("小组会议 · SRS 评审", "周日 15:00 – 16:00", False, None)]
    y = 210
    for title, tm, checked, badge in items:
        c.rect(200, y, 800, 56, fill="#FBFCFE", outline=BORDER, width=1, r=8)
        c.rect(214, y + 18, 20, 20, fill=BLUE if checked else WHITE,
               outline=BLUE if checked else "#C9D2DE", width=2, r=4)
        if checked:
            c.text(224, y + 28, "✓", 13, True, WHITE)
        c.text(250, y + 20, title, 15, True, INK, anchor="l")
        c.text(250, y + 40, tm, 13, False, GRAY, anchor="l")
        if badge:
            c.badge(900, y + 28, badge[0], size=13, fill=badge[2], color=badge[1])
        y += 64

    c.rect(200, y + 6, 800, 78, fill=YELLF, outline=YELL, width=1, r=8)
    c.text(216, y + 26, "1 项与日历已有事件冲突（周四 19:00 已有「英语角」）", 14, True, YELL, anchor="l")
    c.text(216, y + 50, "处理方式：跳过冲突项 ／ 换到 20:00 后 ／ 仍然写入（可能重叠）", 14, False, GRAY, anchor="l")

    c.rect(170, 620, 860, 1, fill=BORDER)
    button(c, 700, 640, 140, 44, "取消", primary=False)
    button(c, 852, 640, 158, 44, "确认写入 5 项")
    c.text(200, 660, "本次写入标识将记录在审计日志中，可用于撤销与追溯。", 13, False, GRAY, anchor="l")

    # 撤销提示（另一状态）
    c.rect(600, 740, 560, 56, fill="#1F2937", r=10)
    c.text(620, 768, "已写入 5 项 · 查看日历", 15, True, WHITE, anchor="l")
    c.rect(1030, 752, 110, 32, fill=WHITE, r=8)
    c.text(1085, 768, "撤销", 14, True, RED)
    c.text(60, 768, "提示条常驻 30 秒；撤销可在「日历同步」页随时重做。", 13, False, GRAY, anchor="l")
    save(c, "D16_UI_日历写入与撤销")


# ---------------------------------------------------------------- D17
def d17():
    c = Canvas(1200, 830)
    chrome(c, "studybuddy.app/group/srs/meeting")
    sidebar(c, ["总览", "作业", "周排期", "小组协作", "设置"], "小组协作")

    c.text(228, 82, "小组作业 · 系统分析 SRS", 23, True, INK, anchor="l")
    c.text(228, 112, "会议预约 · 第 2 轮表决", 15, False, GRAY, anchor="l")
    c.pill(1000, 74, "待确认", size=14, fill=YELLF, color=YELL, h=26)

    c.rect(228, 136, 560, 250, fill=WHITE, outline=BLUE, width=2, r=12)
    c.text(248, 168, "主选时间", 16, True, BLUE, anchor="l")
    c.text(248, 206, "周五 11/07  14:00 – 16:00", 22, True, INK, anchor="l")
    c.text(248, 242, "3 人共同空闲，且不在任何成员的高风险日", 14, False, GRAY, anchor="l")
    c.badge(700, 176, "推荐", size=13, fill=GREENF, color=GREEN)
    c.rect(248, 268, 520, 96, fill=PANEL, outline=BORDER, width=1, r=8)
    c.text(264, 292, "备选：周六 11/08  10:00 – 12:00", 16, True, INK, anchor="l")
    c.text(264, 318, "若主选有 1 人反对，将自动改用备选并重新表决", 13, False, GRAY, anchor="l")
    c.text(264, 340, "（最多 3 轮，仍无交集则转线下协调）", 13, False, GRAY, anchor="l")

    c.rect(228, 404, 560, 246, fill=WHITE, outline=BORDER, width=1, r=12)
    c.text(248, 434, "成员表决", 17, True, INK, anchor="l")
    members = [("张嘉恒", "同意", GREEN, GREENF), ("李桐", "同意", GREEN, GREENF),
               ("胡泽宇", "待回复", YELL, YELLF)]
    y = 462
    for name, state, col, fillc in members:
        c.d.ellipse([250 * 2, (y - 4) * 2, 282 * 2, (y + 28) * 2], fill=BLUEF)
        c.text(266, y + 12, name[0], 14, True, BLUE)
        c.text(300, y + 12, name, 16, False, INK, anchor="l")
        c.badge(700, y + 12, state, size=13, fill=fillc, color=col)
        y += 52
    c.rect(248, 610, 520, 8, fill="#E8ECF1", r=4)
    c.rect(248, 610, 520 * 2 / 3, 8, fill=GREEN, r=4)
    c.text(248, 632, "2 / 3 已同意 · 剩余 21 小时", 13, False, GRAY, anchor="l")

    c.rect(808, 136, 360, 514, fill=PANEL, outline=BORDER, width=1, r=12)
    c.text(828, 168, "确认规则", 17, True, INK, anchor="l")
    rules = ["全部成员同意后，才能由发起人\n确认并写入日历", "写入前会检查与各成员日历的\n冲突，冲突项标红",
             "确认后向全员发送通知；\n通知内容由发起人预览", "任何人可对已确定的会议\n发起重新表决"]
    yy = 202
    for r in rules:
        c.text(828, yy, "•", 17, True, BLUE, anchor="l")
        yy += c.text(844, yy, r, 14, False, GRAY, anchor="l", valign="t", maxw=300) + 12
    button(c, 828, 560, 320, 46, "催一下（发送提醒）", primary=False)
    button(c, 828, 616, 320, 46, "确认并通知全员（需确认）", primary=False, enabled=False)
    c.text(828, 680, "全部同意后按钮才可用", 12, False, LIGHT, anchor="l")

    c.rect(228, 690, 940, 1, fill=BORDER)
    c.text(228, 720, "小组数据（空闲时间、表决记录、贡献统计）仅小组成员可见；教师与管理员无写入权限。",
           14, False, GRAY, anchor="l")
    c.text(228, 750, "投票与通知都走「先预览、后发送」，避免误发消息给全组。", 14, False, GRAY, anchor="l")
    save(c, "D17_UI_小组会议表决")


if __name__ == "__main__":
    d14()
    d15()
    d16()
    d17()

