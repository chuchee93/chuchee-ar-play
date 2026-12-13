#!/usr/bin/env python3
"""Extract Penny sprites from magenta sheets -> 480x480 transparent, bottom y=465."""
import os, sys
import numpy as np
from PIL import Image
from scipy import ndimage

ROOT = os.path.expanduser('~/workspace/chuchee-ar-play-pages')
SRC = os.path.join(ROOT, 'assets-src-penny-core')
OUT = os.path.join(ROOT, 'assets')

def key_magenta(im):
    """RGBA with magenta keyed out + despill."""
    a = np.asarray(im.convert('RGB')).astype(np.int32)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    m = np.minimum(r, b) - g  # magenta-ness
    alpha = np.clip((70 - m) / 45.0, 0, 1)  # m<=25 opaque, m>=70 transparent
    # despill: pull R,B down toward G where magenta-ish but kept
    spill = np.clip(m - 10, 0, None)
    r2 = np.clip(r - spill, 0, 255)
    b2 = np.clip(b - spill, 0, 255)
    out = np.dstack([r2, g, b2, (alpha * 255)]).astype(np.uint8)
    return Image.fromarray(out, 'RGBA')

def clean_components(im, min_frac=0.002):
    a = np.asarray(im).copy()
    mask = a[..., 3] > 40
    lab, n = ndimage.label(mask)
    if n == 0:
        return im
    sizes = ndimage.sum(mask, lab, range(1, n + 1))
    keep = np.zeros(n + 1, bool)
    biggest = sizes.max()
    for i, s in enumerate(sizes, 1):
        if s >= max(60, min_frac * biggest):
            keep[i] = True
    a[~keep[lab], 3] = 0
    return Image.fromarray(a, 'RGBA')

def cell_crop(sheet, cols, rows, col, row):
    W, H = sheet.size
    x0, x1 = round(col * W / cols), round((col + 1) * W / cols)
    y0, y1 = round(row * H / rows), round((row + 1) * H / rows)
    return sheet.crop((x0, y0, x1, y1))

def figure(cell):
    im = clean_components(key_magenta(cell))
    bbox = im.getbbox()
    return im.crop(bbox) if bbox else im


def sheet_figures(sheet, cols, rows):
    """Key whole sheet, label components, assign each figure to a grid cell
    by centroid. Keeps main component + small parts inside its bbox.
    Avoids neighbor fragments that strict cell crops pick up."""
    keyed = key_magenta(sheet)
    a = np.asarray(keyed).copy()
    mask = a[..., 3] > 40
    lab, n = ndimage.label(mask)
    W, H = sheet.size
    comps = []
    objs = ndimage.find_objects(lab)
    for i, sl in enumerate(objs, 1):
        if sl is None:
            continue
        size = int((lab[sl] == i).sum())
        if size < 40:
            continue
        ys, xs = np.nonzero(lab[sl] == i)
        cx = xs.mean() + sl[1].start
        cy = ys.mean() + sl[0].start
        comps.append(dict(id=i, size=size, sl=sl, cx=cx, cy=cy))
    figs = {}
    for row in range(rows):
        for col in range(cols):
            cell = [c for c in comps
                    if col * W / cols <= c['cx'] < (col + 1) * W / cols
                    and row * H / rows <= c['cy'] < (row + 1) * H / rows]
            if not cell:
                continue
            cell.sort(key=lambda c: -c['size'])
            main = cell[0]
            ms = main['sl']
            keep = [main]
            for c in cell[1:]:
                if (ms[1].start - 8 <= c['cx'] <= ms[1].stop + 8
                        and ms[0].start - 8 <= c['cy'] <= ms[0].stop + 8):
                    keep.append(c)
            y0 = min(c['sl'][0].start for c in keep); y1 = max(c['sl'][0].stop for c in keep)
            x0 = min(c['sl'][1].start for c in keep); x1 = max(c['sl'][1].stop for c in keep)
            crop = a[y0:y1, x0:x1].copy()
            keep_ids = {c['id'] for c in keep}
            crop[~np.isin(lab[y0:y1, x0:x1], list(keep_ids)), 3] = 0
            fig = Image.fromarray(crop, 'RGBA')
            figs[(col, row)] = fig.crop(fig.getbbox())
    return figs

def save_norm(fig, name, target_h=420, target_w=None, bottom=465):
    if target_w:
        scale = target_w / fig.width
    else:
        scale = target_h / fig.height
    # cap width so wide poses don't overflow
    if fig.width * scale > 452:
        scale = 452 / fig.width
    nw, nh = max(1, round(fig.width * scale)), max(1, round(fig.height * scale))
    fig = fig.resize((nw, nh), Image.LANCZOS)
    canvas = Image.new('RGBA', (480, 480), (0, 0, 0, 0))
    canvas.alpha_composite(fig, ((480 - nw) // 2, bottom - nh))
    path = os.path.join(OUT, name)
    canvas.save(path)
    print(name, 'fig', nw, nh, 'bbox', canvas.getbbox())
    return canvas

def sheet_file(prefix):
    hits = sorted(f for f in os.listdir(SRC) if f.startswith(prefix) and f.endswith('.png'))
    assert hits, prefix
    return os.path.join(SRC, hits[-1])

def extract_grid(prefix, cols, rows, mapping, scale_mode='height420'):
    """mapping: dict (col,row)->output name. Uniform scale from median fig height."""
    sheet = Image.open(sheet_file(prefix))
    all_figs = sheet_figures(sheet, cols, rows)
    figs = {pos: all_figs[pos] for pos in mapping}
    if scale_mode == 'height420':
        med = float(np.median([f.height for f in figs.values()]))
        for pos, name in mapping.items():
            save_norm(figs[pos], name, target_h=round(420 * figs[pos].height / med))
    elif scale_mode == 'width360':
        for pos, name in mapping.items():
            save_norm(figs[pos], name, target_w=360)
    else:
        raise ValueError(scale_mode)

if __name__ == '__main__':
    jobs = sys.argv[1:] or ['directions']
    if 'directions' in jobs:
        extract_grid('media-generation-penny-directions-sheet-v2', 4, 2, {
            (0, 0): 'npc-penny-front.png',
            (1, 0): 'npc-penny-left.png',
            (2, 0): 'npc-penny-back.png',
            (3, 0): 'npc-penny-right.png',
            (0, 1): 'npc-penny-sw.png',
            (1, 1): 'npc-penny-se.png',
        })
        # portrait = front
        Image.open(os.path.join(OUT, 'npc-penny-front.png')).save(
            os.path.join(OUT, 'npc-penny.png'))
        print('npc-penny.png = front copy')
    if 'nwne' in jobs:
        extract_grid('media-generation-penny-nw-ne-sheet', 2, 1, {
            (0, 0): 'npc-penny-nw.png',
            (1, 0): 'npc-penny-ne.png',
        })
    if 'walk' in jobs:
        m = {}
        for i in range(4):
            m[(i, 0)] = f'npc-penny-walk-side-{i}.png'
            m[(i, 1)] = f'npc-penny-walk-front-{i}.png'
            m[(i, 2)] = f'npc-penny-walk-back-{i}.png'
        extract_grid('media-generation-penny-walk-sheet-v2', 4, 3, m)
    if 'poses' in jobs:
        names = ['hop-crouch', 'hop-air', 'wave', 'cheer',
                 'sit', 'blink', 'talk', 'flavor']
        m = {(i % 4, i // 4): f'npc-penny-{n}.png' for i, n in enumerate(names)}
        # uniform scale anchored on standing frames (blink/talk/flavor/wave)
        sheet = Image.open(sheet_file('media-generation-penny-poses-sheet-v2'))
        figs = sheet_figures(sheet, 4, 2)
        standing = [figs[(2, 0)].height, figs[(1, 1)].height,
                    figs[(2, 1)].height, figs[(3, 1)].height]
        med = float(np.median(standing))
        for pos, name in m.items():
            save_norm(figs[pos], name, target_h=round(420 * figs[pos].height / med))
    if 'sleep' in jobs:
        # sheet came out 2x2; bottom pair is the breathing variant
        extract_grid('media-generation-penny-sleep-sheet', 2, 2, {
            (0, 1): 'npc-penny-sleep-0.png',
            (1, 1): 'npc-penny-sleep-1.png',
        }, scale_mode='width360')

    if 'fix' in jobs:
        sheet = Image.open(sheet_file('media-generation-penny-fix-sit-talk-side2'))
        ff = sheet_figures(sheet, 3, 1)
        sit, talk = ff[(0, 0)], ff[(1, 0)]
        save_norm(talk, 'npc-penny-talk.png', target_h=420)
        save_norm(sit, 'npc-penny-sit.png', target_h=round(420 * sit.height / talk.height))
