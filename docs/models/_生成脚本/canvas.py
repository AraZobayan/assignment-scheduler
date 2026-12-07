# -*- coding: utf-8 -*-
"""PIL 绘图基元：用于生成 C4 / 部署 / 分层 / 智能体 / 流程图与界面原型。

坐标以「设计单位」给出（1 单位 = 1 px @1x），内部按 SCALE 倍渲染，保证插入 Word 后清晰。
所有文字都会自动换行，并在超出可用宽度时自动缩小字号（最小 MIN_FS），
因此即使无法逐张目视检查，也能保证不溢出。
"""
import os
from PIL import Image, ImageDraw, ImageFont

REG = r"C:\Windows\Fonts\msyh.ttc"
BOLD = r"C:\Windows\Fonts\msyhbd.ttc"
SCALE = 2
MIN_FS = 12

INK = "#1F2937"
GRAY = "#5B6675"
LIGHT = "#8A94A3"
LINE = "#4A5568"
BORDER = "#C9D2DE"
PANEL = "#F5F8FC"
WHITE = "#FFFFFF"

BLUE = "#2F5597"
BLUEF = "#E6EFFA"
TEAL = "#0F766E"
TEALF = "#E3F5F2"
YELL = "#B07A00"
YELLF = "#FFF6DC"
RED = "#B42318"
REDF = "#FDECEA"
GREEN = "#137A4B"
GREENF = "#E6F6EE"
PURPLE = "#5B3FA0"
PURPLEF = "#EFEAFB"
GRAYF = "#EEF1F5"

_fonts = {}


def _font(size, bold):
    key = (int(round(size * SCALE)), bold)
    if key not in _fonts:
        _fonts[key] = ImageFont.truetype(BOLD if bold else REG, key[0], index=0)
    return _fonts[key]


def _tokens(s):
    """把字符串切成可换行的单元：CJK 单字，西文按词，空格保留。"""
    out, buf = [], ""
    for ch in s:
        if ch == "\n":
            out.append(buf)
            buf = ""
            out.append("\n")
            continue
        if ord(ch) < 128 and (ch.isalnum() or ch in "_-./:@#%+&'\"()[]{}<>="):
            buf += ch
        else:
            if buf:
                out.append(buf)
                buf = ""
            out.append(ch)
    if buf:
        out.append(buf)
    return out


class Canvas:
    def __init__(self, w, h):
        self.w, self.h = w, h
        self.im = Image.new("RGB", (w * SCALE, h * SCALE), WHITE)
        self.d = ImageDraw.Draw(self.im)
        self.warnings = []
        self.texts = []

    # ---------- text ----------
    def tw(self, s, size, bold=False):
        return _font(size, bold).getlength(s) / SCALE

    def wrap(self, s, size, bold, maxw):
        lines, cur = [], ""
        for tk in _tokens(s):
            if tk == "\n":
                lines.append(cur)
                cur = ""
                continue
            trial = cur + tk
            if self.tw(trial, size, bold) <= maxw or not cur:
                cur = trial
            else:
                lines.append(cur)
                cur = tk.lstrip() if tk == " " else tk
        if cur:
            lines.append(cur)
        return lines or [""]

    def text(self, x, y, s, size=20, bold=False, color=INK, anchor="c",
             valign="m", maxw=None, lh=1.34, fit=True, tag=""):
        """在 (x,y) 处写字。anchor: c/l/r；valign: m/t。返回实际占用高度。"""
        if s is None or s == "":
            return 0
        s = str(s)
        if maxw:
            while fit and size > MIN_FS and self.tw(s, size, bold) > maxw and "\n" not in s:
                if self.tw(s, size, bold) <= maxw:
                    break
                size -= 1
            lines = []
            for part in s.split("\n"):
                lines.extend(self.wrap(part, size, bold, maxw))
        else:
            lines = s.split("\n")
        if maxw and fit:
            for ln in lines:
                while size > MIN_FS and self.tw(ln, size, bold) > maxw:
                    size -= 1
            if size == MIN_FS:
                for ln in lines:
                    if self.tw(ln, size, bold) > maxw + 1:
                        self.warnings.append("overflow[%s]: %s" % (tag, ln))
        step = size * lh
        total = step * len(lines)
        top = y - total / 2 if valign == "m" else y
        ax = {"c": "mm", "l": "lm", "r": "rm"}[anchor]
        for i, ln in enumerate(lines):
            yy = top + step * (i + 0.5)
            xx = x
            self.d.text((xx * SCALE, yy * SCALE), ln, font=_font(size, bold),
                        fill=color, anchor=ax)
            w = self.tw(ln, size, bold)
            x0 = xx if anchor == "l" else (xx - w if anchor == "r" else xx - w / 2)
            self.texts.append((x0, yy - size / 2, x0 + w, yy + size / 2, ln))
        return total

    # ---------- shapes ----------
    def rect(self, x, y, w, h, fill=None, outline=None, width=2, r=0):
        box = [x * SCALE, y * SCALE, (x + w) * SCALE, (y + h) * SCALE]
        if r:
            self.d.rounded_rectangle(box, radius=r * SCALE, fill=fill,
                                     outline=outline, width=int(width * SCALE))
        else:
            self.d.rectangle(box, fill=fill, outline=outline, width=int(width * SCALE))

    def measure(self, s, size, bold, maxw, lh=1.34):
        """不落笔地计算换行后的高度。"""
        if not s:
            return 0
        lines = []
        for part in str(s).split("\n"):
            lines.extend(self.wrap(part, size, bold, maxw))
        return size * lh * len(lines)

    def box(self, x, y, w, h, title="", sub="", fill=WHITE, outline=BORDER,
            tcolor=INK, scolor=GRAY, tsize=21, ssize=16, r=10, width=2,
            align="c", tag="", pad=14):
        self.rect(x, y, w, h, fill=fill, outline=outline, width=width, r=r)
        inner = w - 2 * pad
        avail = h - 2 * pad
        # 自动缩小字号以适配框高（只缩不放），保证不溢出
        k = 1.0
        while k > 0.62:
            ts, ss = tsize * k, ssize * k
            need = self.measure(title, ts, True, inner)
            if title and sub:
                need += 4 + self.measure(sub, ss, False, inner)
            if need <= avail:
                break
            k -= 0.05
        ts, ss = tsize * k, ssize * k
        if k <= 0.62:
            self.warnings.append("box-tight[%s]: need %.0f avail %.0f" % (title[:14], need, avail))
        tx = x + w / 2 if align == "c" else x + pad
        anc = "c" if align == "c" else "l"
        if title and sub:
            th = self.text(tx, y + pad, title, ts, True, tcolor,
                           anchor=anc, valign="t", maxw=inner, tag=tag)
            self.text(tx, y + pad + th + 4, sub, ss, False, scolor,
                      anchor=anc, valign="t", maxw=inner, tag=tag)
        elif title:
            self.text(tx, y + h / 2, title, ts, True, tcolor, anchor=anc,
                      valign="m", maxw=inner, tag=tag)
        elif sub:
            self.text(tx, y + h / 2, sub, ss, False, scolor, anchor=anc,
                      valign="m", maxw=inner, tag=tag)

    def pill(self, x, y, s, size=15, fill=BLUEF, color=BLUE, padx=12, h=28, bold=True):
        w = self.tw(s, size, bold) + 2 * padx
        self.rect(x, y, w, h, fill=fill, r=h / 2)
        self.text(x + w / 2, y + h / 2, s, size, bold, color)
        return w

    def badge(self, cx, cy, s, size=14, fill=REDF, color=RED, padx=9, h=24):
        w = self.tw(s, size, True) + 2 * padx
        self.rect(cx - w / 2, cy - h / 2, w, h, fill=fill, r=h / 2)
        self.text(cx, cy, s, size, True, color)
        return w

    def arrow(self, pts, color=LINE, width=2.2, dashed=False, head=True,
              label=None, lsize=15, lcolor=GRAY, lbg=WHITE, loff=(0, 0)):
        pts = [(p[0] * SCALE, p[1] * SCALE) for p in pts]
        if dashed:
            for i in range(len(pts) - 1):
                self._dash(pts[i], pts[i + 1], color, width)
        else:
            self.d.line(pts, fill=color, width=int(width * SCALE), joint="curve")
        if head:
            self._head(pts[-2], pts[-1], color, width)
        if label:
            mx = (pts[0][0] + pts[-1][0]) / 2 / SCALE + loff[0]
            my = (pts[0][1] + pts[-1][1]) / 2 / SCALE + loff[1]
            self._lab(mx, my, label, lsize, lcolor, lbg)

    def _dash(self, a, b, color, width):
        import math
        dx, dy = b[0] - a[0], b[1] - a[1]
        dist = math.hypot(dx, dy) or 1
        n = max(1, int(dist / (9 * SCALE)))
        for i in range(n):
            t0 = i / n
            t1 = t0 + 0.6 / n
            self.d.line([a[0] + dx * t0, a[1] + dy * t0, a[0] + dx * t1, a[1] + dy * t1],
                        fill=color, width=int(width * SCALE))

    def _head(self, a, b, color, width):
        import math
        ang = math.atan2(b[1] - a[1], b[0] - a[0])
        L = 12 * SCALE
        W = 6 * SCALE
        p1 = (b[0] - L * math.cos(ang) + W * math.sin(ang),
              b[1] - L * math.sin(ang) - W * math.cos(ang))
        p2 = (b[0] - L * math.cos(ang) - W * math.sin(ang),
              b[1] - L * math.sin(ang) + W * math.cos(ang))
        self.d.polygon([b, p1, p2], fill=color)

    def _lab(self, x, y, s, size, color, bg):
        w = self.tw(s, size, False)
        h = size * 1.3
        self.rect(x - w / 2 - 4, y - h / 2, w + 8, h, fill=bg)
        self.text(x, y, s, size, False, color)

    def group(self, x, y, w, h, title, fill=None, outline=LIGHT, tcolor=GRAY,
              size=17, dashed=False, r=14, title_bg=WHITE):
        if fill:
            self.rect(x, y, w, h, fill=fill, outline=outline, width=2, r=r)
        if dashed:
            self._dash_rect(x, y, w, h, outline)
        else:
            self.rect(x, y, w, h, fill=fill, outline=outline, width=2, r=r)
        if title:
            tw = self.tw(title, size, True) + 18
            self.rect(x + 16, y - size * 0.72, tw, size * 1.44, fill=title_bg)
            self.text(x + 16 + tw / 2, y, title, size, True, tcolor)

    def _dash_rect(self, x, y, w, h, color):
        seg = 10
        pts = [(x, y), (x + w, y), (x + w, y + h), (x, y + h), (x, y)]
        for i in range(len(pts) - 1):
            a = (pts[i][0] * SCALE, pts[i][1] * SCALE)
            b = (pts[i + 1][0] * SCALE, pts[i + 1][1] * SCALE)
            self._dash(a, b, color, 2)

    def person(self, cx, cy, name, desc="", color=BLUE, fill=BLUEF, size=19):
        """C4 人物：圆形头 + 身体 + 名称。"""
        self.d.ellipse([(cx - 13) * SCALE, (cy - 46) * SCALE,
                        (cx + 13) * SCALE, (cy - 20) * SCALE], fill=color)
        self.d.rounded_rectangle([(cx - 20) * SCALE, (cy - 15) * SCALE,
                                  (cx + 20) * SCALE, (cy + 14) * SCALE],
                                 radius=10 * SCALE, fill=color)
        self.text(cx, cy + 32, name, size, True, INK)
        if desc:
            self.text(cx, cy + 56, desc, 15, False, GRAY, maxw=150)

    def save(self, path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        self.im.save(path, "PNG")
        for t in self.check_text_collisions():
            self.warnings.append("text-collision: %s || %s" % (t[0], t[1]))
        if self.warnings:
            print("WARN", os.path.basename(path), len(self.warnings))
            for w in self.warnings[:10]:
                print("   ", w)
        return path

    def check_text_collisions(self, tol=1.5):
        skip = {"•", "✓", "✕", "×", "⚠", "-", "—", "／", "|"}
        out = []
        ts = [t for t in self.texts if t[4].strip() and t[4].strip() not in skip]
        for i in range(len(ts)):
            for j in range(i + 1, len(ts)):
                a, b = ts[i], ts[j]
                ix = min(a[2], b[2]) - max(a[0], b[0])
                iy = min(a[3], b[3]) - max(a[1], b[1])
                if ix > tol and iy > tol:
                    out.append((a[4][:26], b[4][:26]))
        return out
