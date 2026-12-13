#!/usr/bin/env python3
"""Magenta-key + despill + connected-component extraction for Mochi event sprites."""
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage
import os

ROOT = os.path.expanduser("~/workspace/chuchee-ar-play-pages")
SRC = os.path.join(ROOT, "assets-src-events-mochi")
ASSETS = os.path.join(ROOT, "assets")

MAIN = os.path.join(SRC, "media-generation-mochi-events-sheet-0-01803553-994b-4c0a-9a56-4851a8449e7a.png")
FIX = os.path.join(SRC, "media-generation-mochi-events-fix-sheet-0-717bbcff-ceb8-4731-b9d6-13a280e435e6.png")
PICNIC = os.path.join(SRC, "media-generation-mochi-events-picnic-fix-0-285639d1-2acf-4467-9ba6-7e6b63a823ba.png")

def key(path):
    im = Image.open(path).convert("RGB")
    a = np.asarray(im).astype(np.int16)
    r, g, b = a[...,0], a[...,1], a[...,2]
    # magenta-ness: both R and B well above G
    m = np.minimum(r, b) - g
    # alpha ramp: m<=25 opaque, m>=90 transparent
    alpha = np.clip((90 - m) / 65.0, 0, 1)
    # also require R,B reasonably high for full key (protect dark purples/browns)
    weak = (np.maximum(r, b) < 110)
    alpha = np.where(weak, np.maximum(alpha, 0.85), alpha)
    out = np.asarray(im).astype(np.float32)
    # despill: where magenta-ish, pull R and B down toward G
    spill = np.clip((m - 10) / 80.0, 0, 1)[..., None]
    target = out.copy()
    target[...,0] = np.minimum(out[...,0], out[...,1] + 30)
    target[...,2] = np.minimum(out[...,2], out[...,1] + 30)
    out = out * (1 - spill) + target * spill
    rgba = np.dstack([out, alpha * 255]).astype(np.uint8)
    return rgba

def components(rgba, expect):
    mask = rgba[...,3] > 128
    lab, n = ndimage.label(mask)
    objs = ndimage.find_objects(lab)
    comps = []
    for i, sl in enumerate(objs, 1):
        area = int((lab[sl] == i).sum())
        comps.append(dict(id=i, sl=sl, area=area,
                          cx=(sl[1].start+sl[1].stop)/2, cy=(sl[0].start+sl[0].stop)/2))
    comps.sort(key=lambda c: -c["area"])
    seeds = comps[:expect]
    rest = comps[expect:]
    # assign small comps (sparks, drips, grass) to nearest seed centroid if close
    groups = {s["id"]: [s["id"]] for s in seeds}
    H, W = mask.shape
    for c in rest:
        if c["area"] < 30:
            continue
        d = [((c["cx"]-s["cx"])**2 + (c["cy"]-s["cy"])**2)**0.5 for s in seeds]
        j = int(np.argmin(d))
        if d[j] < 0.22 * max(H, W):
            groups[seeds[j]["id"]].append(c["id"])
    # sort seeds reading order: row bands then x
    seeds_sorted = sorted(seeds, key=lambda s: (round(s["cy"] / (H/ max(1,round(expect/4)) if expect>4 else H)), s["cx"])) if expect > 4 else sorted(seeds, key=lambda s: s["cx"])
    if expect == 12:
        rows = [sorted(seeds[i*4:(i+1)*4], key=lambda s: s["cx"]) if False else None for i in range(3)]
        by_y = sorted(seeds, key=lambda s: s["cy"])
        seeds_sorted = []
        for i in range(3):
            seeds_sorted += sorted(by_y[i*4:(i+1)*4], key=lambda s: s["cx"])
    result = []
    for s in seeds_sorted:
        ids = groups[s["id"]]
        m = np.isin(lab, ids)
        ys, xs = np.where(m)
        y0, y1, x0, x1 = ys.min(), ys.max()+1, xs.min(), xs.max()+1
        crop = rgba[y0:y1, x0:x1].copy()
        crop[...,3] = np.where(m[y0:y1, x0:x1], crop[...,3], 0)
        # keep soft alpha only inside dilated mask to avoid magenta halo pixels
        dil = ndimage.binary_dilation(m[y0:y1, x0:x1], iterations=2)
        crop[...,3] = np.where(dil, crop[...,3], 0)
        result.append(Image.fromarray(crop, "RGBA"))
        print(f"  comp area={s['area']} bbox=({x0},{y0})-({x1},{y1}) size={x1-x0}x{y1-y0} parts={len(ids)}")
    return result

def normalize(img, name):
    bbox = img.getchannel("A").point(lambda v: 255 if v > 10 else 0).getbbox()
    img = img.crop(bbox)
    w, h = img.size
    scale = min(420 / h, 460 / w)
    nw, nh = max(1, round(w*scale)), max(1, round(h*scale))
    img = img.resize((nw, nh), Image.LANCZOS)
    canvas = Image.new("RGBA", (480, 480), (0,0,0,0))
    canvas.alpha_composite(img, ((480-nw)//2, 465-nh))
    path = os.path.join(ASSETS, f"event-mochi-{name}.png")
    canvas.save(path)
    print(f"{name}: src {w}x{h} -> {nw}x{nh} bottom=465 -> {path}")
    return canvas

jobs = {}
print("MAIN sheet (12):")
main = components(key(MAIN), 12)
main_names = ["flower","easter","firefly","picnic-orig","berry-orig","honey-orig",
              "harvest","halloween-orig","feast","newyear","birthday","market"]
for n, img in zip(main_names, main):
    if not n.endswith("-orig"):
        jobs[n] = img
print("FIX sheet (4): picnic-orig2, honey, halloween, berry")
fix = components(key(FIX), 4)
jobs["honey"], jobs["halloween"], jobs["berry"] = fix[1], fix[2], fix[3]
print("PICNIC single:")
jobs["picnic"] = components(key(PICNIC), 1)[0]

# newyear touched honey-orig in MAIN (merged component) -> regenerated single
print("NEWYEAR single:")
jobs["newyear"] = components(key(os.path.join(SRC, "media-generation-mochi-events-newyear-fix-0-4e5bcbe6-18f7-4cc4-898f-b95c0d4a249a.png")), 1)[0]

order = ["flower","easter","firefly","picnic","berry","honey","harvest",
         "halloween","feast","newyear","birthday","market"]
finals = {n: normalize(jobs[n], n) for n in order}

# contact sheet on dark + checker-ish bg with labels
cols, rows, cell = 4, 3, 300
sheet = Image.new("RGB", (cols*cell, rows*(cell+24)), (38,38,48))
d = ImageDraw.Draw(sheet)
for i, n in enumerate(order):
    x, y = (i % cols)*cell, (i//cols)*(cell+24)
    thumb = finals[n].resize((cell, cell), Image.LANCZOS)
    sheet.paste(thumb, (x, y), thumb)
    d.text((x+8, y+cell+5), n, fill=(255,255,255))
sheet.save(os.path.join(SRC, "contact-sheet.png"))
print("contact sheet saved")
