#!/usr/bin/env python3
"""Pip cake-plate sheet: magenta key + despill, 4x2 gutter split,
component assignment (detached tossed plate -> frame 6), normalize
480x480, figure ~420px tall, feet y=465, bbox center x=240."""
import os
import numpy as np
from PIL import Image, ImageFilter
from scipy import ndimage

ROOT = os.path.expanduser("~/workspace/chuchee-ar-play-pages")
SRC = os.path.join(ROOT, "assets-src-cake/pip-sheet.png")

a = np.array(Image.open(SRC).convert("RGB")).astype(np.int16)
H, W = a.shape[:2]
R, G, B = a[:, :, 0], a[:, :, 1], a[:, :, 2]
m = np.minimum(R, B) - G
bg = (m > 110) & (R > 140) & (B > 110)
fg = ~bg

# gutter-centered 4x2 boundaries from projection gaps
xb = [550, 1101, 1775]
yb = 564

def cell_of(cx, cy):
    col = sum(cx > x for x in xb)
    row = 1 if cy > yb else 0
    return row * 4 + col

# assign every fg component to a cell by centroid (plate centroid
# x~1668 < 1775 -> frame 6, not frame 7)
lab, n = ndimage.label(fg, structure=np.ones((3, 3)))
assign = np.full((H, W), -1, dtype=np.int16)
for cid in range(1, n + 1):
    ys, xs = np.where(lab == cid)
    if len(ys) < 8:
        continue
    assign[lab == cid] = cell_of(xs.mean(), ys.mean())
    print(f"comp {cid} area={len(ys)} x{xs.min()}-{xs.max()} y{ys.min()}-{ys.max()} -> frame {cell_of(xs.mean(), ys.mean())}")

# alpha: key + 1px erosion + soft edge
alpha = np.where(fg, 255, 0).astype(np.uint8)
er1 = ndimage.binary_erosion(fg, iterations=1)
alpha[~er1] = 0
soft = er1 & (m > 55) & (m <= 110)
alpha[soft] = np.clip(255 - (m[soft] - 55) * 3, 60, 255).astype(np.uint8)

# despill magenta fringe in 2px edge band + soft pixels
rgb = a.astype(np.float32)
edge = fg & ~ndimage.binary_erosion(fg, iterations=2)
excess = np.clip(m - 12, 0, None).astype(np.float32)
despill = (edge & (m > 12)) | (soft & (m > 55))
rgb[:, :, 0] = np.where(despill, np.clip(rgb[:, :, 0] - excess, 0, 255), rgb[:, :, 0])
rgb[:, :, 2] = np.where(despill, np.clip(rgb[:, :, 2] - excess, 0, 255), rgb[:, :, 2])
rgba = np.dstack([rgb.astype(np.uint8), alpha])

# per-frame crops
crops = []
for i in range(8):
    ys, xs = np.where((assign == i) & (alpha > 0))
    y0, y1, x0, x1 = ys.min(), ys.max(), xs.min(), xs.max()
    crop = rgba[y0:y1 + 1, x0:x1 + 1].copy()
    crop[assign[y0:y1 + 1, x0:x1 + 1] != i] = 0
    img = Image.fromarray(crop, "RGBA")
    img = img.crop(img.getchannel("A").getbbox())
    crops.append(img)
    print(f"frame {i} src bbox {img.size[0]}x{img.size[1]} at x{x0}-{x1} y{y0}-{y1}")

heights = [c.size[1] for c in crops]
common = 420 / float(np.median(heights))
print("heights", heights, "common scale", round(common, 4))

for i, img in enumerate(crops):
    w, h = img.size
    scale = min(common, 468 / w)  # frame 6 (figure+plate) shrinks to fit
    nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
    out_img = img.resize((nw, nh), Image.LANCZOS)
    out_img.putalpha(out_img.getchannel("A").filter(ImageFilter.GaussianBlur(0.6)))
    canvas = Image.new("RGBA", (480, 480), (0, 0, 0, 0))
    canvas.alpha_composite(out_img, (240 - nw // 2, 465 - nh))
    # speck cleanup, keep tossed plate (large)
    arr = np.array(canvas)
    mask = arr[:, :, 3] > 20
    l2, n2 = ndimage.label(mask, structure=np.ones((3, 3)))
    if n2 > 1:
        sizes = ndimage.sum(mask, l2, range(1, n2 + 1))
        main = int(np.argmax(sizes)) + 1
        for cid in range(1, n2 + 1):
            if cid != main and sizes[cid - 1] < 40:
                arr[l2 == cid] = 0
    canvas = Image.fromarray(arr)
    path = os.path.join(ROOT, "assets", f"npc-pip-cake-{i}.png")
    canvas.save(path)
    bb = canvas.getchannel("A").getbbox()
    print(f"frame {i}: {w}x{h} scale {scale:.3f} -> {nw}x{nh} alpha bbox {bb} {path}")

# enlarged contact sheets (dark + light), 4x2 at native 480 each
for name, bgc in [("pip-contact-dark.jpg", (40, 40, 48, 255)),
                  ("pip-contact-light.jpg", (240, 240, 240, 255))]:
    sheet = Image.new("RGBA", (480 * 4, 480 * 2), bgc)
    for i in range(8):
        im = Image.open(os.path.join(ROOT, "assets", f"npc-pip-cake-{i}.png"))
        sheet.alpha_composite(im, ((i % 4) * 480, (i // 4) * 480))
    sheet.convert("RGB").save(os.path.join(ROOT, "assets-src-cake", name), quality=92)
    print(name, sheet.size)
