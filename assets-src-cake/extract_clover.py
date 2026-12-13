#!/usr/bin/env python3
"""Magenta-key + despill Clover cake sheet -> assets/npc-clover-cake-0..7.png
480x480 transparent, common scale (figure ~420px), feet y=465, figure center x=240.
Common scale across frames so the animation does not pulse; frame 6's tossed
plate is kept as a separate component and shifted only if it would clip."""
import os
from PIL import Image
import numpy as np
from scipy import ndimage

ROOT = os.path.expanduser("~/workspace/chuchee-ar-play-pages")
SRC = os.path.join(ROOT, "assets-src-cake", "clover-sheet.png")
COLS, ROWS = 4, 2


def key_magenta(im):
    a = np.asarray(im.convert("RGB")).astype(np.int16)
    r, g, b = a[:, :, 0], a[:, :, 1], a[:, :, 2]
    mag = np.minimum(r, b) - g  # ~250 on #FF00FF bg, <=~45 on pink cake/ears
    # soft alpha only for strong magenta fringe; legit pinks stay opaque
    alpha = np.clip(255 - np.maximum(0, mag - 55) * 3, 0, 255).astype(np.uint8)
    alpha[mag > 110] = 0
    # despill: magenta fringe has r~=b; pink cake/ears have r>>b, leave them
    out = a.astype(np.float32)
    fringe = (np.abs(r - b) < 60) & (mag > 25)
    spill = np.clip(mag - 15, 0, None).astype(np.float32)
    out[:, :, 0] = np.where(fringe, out[:, :, 0] - spill * 0.9, out[:, :, 0])
    out[:, :, 2] = np.where(fringe, out[:, :, 2] - spill * 0.9, out[:, :, 2])
    rgba = np.dstack([np.clip(out, 0, 255).astype(np.uint8), alpha])
    return Image.fromarray(rgba, "RGBA")


def main():
    im = Image.open(SRC)
    W, H = im.size
    cw, ch = W // COLS, H // ROWS
    keyed = key_magenta(im)
    arr = np.asarray(keyed)
    alpha = arr[:, :, 3]
    lab, _ = ndimage.label(alpha > 40)
    objs = ndimage.find_objects(lab)
    comps = []
    for i, sl in enumerate(objs, 1):
        area = int((lab[sl] == i).sum())
        if area >= 120:  # keep plate/crumbs, drop specks
            comps.append(dict(id=i, area=area,
                              bbox=(sl[1].start, sl[0].start, sl[1].stop, sl[0].stop)))
    cells = {}
    for c in comps:
        cx = (c["bbox"][0] + c["bbox"][2]) / 2
        cy = (c["bbox"][1] + c["bbox"][3]) / 2
        cells.setdefault((min(ROWS - 1, int(cy // ch)), min(COLS - 1, int(cx // cw))), []).append(c)

    # common scale from median main-figure height -> ~420px
    heights = []
    for idx in range(8):
        row, col = divmod(idx, COLS)
        main_c = max(cells[(row, col)], key=lambda c: c["area"])
        heights.append(main_c["bbox"][3] - main_c["bbox"][1])
    scale = 420 / float(np.median(heights))
    print("sheet", im.size, "cell", cw, ch, "figure heights", heights, "scale", round(scale, 4))

    for idx in range(8):
        row, col = divmod(idx, COLS)
        cs = cells[(row, col)]
        main_c = max(cs, key=lambda c: c["area"])
        x0 = min(c["bbox"][0] for c in cs); y0 = min(c["bbox"][1] for c in cs)
        x1 = max(c["bbox"][2] for c in cs); y1 = max(c["bbox"][3] for c in cs)
        masked = arr.copy()
        masked[~np.isin(lab, [c["id"] for c in cs]), 3] = 0
        crop = Image.fromarray(masked, "RGBA").crop((x0, y0, x1, y1))
        nw, nh = max(1, round(crop.width * scale)), max(1, round(crop.height * scale))
        crop = crop.resize((nw, nh), Image.LANCZOS)
        ca = np.asarray(crop).copy(); ca[ca[:, :, 3] < 18, 3] = 0
        crop = Image.fromarray(ca, "RGBA")
        # center the main figure (not incl. tossed plate) at x=240; feet bottom y=465
        main_cx = ((main_c["bbox"][0] + main_c["bbox"][2]) / 2 - x0) * scale
        px = round(240 - main_cx)
        py = 465 - nh
        # keep everything inside canvas with >=4px margin
        px = max(4, min(px, 480 - 4 - nw))
        canvas = Image.new("RGBA", (480, 480), (0, 0, 0, 0))
        canvas.alpha_composite(crop, (px, py))
        out = os.path.join(ROOT, "assets", f"npc-clover-cake-{idx}.png")
        canvas.save(out)
        bbox = canvas.getchannel("A").getbbox()
        print(idx, "comps", [(c["area"], c["bbox"]) for c in cs],
              "->", nw, nh, "paste", px, py, "alpha bbox", bbox, out)


if __name__ == "__main__":
    main()
