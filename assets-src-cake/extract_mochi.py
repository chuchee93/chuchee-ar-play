#!/usr/bin/env python3
"""Magenta-key + despill + component extraction for Mochi cake-plate sheet (4x2)."""
import os
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage

ROOT = os.path.expanduser("~/workspace/chuchee-ar-play-pages")
SRC = os.path.join(ROOT, "assets-src-cake", "mochi-sheet.png")
ASSETS = os.path.join(ROOT, "assets")


def key(path):
    im = Image.open(path).convert("RGB")
    a = np.asarray(im).astype(np.int16)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    m = np.minimum(r, b) - g  # magenta-ness
    alpha = np.clip((90 - m) / 65.0, 0, 1)  # m<=25 opaque, m>=90 transparent
    weak = np.maximum(r, b) < 110  # protect dark browns/purples
    alpha = np.where(weak, np.maximum(alpha, 0.85), alpha)
    out = np.asarray(im).astype(np.float32)
    # despill: pull R and B down toward G where magenta-ish (protect pale pinks)
    spill = np.clip((m - 25) / 65.0, 0, 1)[..., None]
    target = out.copy()
    target[..., 0] = np.minimum(out[..., 0], out[..., 1] + 30)
    target[..., 2] = np.minimum(out[..., 2], out[..., 1] + 30)
    out = out * (1 - spill) + target * spill
    return np.dstack([out, alpha * 255]).astype(np.uint8)


def components(rgba, expect=8):
    mask = rgba[..., 3] > 128
    lab, n = ndimage.label(mask)
    objs = ndimage.find_objects(lab)
    comps = []
    for i, sl in enumerate(objs, 1):
        comps.append(dict(
            id=i, sl=sl, area=int((lab[sl] == i).sum()),
            cx=(sl[1].start + sl[1].stop) / 2,
            cy=(sl[0].start + sl[0].stop) / 2))
    comps.sort(key=lambda c: -c["area"])
    seeds, rest = comps[:expect], comps[expect:]
    print(f"components={n} seed areas={[c['area'] for c in seeds]} rest={[(c['area'], round(c['cx']), round(c['cy'])) for c in rest]}")
    groups = {s["id"]: [s["id"]] for s in seeds}
    for c in rest:  # e.g. tossed plate = its own component -> nearest figure
        if c["area"] < 30:
            continue
        d = [((c["cx"] - s["cx"]) ** 2 + (c["cy"] - s["cy"]) ** 2) ** 0.5 for s in seeds]
        j = int(np.argmin(d))
        print(f"  extra comp area={c['area']} -> seed at ({seeds[j]['cx']:.0f},{seeds[j]['cy']:.0f}) dist={d[j]:.0f}")
        groups[seeds[j]["id"]].append(c["id"])
    # reading order: top row (cy < H/2) left->right, then bottom row
    H = mask.shape[0]
    top = sorted([s for s in seeds if s["cy"] < H / 2], key=lambda s: s["cx"])
    bottom = sorted([s for s in seeds if s["cy"] >= H / 2], key=lambda s: s["cx"])
    assert len(top) == 4 and len(bottom) == 4, (len(top), len(bottom))
    result = []
    for s in top + bottom:
        m = np.isin(lab, groups[s["id"]])
        ys, xs = np.where(m)
        y0, y1, x0, x1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
        crop = rgba[y0:y1, x0:x1].copy()
        dil = ndimage.binary_dilation(m[y0:y1, x0:x1], iterations=2)
        crop[..., 3] = np.where(dil, crop[..., 3], 0)
        result.append(Image.fromarray(crop, "RGBA"))
        print(f"  frame bbox=({x0},{y0})-({x1},{y1}) size={x1-x0}x{y1-y0} parts={len(groups[s['id']])}")
    return result


def normalize(img, idx):
    bbox = img.getchannel("A").point(lambda v: 255 if v > 10 else 0).getbbox()
    img = img.crop(bbox)
    w, h = img.size
    scale = min(420 / h, 470 / w)
    nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
    img = img.resize((nw, nh), Image.LANCZOS)
    canvas = Image.new("RGBA", (480, 480), (0, 0, 0, 0))
    canvas.alpha_composite(img, ((480 - nw) // 2, 465 - nh))
    path = os.path.join(ASSETS, f"npc-mochi-cake-{idx}.png")
    canvas.save(path)
    a = np.asarray(canvas)[..., 3]
    ys, xs = np.where(a > 10)
    print(f"cake-{idx}: src {w}x{h} -> {nw}x{nh} placed x={(480-nw)//2} y={465-nh} "
          f"alpha bbox x {xs.min()}-{xs.max()} y {ys.min()}-{ys.max()} -> {path}")
    return canvas


frames = components(key(SRC))
finals = [normalize(f, i) for i, f in enumerate(frames)]

# enlarged contact sheet on dark bg with labels (fringe check)
cell, label_h = 480, 28
sheet = Image.new("RGB", (4 * cell, 2 * (cell + label_h)), (36, 36, 46))
d = ImageDraw.Draw(sheet)
for i, f in enumerate(finals):
    x, y = (i % 4) * cell, (i // 4) * (cell + label_h)
    sheet.paste(f, (x, y), f)
    d.text((x + 10, y + cell + 7), f"npc-mochi-cake-{i}", fill=(255, 255, 255))
sheet.save(os.path.join(ROOT, "assets-src-cake", "mochi-contact-sheet.png"))
print("contact sheet saved")
