"""生成 iOS app 图标（维护者所有，ios/assets/）。

设计：深色底 + 薄荷色 ECG 波形（一个明显 R 波尖峰）+ 右下角小 RR 字样。
iOS 会自己做圆角遮罩，所以输出满幅方块 PNG。
"""
from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

OUT = Path(__file__).resolve().parent
BG_TOP = (10, 18, 32)
BG_BOTTOM = (18, 34, 56)
TRACE = (61, 220, 151)     # mint
TRACE_DIM = (32, 120, 92)
GRID = (28, 48, 70)


def make(size: int) -> Image.Image:
    # 4x 超采样再缩小，边缘更干净
    ss = 4
    s = size * ss
    img = Image.new("RGB", (s, s), BG_TOP)
    d = ImageDraw.Draw(img)

    # 纵向渐变背景
    for y in range(s):
        t = y / max(1, s - 1)
        c = tuple(int(BG_TOP[i] + (BG_BOTTOM[i] - BG_TOP[i]) * t) for i in range(3))
        d.line([(0, y), (s, y)], fill=c)

    # 淡淡的心电图网格
    step = s // 10
    for i in range(1, 10):
        w = max(1, ss // 2)
        d.line([(i * step, 0), (i * step, s)], fill=GRID, width=w)
        d.line([(0, i * step), (s, i * step)], fill=GRID, width=w)

    # ECG 波形：平 → 小 P → 深 Q → 大 R 尖峰 → 深 S → 平 → T
    margin = s * 0.12
    base_y = s * 0.56
    width = s - 2 * margin
    pts = []

    def add(t: float, dy: float) -> None:
        pts.append((margin + width * t, base_y + s * dy))

    add(0.00, 0.0)
    add(0.14, 0.0)
    add(0.20, -0.030)   # P
    add(0.25, 0.0)
    add(0.31, 0.0)
    add(0.345, 0.055)   # Q
    add(0.40, -0.330)   # R 尖峰
    add(0.445, 0.120)   # S
    add(0.49, 0.0)
    add(0.56, 0.0)
    add(0.63, -0.105)   # T
    add(0.70, 0.0)
    add(0.80, 0.0)
    add(0.86, -0.030)   # 第二个 P，暗示连续
    add(0.90, 0.0)
    add(1.00, 0.0)

    lw = max(2, int(s * 0.030))
    d.line(pts, fill=TRACE, width=lw, joint="curve")

    # 端点小圆点，强调"正在采"
    r = lw * 1.6
    for (x, y) in (pts[0], pts[-1]):
        d.ellipse([x - r, y - r, x + r, y + r], fill=TRACE_DIM)

    # 右下角 RR
    fs = int(s * 0.20)
    font = None
    for cand in (
        "C:/Windows/Fonts/seguisb.ttf",
        "C:/Windows/Fonts/arialbd.ttf",
        "/System/Library/Fonts/SFNSDisplay-Bold.ttf",
    ):
        try:
            font = ImageFont.truetype(cand, fs)
            break
        except OSError:
            continue
    if font is None:
        font = ImageFont.load_default()
    text = "RR"
    tb = d.textbbox((0, 0), text, font=font)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    pad = int(s * 0.07)
    d.text((s - pad - tw - tb[0], s - pad - th - tb[1]), text, font=font, fill=TRACE_DIM)

    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    targets = {
        "AppIcon60x60@2x.png": 120,
        "AppIcon60x60@3x.png": 180,
        "AppIcon1024.png": 1024,
        "AppIcon76x76@2x.png": 152,  # iPad 用不上，留着无妨
    }
    for name, size in targets.items():
        img = make(size)
        path = OUT / name
        img.save(path, "PNG", optimize=True)
        print(f"{path.name}: {size}x{size}, {path.stat().st_size} bytes")


if __name__ == "__main__":
    main()
