# -*- coding: utf-8 -*-
"""D07/D08：核心领域类图、应用服务与端口类图（PIL 精确排版 + 自动布局校验）。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from canvas import (Canvas, INK, GRAY, LIGHT, LINE, BORDER, PANEL, WHITE, BLUE,
                    BLUEF, TEAL, TEALF, YELL, YELLF, RED, REDF, GREEN, GREENF,
                    PURPLE, PURPLEF, GRAYF)

OUT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FS = {"name": 20, "txt": 17, "st": 14}
LH = 1.42
RECTS = []


def measure_klass(c, w, name, stereo, attrs, ops, pad=11):
    inner = w - 2 * pad
    h_name = c.measure(name, FS["name"], True, inner, 1.3)
    h_st = c.measure(stereo, FS["st"], False, inner, 1.3) if stereo else 0
    h_head = h_name + h_st + 2 * pad + (4 if stereo else 0)
    h_attr = sum(c.measure(a, FS["txt"], False, inner, LH) for a in attrs) + 2 * pad
    h_ops = sum(c.measure(o, FS["txt"], False, inner, LH) for o in ops) + 2 * pad
    return h_head + (h_attr if attrs else 0) + (h_ops if ops else 0)


def klass(c, x, y, w, name, stereo="", attrs=(), ops=(), fill=WHITE,
          stroke=BLUE, head=BLUEF, name_color=INK, txt_color=INK):
    pad = 11
    inner = w - 2 * pad
    h_name = c.measure(name, FS["name"], True, inner, 1.3)
    h_st = c.measure(stereo, FS["st"], False, inner, 1.3) if stereo else 0
    h_head = h_name + h_st + 2 * pad + (4 if stereo else 0)
    h_attr = sum(c.measure(a, FS["txt"], False, inner, LH) for a in attrs) + 2 * pad
    h_ops = sum(c.measure(o, FS["txt"], False, inner, LH) for o in ops) + 2 * pad
    h = h_head + (h_attr if attrs else 0) + (h_ops if ops else 0)
    RECTS.append((x, y, w, h, name))
    c.rect(x, y, w, h, fill=fill, outline=stroke, width=2, r=6)
    c.rect(x, y, w, h_head, fill=head, outline=stroke, width=2, r=6)
    c.rect(x, y + h_head - 8, w, 8, fill=head)
    ty = y + pad
    if stereo:
        ty += c.text(x + w / 2, ty, stereo, FS["st"], False, GRAY)
        ty += 4
    c.text(x + w / 2, ty, name, FS["name"], True, name_color)
    yy = y + h_head
    if attrs:
        c.d.line([(x * 2, yy * 2), ((x + w) * 2, yy * 2)], fill=stroke, width=2)
        yy += pad
        for a in attrs:
            yy += c.text(x + pad, yy, a, FS["txt"], False, txt_color,
                         anchor="l", valign="t", maxw=inner)
    if ops:
        c.d.line([(x * 2, yy * 2), ((x + w) * 2, yy * 2)], fill=stroke, width=2)
        yy += pad
        for o in ops:
            yy += c.text(x + pad, yy, o, FS["txt"], False, txt_color,
                         anchor="l", valign="t", maxw=inner)
    return h


def assoc(c, p1, p2, label="", l1="", l2="", color=LINE, dashed=False,
          loff=(0, 0), lsize=15):
    c.arrow([p1, p2], color=color, width=2, dashed=dashed)
    import math
    dx, dy = p2[0] - p1[0], p2[1] - p1[1]
    dist = math.hypot(dx, dy) or 1
    ux, uy = dx / dist, dy / dist
    horiz = abs(dx) >= abs(dy)
    mx, my = (p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2
    a1 = (p1[0] + ux * 14, p1[1] + uy * 14)
    a2 = (p2[0] - ux * 14, p2[1] - uy * 14)
    if horiz:
        if label:
            c.text(mx, my + 18, label, lsize, False, GRAY)
        if l1:
            c.text(a1[0], a1[1] - 12, l1, 14, True, GRAY, anchor="l")
        if l2:
            c.text(a2[0], a2[1] - 12, l2, 14, True, GRAY, anchor="r")
    else:
        if label:
            c.text(mx - 16, my, label, lsize, False, GRAY, anchor="r")
        if l1:
            c.text(a1[0] + 8, a1[1], l1, 14, True, GRAY, anchor="l")
        if l2:
            c.text(a2[0] + 8, a2[1], l2, 14, True, GRAY, anchor="l")


def hollow_head(c, p1, p2, color=BLUE):
    import math
    ang = math.atan2(p2[1] - p1[1], p2[0] - p1[0])
    L, W = 16, 8
    a = (p2[0] - L * math.cos(ang) + W * math.sin(ang),
         p2[1] - L * math.sin(ang) - W * math.cos(ang))
    b = (p2[0] - L * math.cos(ang) - W * math.sin(ang),
         p2[1] - L * math.sin(ang) + W * math.cos(ang))
    c.d.polygon([(p2[0] * 2, p2[1] * 2), (a[0] * 2, a[1] * 2), (b[0] * 2, b[1] * 2)],
                fill=WHITE, outline=color)


def dep(c, p1, p2, label="", color=LINE, loff=(0, 0), hollow=False):
    c.arrow([p1, p2], color=color, width=2, dashed=True, head=not hollow)
    if hollow:
        hollow_head(c, p1, p2, color)
    if label:
        c._lab((p1[0] + p2[0]) / 2 + loff[0], (p1[1] + p2[1]) / 2 + loff[1],
               label, 15, GRAY, WHITE)


def check_overlaps():
    bad = []
    for i in range(len(RECTS)):
        for j in range(i + 1, len(RECTS)):
            a, b = RECTS[i], RECTS[j]
            if (a[0] < b[0] + b[2] and b[0] < a[0] + a[2] and
                    a[1] < b[1] + b[3] and b[1] < a[1] + a[3]):
                bad.append((a[4], b[4]))
    return bad


# ---------------------------------------------------------------- D07
CLASSES = {
    "Assignment": ("«aggregate root»",
                   ["- id: UUID", "- courseId: UUID", "- title: String",
                    "- dueAt: DateTime", "- status: AssignmentStatus",
                    "- source: Source"],
                   ["+ confirm(fields, origin)", "+ isSchedulable(): bool"]),
    "ParsedField": ("«value object»",
                    ["- fieldName: String", "- value: String", "- confidence: Float",
                     "- evidence: String", "- origin: Origin"],
                    ["+ isLowConfidence(): bool"]),
    "ReminderRule": ("«entity»",
                     ["- leadMinutes: Int", "- channels: Channel[]",
                      "- quietFrom / quietTo: LocalTime", "- riskSecondPass: Boolean"],
                     ["+ nextTrigger(task, now): DateTime"]),
    "Task": ("«entity»",
             ["- id: UUID", "- title: String", "- estimateMin: Int",
              "- spentMin: Int", "- status: TaskStatus"],
             ["+ remainingMin(): Int", "+ recordProgress(minutes)"]),
    "ScheduleItem": ("«entity»",
                     ["- startAt: DateTime", "- endAt: DateTime",
                      "- reason: String", "- status: ItemStatus", "- pinned: Boolean"],
                     ["+ overlaps(slot): bool", "+ durationMin(): Int"]),
    "Reminder": ("«entity»",
                 ["- id: UUID", "- triggerAt: DateTime", "- channel: Channel",
                  "- state: ReminderState"],
                 ["+ markDelivered(at)", "+ markFallback()"]),
    "AvailabilitySlot": ("«value object»",
                         ["- weekday: Int", "- startTime / endTime: LocalTime",
                          "- maxMinutes: Int", "- blocked: Boolean",
                          "- confidence: SlotConfidence", "- lastConfirmedAt: DateTime"],
                         ["+ capacity(): Int", "+ needsConfirmation(now): bool"]),
    "ScheduleDraft": ("«aggregate root»",
                      ["- id: UUID", "- version: Int", "- status: DraftStatus",
                       "- generatedAt: DateTime"],
                      ["+ accept(version)", "+ adjust(constraints): ScheduleDraft"]),
    "CalendarWriteTxn": ("«entity»",
                         ["- id: UUID", "- idempotencyKey: String",
                          "- externalEventId: String", "- state: WriteState"],
                         ["+ markWritten(eventId)", "+ markUncertain()", "+ canUndo(): bool"]),
}
STYLE = {
    "Assignment": (BLUE, BLUEF), "Task": (BLUE, BLUEF), "ScheduleItem": (BLUE, BLUEF),
    "ScheduleDraft": (BLUE, BLUEF), "ParsedField": (TEAL, TEALF),
    "AvailabilitySlot": (TEAL, TEALF), "ReminderRule": (PURPLE, PURPLEF),
    "Reminder": (PURPLE, PURPLEF), "CalendarWriteTxn": (PURPLE, PURPLEF),
}


def d07():
    probe = Canvas(1240, 200)
    W = 330
    grid = [["Assignment", "ParsedField", "ReminderRule"],
            ["Task", "ScheduleItem", "Reminder"],
            ["AvailabilitySlot", "ScheduleDraft", "CalendarWriteTxn"]]
    hs = [[measure_klass(probe, W, n, *CLASSES[n]) for n in row] for row in grid]
    row_h = [max(r) for r in hs]
    GAP = 52
    y1 = 92
    y2 = y1 + row_h[0] + GAP
    y3 = y2 + row_h[1] + GAP
    gy = y3 + row_h[2] + 40
    H = int(gy + 150)

    c = Canvas(1240, H)
    c.text(60, 48, "核心领域类图（实体、值对象与领域服务）", 24, True, INK, anchor="l")
    X = [60, 470, 880]
    YS = [y1, y2, y3]
    for r, row in enumerate(grid):
        for cidx, name in enumerate(row):
            st, attrs, ops = CLASSES[name]
            stroke, head = STYLE[name]
            klass(c, X[cidx], YS[r], W, name, st, attrs, ops,
                  fill=WHITE, stroke=stroke, head=head)

    xa, xb, xc = X[0], X[1], X[2]
    # 关联（端点按实际高度计算）
    assoc(c, (xa + W, y1 + hs[0][0] / 2), (xb, y1 + hs[0][1] / 2), "产出",
          l1="1", l2="0..*", loff=(0, -16))
    assoc(c, (xa + W / 2, y1 + hs[0][0]), (xa + W / 2, y2), "拆解",
          l1="1", l2="1..*", loff=(28, 0))
    assoc(c, (xa + W, y2 + hs[1][0] / 2), (xb, y2 + hs[1][1] / 2), "被排入",
          l1="1", l2="0..*", loff=(0, -16))
    assoc(c, (xb + W / 2, y3), (xb + W / 2, y2 + hs[1][1]), "包含",
          l1="1", l2="1..*", loff=(28, 0))
    assoc(c, (xa + W, y3 + hs[2][0] / 2), (xb, y2 + hs[1][1] - 26), "容纳",
          l1="1", l2="0..*", loff=(0, 16))
    assoc(c, (xc + W / 2, y1 + hs[0][2]), (xc + W / 2, y2), "生成",
          l1="1", l2="0..*", loff=(28, 0))
    assoc(c, (xb + W, y2 + hs[1][1] - 20), (xc, y3 + 26), "确认写入",
          l1="0..1", l2="0..1", loff=(0, -8))

    c.group(60, gy, 1120, 105, "领域服务（无状态；只操作聚合，不直接访问数据库）",
            fill=PANEL, outline=LIGHT, size=17)
    svcs = ["Scheduler\n贪心填充 + 硬约束校验", "EffortCalibrator\n工时校准（历史修正）",
            "RiskAnalyzer\n缺口计算与建议", "MeetingNegotiator\n空闲交集 + 表决轮次"]
    for i, s in enumerate(svcs):
        c.box(80 + i * 275, gy + 22, 250, 68, s, "", fill=WHITE, outline=BORDER,
              tsize=17, ssize=14)
    c.text(620, gy + 132, "说明：领域层不依赖框架与数据库；CalendarWriteTxn 与 Reminder 的状态迁移见 D13。",
           15, False, GRAY)
    bad = check_overlaps()
    if bad:
        print("OVERLAP D07", bad)
    c.save(os.path.join(OUT, "D07_核心领域类图.png"))
    print("saved D07", 1240, "x", H)


# ---------------------------------------------------------------- D08
def d08():
    FS.update(name=22, txt=19, st=15)
    W = 330
    apps = [
        ("AssignmentAppService", ["+ importBrief(text)", "+ confirmImport(session, fix)",
                                  "+ archive(id)"]),
        ("SchedulingAppService", ["+ generateDraft(user, week)", "+ adjustDraft(id, c, v)",
                                  "+ acceptDraft(id, version)"]),
        ("ReminderAppService", ["+ tick(now)", "+ recordProgress(task, min)",
                                "+ evaluateRisk(task)"]),
        ("CalendarSyncService", ["+ preview(items)", "+ commit(items, token)",
                                 "+ undo(txnId)"]),
    ]
    ports = [
        ("BriefParserPort", ["+ parse(text): ParseResult"]),
        ("EffortEstimatorPort", ["+ estimate(task, history): Int"]),
        ("BusyReaderPort", ["+ busy(user, range): Interval[]"]),
        ("EventWriterPort", ["+ insert(item, key): String", "+ delete(eventId)"]),
        ("NotifierPort", ["+ push(user, msg)", "+ fallbackMail(user, msg)"]),
        ("ClockPort", ["+ now(): DateTime"]),
    ]
    adaps = [
        ("LlmBriefParser", ["- gateway: AiGateway", "+ parse(text)"]),
        ("LlmEffortEstimator", ["- gateway: AiGateway", "+ estimate(t, h)"]),
        ("GoogleCalendarAdapter", ["- oauth: TokenStore", "+ busy / insert / delete"]),
        ("WebPushNotifier", ["- vapid: KeyPair", "+ push / fallbackMail"]),
        ("SystemClock", ["+ now()"]),
    ]
    probe = Canvas(1400, 200)
    h_apps = [measure_klass(probe, W, n, "«service»", [], ops) for n, ops in apps]
    h_ports = [measure_klass(probe, W, n, "«interface»", [], ops) for n, ops in ports]
    h_adaps = [measure_klass(probe, W, n, "«adapter»", [], ops) for n, ops in adaps]
    g1, g2, g3 = 28, 26, 30
    col_h = max(sum(h_apps) + g1 * 3, sum(h_ports) + g2 * 5, sum(h_adaps) + g3 * 4)
    H = int(100 + col_h + 150)

    c = Canvas(1400, H)
    c.text(50, 44, "应用服务、端口与适配器（Hexagonal 视图）", 24, True, INK, anchor="l")
    X1, X2, X3 = 50, 530, 1010
    top = 100
    c.group(30, 72, 370, col_h + 30, "应用服务（Application）", fill="#FBFCFE")
    c.group(510, 72, 370, col_h + 30, "端口（领域层定义的接口）", fill="#FBFCFE")
    c.group(990, 72, 380, col_h + 30, "适配器（Infrastructure）", fill="#FBFCFE")

    ys = []
    y = top
    for (n, ops), h in zip(apps, h_apps):
        klass(c, X1, y, W, n, "«service»", [], ops, fill=WHITE, stroke=BLUE, head=BLUEF)
        ys.append((y, h))
        y += h + g1
    py = []
    y = top + 6
    for (n, ops), h in zip(ports, h_ports):
        klass(c, X2, y, W, n, "«interface»", [], ops, fill=WHITE, stroke=GREEN, head=GREENF)
        py.append((y, h))
        y += h + g2
    ay = []
    y = top + 4
    for (n, ops), h in zip(adaps, h_adaps):
        klass(c, X3, y, W, n, "«adapter»", [], ops, fill=WHITE, stroke=YELL, head=YELLF)
        ay.append((y, h))
        y += h + g3

    # 应用服务 → 端口（依赖）
    dep(c, (X1 + W, ys[0][0] + ys[0][1] / 2), (X2, py[0][0] + py[0][1] / 2),
        "调用", color=LIGHT, loff=(0, -10))
    dep(c, (X1 + W, ys[1][0] + ys[1][1] / 2), (X2, py[1][0] + py[1][1] / 2),
        "调用", color=LIGHT, loff=(0, -10))
    dep(c, (X1 + W, ys[2][0] + ys[2][1] / 2), (X2, py[4][0] + py[4][1] / 2),
        "调用", color=LIGHT, loff=(0, -10))
    dep(c, (X1 + W, ys[3][0] + ys[3][1] / 2), (X2, py[3][0] + py[3][1] / 2),
        "调用", color=LIGHT, loff=(0, 12))
    # 适配器 ⇢ 端口（实现）
    for i, j in [(0, 0), (1, 1), (2, 2), (3, 4), (4, 5)]:
        dep(c, (X3, ay[i][0] + ay[i][1] / 2), (X2 + W, py[j][0] + py[j][1] / 2),
            "实现", color=YELL, loff=(0, -10), hollow=True)

    c.text(700, H - 78, "约定：应用服务只依赖端口接口；适配器可替换（如更换 LLM 供应商、改用 Outlook 日历），领域层不受影响。",
           16, False, GRAY)
    c.text(700, H - 48, "仓储（AssignmentRepository / DraftRepository / TxnRepository）同属端口，由 PostgreSQL 适配器实现，图中省略。",
           16, False, GRAY)
    bad = check_overlaps()
    if bad:
        print("OVERLAP D08", bad)
    c.save(os.path.join(OUT, "D08_应用服务与端口类图.png"))
    print("saved D08", 1400, "x", H)


if __name__ == "__main__":
    d07()
    RECTS.clear()
    d08()



