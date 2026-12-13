#!/usr/bin/env python3
"""Cut Penny band/snow/event sheets: magenta key + despill, connected
components (eroded seeds + nearest-seed assignment; detached bits to
nearest seed body), 480x480, uniform per-sheet scale so median standing
figure height ~=420, bottom y=465."""
import glob, os, statistics
import numpy as np
from PIL import Image, ImageFilter
from scipy import ndimage

ROOT = os.path.expanduser("~/workspace/chuchee-ar-play-pages")
SRC_DIR = os.path.join(ROOT, "assets-src-penny-events")

SHEETS = [
    ("penny-band-sheet", 4, 1, [f"npc-penny-band-{i}" for i in range(4)], [0,1,2,3]),
    ("penny-snow-sheet", 3, 2, [f"npc-penny-snow-{i}" for i in range(6)], [1,2,4,5]),
    ("penny-events-sheet", 4, 3,
     ["event-penny-"+n for n in ["flower","easter","firefly","picnic","berry","honey",
                                 "harvest","halloween","feast","newyear","birthday","market"]],
     [0,3,4,8,11]),  # plain standing poses for median height
    # fix sheet: harvest/birthday overlapped in main sheet, regenerated apart
    ("penny-events-fix-harvest-birth", 2, 1,
     ["event-penny-harvest", "event-penny-birthday"], [0]),
]

BARRIERS = {
    # picnic shoe sole rests on witch-hat tip; birthday pompom touches harvest shoe
    "penny-events-sheet": [("h", 435, 1430, 1580), ("h", 899, 1000, 1260)],
}

def cut_sheet(pattern, cols, rows, names, standing_idx):
    files = sorted(glob.glob(os.path.join(SRC_DIR, f"media-generation-{pattern}-*.png")))
    assert files, pattern
    src = files[-1]
    print(f"\n== {pattern}: {os.path.basename(src)}")
    a = np.array(Image.open(src).convert("RGB")).astype(np.int16)
    R, G, B = a[:,:,0], a[:,:,1], a[:,:,2]
    m = np.minimum(R, B) - G
    bg = (m > 110) & (R > 140) & (B > 110)
    fg = ~bg
    for kind, at, lo, hi in BARRIERS.get(pattern, []):
        if kind == "h":
            fg[at, lo:hi] = False
        else:
            fg[lo:hi, at] = False
    n_poses = cols * rows

    er = ndimage.binary_erosion(fg, iterations=8)
    lab, n = ndimage.label(er, structure=np.ones((3,3)))
    sizes = ndimage.sum(er, lab, range(1, n+1))
    seed_ids = list(np.argsort(-sizes)[:n_poses] + 1)
    seed_mask = np.isin(lab, seed_ids)
    _, inds = ndimage.distance_transform_edt(~seed_mask, return_indices=True)
    nearest_label = lab[inds[0], inds[1]]
    assign = np.where(fg, nearest_label, 0)

    # detached components -> nearest seed BODY (min pixel distance), drop specks
    # distance to each seed
    seed_dist = {}
    for sid in seed_ids:
        seed_dist[sid] = ndimage.distance_transform_edt(lab != sid)
    clab, cn = ndimage.label(fg, structure=np.ones((3,3)))
    for cid in range(1, cn+1):
        comp = clab == cid
        inside = [s for s in seed_ids if np.any(comp & (lab == s))]
        if len(inside) == 1:
            assign[comp] = inside[0]
        elif len(inside) == 0:
            if comp.sum() < 12:
                assign[comp] = 0
                continue
            best = min(seed_ids, key=lambda s: seed_dist[s][comp].min())
            assign[comp] = best

    cents = []
    for sid in seed_ids:
        ys, xs = np.where(lab == sid)
        cents.append((sid, xs.mean(), ys.mean()))
    cents.sort(key=lambda c: c[2])
    ordered = []
    for r in range(rows):
        ordered += sorted(cents[r*cols:(r+1)*cols], key=lambda c: c[1])
    assert len(ordered) == n_poses

    # alpha + despill (as Pip process)
    alpha = np.where(fg, 255, 0).astype(np.uint8)
    eroded1 = ndimage.binary_erosion(fg, iterations=1)
    alpha[eroded1 == False] = 0
    soft = eroded1 & (m > 55) & (m <= 110)
    alpha[soft] = np.clip(255 - (m[soft] - 55) * 3, 60, 255).astype(np.uint8)
    rgb = a.astype(np.float32)
    edge = fg & ~ndimage.binary_erosion(fg, iterations=2)
    excess = np.clip(m - 12, 0, None).astype(np.float32)
    despill = (edge & (m > 12)) | (soft & (m > 55))
    rgb[:,:,0] = np.where(despill, np.clip(rgb[:,:,0] - excess, 0, 255), rgb[:,:,0])
    rgb[:,:,2] = np.where(despill, np.clip(rgb[:,:,2] - excess, 0, 255), rgb[:,:,2])
    rgba = np.dstack([rgb.astype(np.uint8), alpha])

    crops = []
    for (sid, cx, cy), name in zip(ordered, names):
        ys, xs = np.where(assign == sid)
        y0, y1, x0, x1 = ys.min(), ys.max(), xs.min(), xs.max()
        crop = rgba[y0:y1+1, x0:x1+1].copy()
        crop[assign[y0:y1+1, x0:x1+1] != sid] = 0
        img = Image.fromarray(crop, "RGBA")
        img = img.crop(img.getchannel("A").getbbox())
        crops.append((name, img))
        print(f"  {name:26s} src {img.size[0]}x{img.size[1]}")

    med_h = statistics.median([crops[i][1].size[1] for i in standing_idx])
    base_scale = 420.0 / med_h
    print(f"  median standing h={med_h:.0f} base_scale={base_scale:.3f}")

    for name, img in crops:
        w, h = img.size
        scale = min(base_scale, 468 / w, 460 / h)
        nw, nh = max(1, round(w*scale)), max(1, round(h*scale))
        out_img = img.resize((nw, nh), Image.LANCZOS)
        out_img.putalpha(out_img.getchannel("A").filter(ImageFilter.GaussianBlur(0.6)))
        canvas = Image.new("RGBA", (480, 480), (0,0,0,0))
        canvas.alpha_composite(out_img, ((480-nw)//2, 465-nh))
        # detached cleanup: only poses with intended detached bits keep them
        # (value = max centroid-y for kept bits, 480 = keep all)
        keep_detached = {
            "event-penny-firefly": 320, "event-penny-honey": 380,
            "event-penny-feast": 280, "event-penny-newyear": 480,
            "event-penny-birthday": 480, "npc-penny-snow-3": 480,
            "npc-penny-snow-4": 480, "npc-penny-snow-5": 480,
        }
        arr = np.array(canvas)
        mask = arr[:,:,3] > 20
        lab2, cn2 = ndimage.label(mask, structure=np.ones((3,3)))
        if cn2 > 1:
            sizes2 = ndimage.sum(mask, lab2, range(1, cn2+1))
            main = int(np.argmax(sizes2)) + 1
            ymax = keep_detached.get(name, 0)
            for cid in range(1, cn2+1):
                if cid == main:
                    continue
                ys, xs = np.where(lab2 == cid)
                if sizes2[cid-1] < 40 or ys.mean() > ymax:
                    arr[lab2 == cid] = 0
            canvas = Image.fromarray(arr)
        out = os.path.join(ROOT, "assets", f"{name}.png")
        canvas.save(out)
        print(f"  {name:26s} scale {scale:.3f} -> {nw}x{nh} bbox={canvas.getchannel('A').getbbox()}")

for args in SHEETS:
    cut_sheet(*args)

# contact sheet: all 22 on dark + light
all_names = list(dict.fromkeys(n for _,_,_,names,_ in SHEETS for n in names))
for bgc, tag in [((40,40,48,255),"dark"), ((240,240,240,255),"light")]:
    cols = 6
    rows = (len(all_names)+cols-1)//cols
    sheet = Image.new("RGBA", (480*cols, 480*rows), bgc)
    for i, name in enumerate(all_names):
        im = Image.open(os.path.join(ROOT, "assets", f"{name}.png"))
        sheet.alpha_composite(im, ((i%cols)*480, (i//cols)*480))
    sheet.convert("RGB").save(os.path.join(SRC_DIR, f"contact-sheet-{tag}.jpg"), quality=88)
print("\ncontact sheets saved:", len(all_names), "sprites")
