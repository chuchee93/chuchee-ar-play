import numpy as np
from PIL import Image
from scipy import ndimage
import os, sys
src=sys.argv[1]
outdir="/home/hatch/workspace/chuchee-ar-play-pages/assets"
names=["flower","easter","firefly","picnic","berry","honey","harvest","halloween","feast","newyear","birthday","market"]
subset=None
if len(sys.argv)>2:
    subset=sys.argv[2].split(","); cols=int(sys.argv[3]); rows=int(sys.argv[4])
else:
    cols,rows=4,3
im=Image.open(src).convert("RGB"); W,H=im.size; print("sheet",W,H)
a=np.array(im).astype(np.int16); r,g,b=a[:,:,0],a[:,:,1],a[:,:,2]
bg=(g<55)&(r>140)&(b>140)&((np.minimum(r,b)-g)>110)
mask=~bg
lab,n=ndimage.label(mask)
sizes=ndimage.sum(mask,lab,range(1,n+1))
print("components",n,"largest",sorted(sizes,reverse=True)[:16])
objs=ndimage.find_objects(lab); cells={}
for i,sl in enumerate(objs,1):
    if sizes[i-1]<60: continue
    ys,xs=np.where(lab[sl]==i)
    cy=sl[0].start+ys.mean(); cx=sl[1].start+xs.mean()
    col=min(cols-1,int(cx/W*cols)); row=min(rows-1,int(cy/H*rows))
    cells.setdefault((row,col),[]).append(i)
print({k:[int(sizes[i-1]) for i in v] for k,v in cells.items()})

def extract(row,col):
    ids=cells.get((row,col),[])
    m=np.isin(lab,ids)
    ys,xs=np.where(m); y0,y1,x0,x1=ys.min(),ys.max()+1,xs.min(),xs.max()+1
    pad=4; y0=max(0,y0-pad); x0=max(0,x0-pad); y1=min(H,y1+pad); x1=min(W,x1+pad)
    crop=np.array(im)[y0:y1,x0:x1].astype(np.float32)
    cm=m[y0:y1,x0:x1]
    cr,cg,cb=crop[:,:,0],crop[:,:,1],crop[:,:,2]
    # alpha: pure magenta g~0 r,b~250 -> 0; ramp by g when r,b high
    high=(cr>140)&(cb>140)
    alpha=np.ones_like(cg)
    alpha=np.where(high, np.clip((cg-18)/45.0,0,1), alpha)
    # also pixels very close to bg color regardless
    # restrict to selected components dilated 2px (anti neighbor leak)
    dil=ndimage.binary_dilation(cm,iterations=2)
    alpha=np.where(dil,alpha,0)
    alpha=np.where(cm,np.maximum(alpha,0.85),alpha)  # interior solid, keep pink flower
    # cut magenta glow halos (min-g high, r~b) but keep pink flower (min-g~42)
    mg=np.minimum(cr,cb)-cg
    glow=np.where(np.abs(cr-cb)<75, np.clip((150-mg)/60.0,0,1), 1.0)
    alpha=alpha*np.where(mg>90,glow,1.0)
    # despill only semi-transparent edge
    solid=alpha>0.5
    band=solid & ~ndimage.binary_erosion(solid,iterations=2)
    edge=((alpha>0)&(alpha<0.98))|band
    excess=np.maximum(0,np.minimum(cr,cb)-cg-15)
    crop[:,:,0]=np.where(edge,cr-excess*0.85,cr)
    crop[:,:,2]=np.where(edge,cb-excess*0.85,cb)
    rgba=np.dstack([np.clip(crop,0,255),alpha*255]).astype(np.uint8)
    rgba[alpha==0,:3]=0
    return Image.fromarray(rgba,"RGBA")

targets=[(name,idx//cols,idx%cols) for idx,name in enumerate(subset or names)]
for name,row,col in targets:
    fig=extract(row,col); fig=fig.crop(fig.getchannel("A").getbbox()); w,h=fig.size
    scale=min(420/h,460/w); nw,nh=max(1,round(w*scale)),max(1,round(h*scale))
    canvas=Image.new("RGBA",(480,480),(0,0,0,0))
    canvas.alpha_composite(fig.resize((nw,nh),Image.LANCZOS),((480-nw)//2,465-nh))
    canvas.save(os.path.join(outdir,f"event-chu-{name}.png"))
    print(name,f"src {w}x{h} -> {nw}x{nh}")
sheet=Image.new("RGBA",(1920,1440),(40,40,60,255))
for i,name in enumerate(names):
    p=os.path.join(outdir,f"event-chu-{name}.png")
    if os.path.exists(p): sheet.alpha_composite(Image.open(p),((i%4)*480,(i//4)*480))
sheet.convert("RGB").save("/home/hatch/workspace/chuchee-ar-play-pages/assets-src-events-chu/contact-sheet.jpg",quality=92)
print("contact saved")
