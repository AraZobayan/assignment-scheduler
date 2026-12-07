# -*- coding: utf-8 -*-
"""检查生成图的非空白包围盒与边距，尽早发现裁切/空白过多。"""
import glob
import os
import sys

from PIL import Image

d = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
for p in sorted(glob.glob(os.path.join(d, "*.png"))):
    im = Image.open(p).convert("L")
    mask = im.point(lambda v: 255 if v < 250 else 0)
    bb = mask.getbbox()
    w, h = im.size
    if not bb:
        print("EMPTY", os.path.basename(p))
        continue
    print("%-46s %5dx%-5d bbox=(%4d,%4d)-(%4d,%4d) margin L%3d T%3d R%3d B%3d" % (
        os.path.basename(p), w, h, bb[0], bb[1], bb[2], bb[3],
        bb[0], bb[1], w - bb[2], h - bb[3]))
