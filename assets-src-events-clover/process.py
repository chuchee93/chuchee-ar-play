#!/usr/bin/env python3
"""Magenta-key Clover event sheet -> 480x480 assets, figure ~420, feet y=465."""
import os, sys
from PIL import Image
import numpy as np
from scipy import ndimage

ROOT = os.path.expanduser("~/workspace/chuchee-ar-play-pages")
SRC_DIR = os.path.join(ROOT, "assets-src-events-clover")
NAMES = ["flower","easter","firefly","picnic","berry","honey","harvest","halloween","feast","newyear","birthday","market"]

def key_magenta(im):
    a = np.asarray(im.convert("RGB")).astype(np.int16)
    r,g,b = a[:,:,0],a[:,:,1],a[:,:,2]
    # magenta-ness: high R&B, low G
    mag = np.minimum(r,b) - g  # >0 for magenta/pink fringe
    alpha = np.clip(255 - np.maximum(0, mag-18)*4, 0, 255).astype(np.uint8)
    # hard key strong magenta
    alpha[(r>150)&(b>120)&(g<130)&(mag>70)] = 0
    # despill: pull R,B toward G where magenta tint remains on semi/edge pixels
    out = a.astype(np.float32)
    spill = np.clip(mag-10,0,None).astype(np.float32)
    # only where not legitimately pink/red: pink inner ear has r>>b; magenta fringe r~=b
    fringe = (np.abs(r-b)<70) & (mag>10)
    out[:,:,0] = np.where(fringe, out[:,:,0]-spill*0.85, out[:,:,0])
    out[:,:,2] = np.where(fringe, out[:,:,2]-spill*0.85, out[:,:,2])
    rgba = np.dstack([np.clip(out,0,255).astype(np.uint8), alpha])
    return Image.fromarray(rgba,"RGBA")

def components(alpha, min_area=400):
    mask = alpha>40
    lab,n = ndimage.label(mask)
    objs = ndimage.find_objects(lab)
    comps=[]
    for i,sl in enumerate(objs,1):
        area=int((lab[sl]==i).sum())
        if area>=min_area:
            y0,y1=sl[0].start,sl[0].stop; x0,x1=sl[1].start,sl[1].stop
            comps.append(dict(id=i,area=area,bbox=(x0,y0,x1,y1),cx=(x0+x1)/2,cy=(y0+y1)/2))
    return lab,comps

def extract(sheet_path, names, cols, rows, out_prefix="event-clover-"):
    im = Image.open(sheet_path)
    keyed = key_magenta(im)
    alpha = np.asarray(keyed)[:,:,3]
    lab,comps = components(alpha)
    print(sheet_path, im.size, "components>=400:", len(comps))
    for c in sorted(comps,key=lambda c:-c['area'])[:30]:
        print(" ",c)
    W,H = im.size
    # Assign each component to grid cell by centroid; merge all comps in cell (sparkles etc)
    cells={}
    for c in comps:
        col=min(cols-1,int(c['cx']//(W/cols))); row=min(rows-1,int(c['cy']//(H/rows)))
        cells.setdefault((row,col),[]).append(c)
    results={}
    for idx,name in enumerate(names):
        row,col = divmod(idx,cols)
        cs = cells.get((row,col),[])
        if not cs:
            print("MISSING",name); continue
        # keep components: largest + any within cell not tiny noise (>800 or sparkle near main)
        cs_sorted=sorted(cs,key=lambda c:-c['area'])
        keep=[c for c in cs if c['area']>=700]
        if not keep: keep=cs_sorted[:1]
        x0=min(c['bbox'][0] for c in keep); y0=min(c['bbox'][1] for c in keep)
        x1=max(c['bbox'][2] for c in keep); y1=max(c['bbox'][3] for c in keep)
        # mask to kept labels only
        arr=np.asarray(keyed).copy()
        keep_ids=[c['id'] for c in keep]
        m=np.isin(lab,keep_ids)
        arr[~m,3]=0
        crop=Image.fromarray(arr,"RGBA").crop((x0,y0,x1,y1))
        # trim transparent
        bbox=crop.getchannel("A").getbbox()
        if bbox: crop=crop.crop(bbox)
        # scale figure height ~420, but cap width 440
        scale=min(420/crop.height, 440/crop.width)
        nw,nh=max(1,round(crop.width*scale)),max(1,round(crop.height*scale))
        crop=crop.resize((nw,nh),Image.LANCZOS)
        # clean faint alpha fringe after resize
        ca=np.asarray(crop).copy(); ca[ca[:,:,3]<18,3]=0; crop=Image.fromarray(ca,"RGBA")
        canvas=Image.new("RGBA",(480,480),(0,0,0,0))
        canvas.alpha_composite(crop,((480-nw)//2,465-nh))
        out=os.path.join(ROOT,"assets",f"{out_prefix}{name}.png")
        canvas.save(out)
        results[name]=(nw,nh,out)
        print(name,"src bbox", (x0,y0,x1,y1),"->",nw,nh,out)
    return results

if __name__=="__main__":
    extract(os.path.join(SRC_DIR,"media-generation-clover-events-sheet-1-0-3afe926d-44a2-450e-858c-e410063622ee.png"),NAMES,4,3)
    # Grip/tail fixes: firefly+honey from fix1 (its easter rejected, tail visible), easter from fix2
    extract(os.path.join(SRC_DIR,"media-generation-clover-events-fix1-0-4f8f38e2-9e9c-440b-937d-6e386a2018b0.png"),
            ["easter-rejected","firefly","honey"],3,1)
    os.remove(os.path.join(ROOT,"assets","event-clover-easter-rejected.png"))
    extract(os.path.join(SRC_DIR,"media-generation-clover-events-fix2-easter-0-86f454de-9e9d-418e-b97d-7aef12348435.png"),
            ["easter"],1,1)
