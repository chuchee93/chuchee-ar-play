#!/usr/bin/env python3
"""Cut Pip event sheet: magenta key + despill, connected components
(eroded seeds + nearest-seed assignment to split touching poses and
re-attach detached sparkles/drops), 480x480, feet/bottom y=465."""
import glob, os
import numpy as np
from PIL import Image, ImageFilter
from scipy import ndimage

ROOT = os.path.expanduser("~/workspace/chuchee-ar-play-pages")
SRC = sorted(glob.glob(os.path.join(ROOT, "assets-src-events-pip/media-generation-pip-events-sheet-*.png")))[0]
NAMES = ["flower","easter","firefly","picnic","berry","honey",
         "harvest","halloween","feast","newyear","birthday","market"]

a = np.array(Image.open(SRC).convert("RGB")).astype(np.int16)
R, G, B = a[:,:,0], a[:,:,1], a[:,:,2]
m = np.minimum(R, B) - G                     # magenta dominance
bg = (m > 110) & (R > 140) & (B > 110)       # solid magenta + strong blends
fg = ~bg

# --- connected components on eroded mask -> 12 pose seeds ---
er = ndimage.binary_erosion(fg, iterations=8)
lab, n = ndimage.label(er, structure=np.ones((3,3)))
sizes = ndimage.sum(er, lab, range(1, n+1))
seed_ids = list(np.argsort(-sizes)[:12] + 1)
seed_mask = np.isin(lab, seed_ids)
# nearest-seed assignment for every fg pixel (splits thin bridges)
_, inds = ndimage.distance_transform_edt(~seed_mask, return_indices=True)
nearest_label = lab[inds[0], inds[1]]
assign = np.where(fg, nearest_label, 0)
# detached components (sparkles, honey drop, glow dots): assign whole
# component to nearest seed CENTROID so stray sparks don't leak into
# the pose above/below
seed_cents = {}
for sid in seed_ids:
    ys, xs = np.where(lab == sid)
    seed_cents[sid] = (xs.mean(), ys.mean())
clab, cn = ndimage.label(fg, structure=np.ones((3,3)))
for cid in range(1, cn+1):
    comp = clab == cid
    inside = [s for s in seed_ids if np.any(comp & (lab == s))]
    if len(inside) == 1:
        assign[comp] = inside[0]
    elif len(inside) == 0:
        ys, xs = np.where(comp)
        if len(ys) < 8:
            assign[comp] = 0
            continue
        cx, cy = xs.mean(), ys.mean()
        best = min(seed_ids, key=lambda s: (seed_cents[s][0]-cx)**2 + (seed_cents[s][1]-cy)**2)
        assign[comp] = best
    # >=2 seeds: keep pixel-wise nearest-seed split

# order seeds: 4 per row by centroid-y, then centroid-x
cents = []
for sid in seed_ids:
    ys, xs = np.where(lab == sid)
    cents.append((sid, xs.mean(), ys.mean()))
cents.sort(key=lambda c: c[2])
ordered = []
for r in range(3):
    ordered += sorted(cents[r*4:(r+1)*4], key=lambda c: c[1])
assert len(ordered) == 12

# --- alpha: key + 1px erosion + edge despill ---
alpha = np.where(fg, 255, 0).astype(np.uint8)
eroded1 = ndimage.binary_erosion(fg, iterations=1)
alpha[eroded1 == False] = 0
# soft edge: partial alpha where magenta dominance is moderate
soft = eroded1 & (m > 55) & (m <= 110)
alpha[soft] = np.clip(255 - (m[soft] - 55) * 3, 60, 255).astype(np.uint8)

rgb = a.astype(np.float32)
edge = fg & ~ndimage.binary_erosion(fg, iterations=2)   # 2px edge band
excess = np.clip(m - 12, 0, None).astype(np.float32)
despill = (edge & (m > 12)) | (soft & (m > 55))  # + glow/halo pixels
rgb[:,:,0] = np.where(despill, np.clip(rgb[:,:,0] - excess, 0, 255), rgb[:,:,0])
rgb[:,:,2] = np.where(despill, np.clip(rgb[:,:,2] - excess, 0, 255), rgb[:,:,2])
rgba = np.dstack([rgb.astype(np.uint8), alpha])

os.makedirs(os.path.join(ROOT, "assets"), exist_ok=True)
for (sid, cx, cy), name in zip(ordered, NAMES):
    ys, xs = np.where(assign == sid)
    y0, y1, x0, x1 = ys.min(), ys.max(), xs.min(), xs.max()
    crop = rgba[y0:y1+1, x0:x1+1].copy()
    crop[assign[y0:y1+1, x0:x1+1] != sid] = 0
    img = Image.fromarray(crop, "RGBA")
    # trim fully transparent border
    bbox = img.getchannel("A").getbbox()
    img = img.crop(bbox)
    w, h = img.size
    # source standing figure is already ~420px; keep uniform scale,
    # only shrink to fit width/height caps
    scale = min(1.0, 468 / w, 445 / h)
    nw, nh = max(1, round(w*scale)), max(1, round(h*scale))
    img = img.resize((nw, nh), Image.LANCZOS)
    # gentle alpha feather after resize
    al = img.getchannel("A").filter(ImageFilter.GaussianBlur(0.6))
    img.putalpha(al)
    canvas = Image.new("RGBA", (480, 480), (0,0,0,0))
    canvas.alpha_composite(img, ((480-nw)//2, 465-nh))
    out = os.path.join(ROOT, "assets", f"event-pip-{name}.png")
    canvas.save(out)
    print(f"{name:10s} src {w}x{h} scale {scale:.3f} -> {nw}x{nh} bottom=465 {out}")

# --- fix sheet: halloween + market (tail feathers visible, standing) ---
fix_files = sorted(glob.glob(os.path.join(ROOT, "assets-src-events-pip/media-generation-pip-events-fix-*.png")))
if fix_files:
    fa = np.array(Image.open(fix_files[0]).convert("RGB")).astype(np.int16)
    fR, fG, fB = fa[:,:,0], fa[:,:,1], fa[:,:,2]
    fm = np.minimum(fR, fB) - fG
    ffg = ~((fm > 110) & (fR > 140) & (fB > 110))
    flab, fn = ndimage.label(ffg, structure=np.ones((3,3)))
    fsizes = ndimage.sum(ffg, flab, range(1, fn+1))
    fids = list(np.argsort(-fsizes)[:2] + 1)
    # order by centroid x: halloween left, market right; detached bits -> nearest centroid
    fcents = {}
    for fid in fids:
        ys, xs = np.where(flab == fid); fcents[fid] = (xs.mean(), ys.mean())
    fids.sort(key=lambda i: fcents[i][0])
    fassign = np.zeros_like(flab)
    for cid in range(1, fn+1):
        comp = flab == cid
        inside = [i for i in fids if np.any(comp & (flab == i))]
        if len(inside) == 1:
            fassign[comp] = inside[0]
        elif len(inside) == 0:
            ys, xs = np.where(comp)
            if len(ys) >= 8:
                cx, cy = xs.mean(), ys.mean()
                best = min(fids, key=lambda i: (fcents[i][0]-cx)**2 + (fcents[i][1]-cy)**2)
                fassign[comp] = best
    fer1 = ndimage.binary_erosion(ffg, iterations=1)
    falpha = np.where(fer1, 255, 0).astype(np.uint8)
    fsoft = fer1 & (fm > 55) & (fm <= 110)
    falpha[fsoft] = np.clip(255 - (fm[fsoft] - 55) * 3, 60, 255).astype(np.uint8)
    frgb = fa.astype(np.float32)
    fedge = ffg & ~ndimage.binary_erosion(ffg, iterations=2)
    fex = np.clip(fm - 12, 0, None).astype(np.float32)
    fdes = (fedge & (fm > 12)) | (fsoft & (fm > 55))
    frgb[:,:,0] = np.where(fdes, np.clip(frgb[:,:,0] - fex, 0, 255), frgb[:,:,0])
    frgb[:,:,2] = np.where(fdes, np.clip(frgb[:,:,2] - fex, 0, 255), frgb[:,:,2])
    frgba = np.dstack([frgb.astype(np.uint8), falpha])
    for fid, name in zip(fids, ["halloween", "market"]):
        ys, xs = np.where(fassign == fid)
        y0, y1, x0, x1 = ys.min(), ys.max(), xs.min(), xs.max()
        crop = frgba[y0:y1+1, x0:x1+1].copy()
        crop[fassign[y0:y1+1, x0:x1+1] != fid] = 0
        img = Image.fromarray(crop, "RGBA")
        img = img.crop(img.getchannel("A").getbbox())
        w, h = img.size
        scale = min(420 / h, 468 / w)
        nw, nh = max(1, round(w*scale)), max(1, round(h*scale))
        img = img.resize((nw, nh), Image.LANCZOS)
        img.putalpha(img.getchannel("A").filter(ImageFilter.GaussianBlur(0.6)))
        canvas = Image.new("RGBA", (480, 480), (0,0,0,0))
        canvas.alpha_composite(img, ((480-nw)//2, 465-nh))
        canvas.save(os.path.join(ROOT, "assets", f"event-pip-{name}.png"))
        print(f"FIX {name:10s} src {w}x{h} scale {scale:.3f} -> {nw}x{nh} bottom=465")

# speck cleanup: tiny detached fragments (stray sparks) removed;
# honey keeps only its drip drop among small detached pieces
for name in NAMES:
    p = os.path.join(ROOT, "assets", f"event-pip-{name}.png")
    arr = np.array(Image.open(p))
    mask = arr[:,:,3] > 20
    lab2, cn2 = ndimage.label(mask, structure=np.ones((3,3)))
    if cn2 > 1:
        sizes2 = ndimage.sum(mask, lab2, range(1, cn2+1))
        main = int(np.argmax(sizes2)) + 1
        thresh = 100 if name == "honey" else 18
        for cid in range(1, cn2+1):
            if cid != main and sizes2[cid-1] < thresh:
                arr[lab2 == cid] = 0
        Image.fromarray(arr).save(p)

# contact sheet on checker + dark for audit
sheet = Image.new("RGBA", (480*4, 480*3), (40,40,48,255))
for i, name in enumerate(NAMES):
    im = Image.open(os.path.join(ROOT, "assets", f"event-pip-{name}.png"))
    sheet.alpha_composite(im, ((i%4)*480, (i//4)*480))
sheet.convert("RGB").save(os.path.join(ROOT, "assets-src-events-pip/contact-sheet-dark.jpg"), quality=90)
light = Image.new("RGBA", (480*4, 480*3), (240,240,240,255))
for i, name in enumerate(NAMES):
    im = Image.open(os.path.join(ROOT, "assets", f"event-pip-{name}.png"))
    light.alpha_composite(im, ((i%4)*480, (i//4)*480))
light.convert("RGB").save(os.path.join(ROOT, "assets-src-events-pip/contact-sheet-light.jpg"), quality=90)
print("contact sheets saved")
