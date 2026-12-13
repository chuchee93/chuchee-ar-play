#!/usr/bin/env python3
import os
import numpy as np
from PIL import Image
from scipy import ndimage

SRC = os.path.join(os.path.dirname(__file__),
    "media-generation-bramble-events-sheet-2-0-e8ea2337-b2a0-4360-8b2c-eb1b094cd999.png")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NAMES = ["flower","easter","firefly","picnic","berry","honey",
         "harvest","halloween","feast","newyear","birthday","market"]
COLS, ROWS = 3, 4

im = Image.open(SRC).convert("RGB")
W, H = im.size
print("sheet", im.size)
a = np.asarray(im).astype(np.int16)
R, G, B = a[:,:,0], a[:,:,1], a[:,:,2]
# magenta-ness: both R,B high relative to G
mag = np.minimum(R, B) - G          # ~255 for pure #FF00FF, low for art
# alpha: fully transparent where mag>110, opaque where mag<35, ramp between
alpha = np.clip((80 - mag) / 50.0, 0, 1)
# also require R,B dominance for semi pixels to avoid eating purples (lavender: B>R, G mid)
alpha = np.where((R > 90) & (B > 90), alpha, 1.0)
alpha_u8 = (alpha * 255).astype(np.uint8)

# despill: pull excess R/B toward G on semi/edge pixels (magenta fringe)
rgb = a.astype(np.float32)
spill = np.clip(mag - 20, 0, None).astype(np.float32) * (1 - alpha)[:, :, None] if False else None
# apply despill proportional to magenta excess where alpha<1 or near edge
edge = (alpha < 0.99)
excess = np.clip(np.minimum(R, B) - G - 10, 0, None).astype(np.float32)
for ch in (0, 2):
    rgb[:,:,ch] = np.where(edge, rgb[:,:,ch] - excess * 0.85, rgb[:,:,ch])
rgb = np.clip(rgb, 0, 255).astype(np.uint8)

rgba = np.dstack([rgb, alpha_u8])

mask = alpha_u8 > 40
# clean tiny noise
mask = ndimage.binary_opening(mask, structure=np.ones((2,2)))
lab, n = ndimage.label(mask)
print("components", n)
objs = ndimage.find_objects(lab)
comps = []
for i, sl in enumerate(objs, 1):
    ys, xs = sl
    area = int((lab[sl] == i).sum())
    if area < 25:
        continue
    cx, cy = (xs.start+xs.stop)/2, (ys.start+ys.stop)/2
    comps.append(dict(id=i, sl=sl, area=area, cx=cx, cy=cy))
print("kept comps", len(comps))
for c in sorted(comps, key=lambda c:-c['area'])[:20]:
    print(c['id'], c['area'], round(c['cx']), round(c['cy']))

# assign each component to grid cell by centroid
cells = {name: [] for name in NAMES}
mains = []
for c in comps:
    if c['area'] > 10000:
        col = min(COLS-1, int(c['cx'] / W * COLS))
        row = min(ROWS-1, int(c['cy'] / H * ROWS))
        name = NAMES[row*COLS+col]
        cells[name].append(c); mains.append((name, c))
for c in comps:
    if c['area'] <= 10000:
        # detached sparkles/glow: assign to nearest main figure bbox
        def dist(mc):
            sl = mc['sl']
            dx = max(sl[1].start - c['cx'], 0, c['cx'] - sl[1].stop)
            dy = max(sl[0].start - c['cy'], 0, c['cy'] - sl[0].stop)
            return dx*dx + dy*dy
        name = min(mains, key=lambda nc: dist(nc[1]))[0]
        cells[name].append(c)

for name in NAMES:
    cs = cells[name]
    if not cs:
        print(name, "EMPTY"); continue
    # union bbox of components in cell (main figure + detached sparkles/glow)
    x0 = min(c['sl'][1].start for c in cs); x1 = max(c['sl'][1].stop for c in cs)
    y0 = min(c['sl'][0].start for c in cs); y1 = max(c['sl'][0].stop for c in cs)
    # build crop keeping only this cell's components (others transparent)
    crop = rgba[y0:y1, x0:x1].copy()
    keep = np.isin(lab[y0:y1, x0:x1], [c['id'] for c in cs])
    crop[~keep, 3] = 0
    # trim to actual alpha bbox
    ys, xs = np.where(crop[:,:,3] > 10)
    crop = crop[ys.min():ys.max()+1, xs.min():xs.max()+1]
    fig = Image.fromarray(crop, "RGBA")
    # scale: height ~420, width cap 450
    scale = min(420 / fig.height, 450 / fig.width)
    nw, nh = max(1, round(fig.width*scale)), max(1, round(fig.height*scale))
    fig = fig.resize((nw, nh), Image.LANCZOS)
    canvas = Image.new("RGBA", (480, 480), (0,0,0,0))
    canvas.alpha_composite(fig, ((480-nw)//2, 465-nh))
    out = os.path.join(ROOT, "assets", f"event-bramble-{name}.png")
    canvas.save(out)
    print(name, "comps", len(cs), "srcbbox", (x0,y0,x1,y1), "->", (nw,nh), out)

# contact sheet on dark + checker-ish grey for audit
sheet = Image.new("RGBA", (480*4, 480*3), (38,38,48,255))
for i, name in enumerate(NAMES):
    p = os.path.join(ROOT, "assets", f"event-bramble-{name}.png")
    if os.path.exists(p):
        sheet.alpha_composite(Image.open(p), ((i%4)*480, (i//4)*480))
sheet.convert("RGB").save(os.path.join(os.path.dirname(__file__), "contact-sheet.jpg"), quality=88)
print("contact sheet saved")
