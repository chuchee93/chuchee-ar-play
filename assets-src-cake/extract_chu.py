#!/usr/bin/env python3
"""Magenta-key + despill + 4x2 cell/component extraction for Chu cake-plate sheet."""
import os
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage

ROOT = os.path.expanduser("~/workspace/chuchee-ar-play-pages")
SRC = os.path.join(ROOT, "assets-src-cake", "chu-sheet.png")
ASSETS = os.path.join(ROOT, "assets")


def key(path):
    im = Image.open(path).convert("RGB")
    a = np.asarray(im).astype(np.int16)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    m = np.minimum(r, b) - g  # magenta-ness; pure #FF00FF -> 255
    # opaque at m<=40 (protects pink cake/flower), transparent at m>=110
    alpha = np.clip((110 - m) / 70.0, 0, 1)
    weak = np.maximum(r, b) < 110  # protect dark outlines/purples
    alpha = np.where(weak, np.maximum(alpha, 0.9), alpha)
    out = np.asarray(im).astype(np.float32)
    # despill: pull R and B down toward G where magenta-ish
    spill = np.clip((m - 25) / 70.0, 0, 1)[..., None]
    target = out.copy()
    target[..., 0] = np.minimum(out[..., 0], out[..., 1] + 35)
    target[..., 2] = np.minimum(out[..., 2], out[..., 1] + 35)
    out = out * (1 - spill) + target * spill
    return np.dstack([out, alpha * 255]).astype(np.uint8)


def frames_from_cells(rgba):
    """Whole-sheet components in 4x2 reading order (figures cross grid lines,
    so hard cell cuts clip feet/plate). Frame 7 spec is 'no plate': its plate
    is a fully detached component, so detached extras nearest frame 7 are
    dropped (disclosed in report)."""
    mask = rgba[..., 3] > 128
    lab, n = ndimage.label(mask)
    objs = ndimage.find_objects(lab)
    comps = []
    for i, sl in enumerate(objs, 1):
        comps.append(dict(id=i, sl=sl, area=int((lab[sl] == i).sum()),
                          cx=(sl[1].start + sl[1].stop) / 2,
                          cy=(sl[0].start + sl[0].stop) / 2))
    comps.sort(key=lambda c: -c["area"])
    seeds, rest = comps[:8], comps[8:]
    H = mask.shape[0]
    top = sorted([s for s in seeds if s["cy"] < H / 2], key=lambda s: s["cx"])
    bottom = sorted([s for s in seeds if s["cy"] >= H / 2], key=lambda s: s["cx"])
    assert len(top) == 4 and len(bottom) == 4, (len(top), len(bottom))
    ordered = top + bottom
    groups = {s["id"]: [s["id"]] for s in ordered}
    for c in rest:
        if c["area"] < 25:
            continue
        d = [((c["cx"] - s["cx"]) ** 2 + (c["cy"] - s["cy"]) ** 2) ** 0.5 for s in ordered]
        j = int(np.argmin(d))
        if j == 7:
            print(f"  frame7: dropping detached component area={c['area']} "
                  f"at ({c['cx']:.0f},{c['cy']:.0f}) [floating plate]")
            continue
        print(f"  frame{j}: keeping detached part area={c['area']} "
              f"at ({c['cx']:.0f},{c['cy']:.0f}) dist={d[j]:.0f}")
        groups[ordered[j]["id"]].append(c["id"])
    result = []
    for idx, s in enumerate(ordered):
        m = np.isin(lab, groups[s["id"]])
        ys, xs = np.where(m)
        y0, y1, x0, x1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
        crop = rgba[y0:y1, x0:x1].copy()
        dil = ndimage.binary_dilation(m[y0:y1, x0:x1], iterations=2)
        crop[..., 3] = np.where(dil, crop[..., 3], 0)
        result.append(Image.fromarray(crop, "RGBA"))
        print(f"frame{idx}: bbox=({x0},{y0})-({x1},{y1}) size={x1-x0}x{y1-y0} parts={len(groups[s['id']])}")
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
    path = os.path.join(ASSETS, f"chu-cake-{idx}.png")
    canvas.save(path)
    a = np.asarray(canvas)[..., 3]
    ys, xs = np.where(a > 10)
    print(f"chu-cake-{idx}: src {w}x{h} -> {nw}x{nh} alpha bbox "
          f"x {xs.min()}-{xs.max()} (c={(xs.min()+xs.max())/2:.1f}) y {ys.min()}-{ys.max()} -> {path}")
    return canvas


frames = frames_from_cells(key(SRC))
finals = [normalize(f, i) for i, f in enumerate(frames)]

for bg_name, bg in [("dark", (36, 36, 46)), ("light", (240, 240, 240))]:
    cell, label_h = 480, 28
    sheet = Image.new("RGB", (4 * cell, 2 * (cell + label_h)), bg)
    d = ImageDraw.Draw(sheet)
    for i, f in enumerate(finals):
        x, y = (i % 4) * cell, (i // 4) * (cell + label_h)
        sheet.paste(f, (x, y), f)
        d.text((x + 10, y + cell + 7), f"chu-cake-{i}",
               fill=(255, 255, 255) if bg_name == "dark" else (0, 0, 0))
    out = os.path.join(ROOT, "assets-src-cake", f"chu-contact-{bg_name}.png")
    sheet.save(out)
    print("contact sheet:", out)
