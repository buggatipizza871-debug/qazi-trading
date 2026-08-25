#!/usr/bin/env python3
"""Stress tests: does anything survive a harsher world?"""
import sys,json;sys.path.insert(0,'/tmp/m1')
from fvg_duel import load,old_fvg,new_fvg,stats
from newstrats import pr0010_round,pr0012_orb,pr0013_nr7,pr0015_tod,pr0011_srfade
PAIRS=["EUR_USD","GBP_USD","USD_JPY","AUD_USD"]

def widen(D,mult):
    """Widen the quoted spread by a multiple — ask up, bid down, mid unchanged."""
    T,BO,BH,BL,BC,AO,AH,AL,AC=D
    nBO,nBH,nBL,nBC,nAO,nAH,nAL,nAC=[],[],[],[],[],[],[],[]
    for i in range(len(BC)):
        for b,a,ob,oa in ((BO[i],AO[i],nBO,nAO),(BH[i],AH[i],nBH,nAH),(BL[i],AL[i],nBL,nAL),(BC[i],AC[i],nBC,nAC)):
            mid=(b+a)/2; half=(a-b)/2*mult
            ob.append(mid-half); oa.append(mid+half)
    return (T,nBO,nBH,nBL,nBC,nAO,nAH,nAL,nAC)

def half(D,first):
    n=len(D[0]);s=n//2
    return tuple(x[:s] for x in D) if first else tuple(x[s:] for x in D)

RUN={
 "OLD FVG":   lambda D: sum([old_fvg(D,disp=d,trend=t) for d in (1.0,) for t in (50,)],[]),
 "NEW FVG":   lambda D: sum([new_fvg(D,disp=d,buf=b,sess=s) for d in (1.0,) for b in (0.5,) for s in ("BOTH","LON","NY")],[]),
 "PR-0010":   lambda D: sum([pr0010_round(D,step=s,thresh=t) for s in (0.005,) for t in (0.15,)],[]),
 "PR-0011":   lambda D: sum([pr0011_srfade(D,look=l,touch=t) for l in (60,) for t in (0.2,)],[]),
 "PR-0013":   lambda D: sum([pr0013_nr7(D,n=n) for n in (7,)],[]),
}
SCEN=[("baseline",lambda D:D),("spread x2",lambda D:widen(D,2)),("spread x3",lambda D:widen(D,3)),
      ("first half",lambda D:half(D,True)),("second half",lambda D:half(D,False))]
print(f"{'strategy':<10}"+"".join(f"{s[0]:>15}" for s in SCEN))
print("-"*(10+15*len(SCEN)))
out={}
for name,fn in RUN.items():
    row=[];cells={}
    for sname,tf in SCEN:
        rs=[]
        for p in PAIRS:
            try: rs+=fn(tf(load(p,"M15")))
            except Exception: pass
        s=stats(rs);cells[sname]=s
        row.append(f"{s['avgR']:+.3f}({s['n']//1000}k)" if s['n']>=1000 else f"{s['avgR']:+.3f}({s['n']})")
    out[name]=cells
    print(f"{name:<10}"+"".join(f"{v:>15}" for v in row),flush=True)
json.dump({k:{s:{'n':v['n'],'avgR':v['avgR'],'win':v['win']} for s,v in c.items()} for k,c in out.items()},
          open("/tmp/m1/stress.json","w"),indent=1)
