#!/usr/bin/env python3
"""
The Tier-A preregistered ideas, on 2y of real OANDA bid/ask M15.
PR-0010 round-number stop cascade · PR-0012 London-open range breakout
PR-0013 NR7 volatility contraction · PR-0015 time-of-day · PR-0011 S/R fade
Buys fill at ask, sells at bid, stop-first on ties.
"""
import sys,csv,json,datetime as dt,statistics as st
sys.path.insert(0,'/tmp/m1')
from fvg_duel import load,atr,kz,stats

def bracket(D,entries,sl_atr,tp_atr):
    """entries = list of (index, direction). Returns R list."""
    T,BO,BH,BL,BC,AO,AH,AL,AC=D
    M=[(BC[i]+AC[i])/2 for i in range(len(BC))]
    MH=[(BH[i]+AH[i])/2 for i in range(len(BH))];ML=[(BL[i]+AL[i])/2 for i in range(len(BL))]
    A=atr(MH,ML,M);n=len(M);out=[];busy=-1
    for i,d in entries:
        if i<=busy or i+1>=n or A[i] is None: continue
        e=AC[i] if d==1 else BC[i]
        r=sl_atr*A[i]
        sl=e-d*r; tp=e+d*tp_atr*A[i]
        for k in range(i+1,n):
            if d==1:
                if BL[k]<=sl: out.append(-1.0);busy=k;break
                if BH[k]>=tp: out.append(tp_atr/sl_atr);busy=k;break
            else:
                if AH[k]>=sl: out.append(-1.0);busy=k;break
                if AL[k]<=tp: out.append(tp_atr/sl_atr);busy=k;break
        else: busy=n
    return out

def pr0010_round(D,step=0.0050,thresh=0.15,sl=1.5,tp=3.0):
    """Stops cluster at round numbers; price is drawn through then reverses."""
    T,BO,BH,BL,BC,AO,AH,AL,AC=D
    M=[(BC[i]+AC[i])/2 for i in range(len(BC))]
    MH=[(BH[i]+AH[i])/2 for i in range(len(BH))];ML=[(BL[i]+AL[i])/2 for i in range(len(BL))]
    A=atr(MH,ML,M);E=[]
    for i in range(20,len(M)):
        if A[i] is None: continue
        lvl=round(M[i]/step)*step
        d=abs(M[i]-lvl)
        if d>thresh*A[i]: continue
        # sweep through the level then close back
        if ML[i]<lvl and M[i]>lvl and MH[i-1]>lvl: E.append((i,1))
        elif MH[i]>lvl and M[i]<lvl and ML[i-1]<lvl: E.append((i,-1))
    return bracket(D,E,sl,tp)

def pr0012_orb(D,rng_end=8,brk_hours=4,sl=1.5,tp=3.0):
    """London-open range breakout: mark the first hour, trade the break."""
    T,BO,BH,BL,BC,AO,AH,AL,AC=D
    M=[(BC[i]+AC[i])/2 for i in range(len(BC))]
    MH=[(BH[i]+AH[i])/2 for i in range(len(BH))];ML=[(BL[i]+AL[i])/2 for i in range(len(BL))]
    E=[];day=None;hi=lo=None;done=False
    for i in range(len(M)):
        t=T[i]
        if t.date()!=day: day=t.date();hi=lo=None;done=False
        if 7<=t.hour<rng_end:
            hi=MH[i] if hi is None else max(hi,MH[i]); lo=ML[i] if lo is None else min(lo,ML[i])
        elif hi is not None and not done and rng_end<=t.hour<rng_end+brk_hours:
            if M[i]>hi: E.append((i,1));done=True
            elif M[i]<lo: E.append((i,-1));done=True
    return bracket(D,E,sl,tp)

def pr0013_nr7(D,n=7,sl=1.5,tp=3.0):
    """Narrowest range in n bars, then trade the break of it."""
    T,BO,BH,BL,BC,AO,AH,AL,AC=D
    MH=[(BH[i]+AH[i])/2 for i in range(len(BH))];ML=[(BL[i]+AL[i])/2 for i in range(len(BL))]
    M=[(BC[i]+AC[i])/2 for i in range(len(BC))]
    E=[]
    for i in range(n+1,len(M)-1):
        rngs=[MH[k]-ML[k] for k in range(i-n+1,i+1)]
        if rngs[-1]!=min(rngs): continue
        for k in range(i+1,min(i+6,len(M))):
            if M[k]>MH[i]: E.append((k,1));break
            if M[k]<ML[i]: E.append((k,-1));break
    return bracket(D,E,sl,tp)

def pr0015_tod(D,hour=7,dirn=1,sl=1.5,tp=3.0):
    """Time-of-day: enter at a fixed hour, same direction every day."""
    T=D[0];E=[]
    for i in range(20,len(T)-1):
        if T[i].hour==hour and T[i].minute==0: E.append((i,dirn))
    return bracket(D,E,sl,tp)

def pr0011_srfade(D,look=60,touch=0.2,sl=1.5,tp=3.0):
    """Fade a re-test of a level that has already held twice."""
    T,BO,BH,BL,BC,AO,AH,AL,AC=D
    M=[(BC[i]+AC[i])/2 for i in range(len(BC))]
    MH=[(BH[i]+AH[i])/2 for i in range(len(BH))];ML=[(BL[i]+AL[i])/2 for i in range(len(BL))]
    A=atr(MH,ML,M);E=[]
    for i in range(look+2,len(M)):
        if A[i] is None: continue
        hi=max(MH[i-look:i]);lo=min(ML[i-look:i])
        tol=touch*A[i]
        if abs(MH[i]-hi)<tol and M[i]<hi: E.append((i,-1))
        elif abs(ML[i]-lo)<tol and M[i]>lo: E.append((i,1))
    return bracket(D,E,sl,tp)

PAIRS=["EUR_USD","GBP_USD","USD_JPY","AUD_USD"]
TESTS={
 "PR-0010 round-number": [dict(step=s,thresh=t) for s in (0.0050,0.0100) for t in (0.10,0.20)],
 "PR-0012 London ORB":   [dict(rng_end=e,brk_hours=b) for e in (8,9) for b in (3,5)],
 "PR-0013 NR7":          [dict(n=n) for n in (5,7,10,14)],
 "PR-0015 time-of-day":  [dict(hour=h,dirn=d) for h in (7,13) for d in (1,-1)],
 "PR-0011 S/R fade":     [dict(look=l,touch=t) for l in (40,80) for t in (0.15,0.3)],
}
FN={"PR-0010 round-number":pr0010_round,"PR-0012 London ORB":pr0012_orb,
    "PR-0013 NR7":pr0013_nr7,"PR-0015 time-of-day":pr0015_tod,"PR-0011 S/R fade":pr0011_srfade}
res={}
for name,grid in TESTS.items():
    allr=[];cells=[]
    for p in PAIRS:
        D=load(p,"M15")
        n=len(D[0]);sp=int(n*0.7)
        Dtr=tuple(x[:sp] for x in D);Dte=tuple(x[sp:] for x in D)
        for g in grid:
            a=FN[name](Dtr,**g);b=FN[name](Dte,**g)
            if a or b: cells.append((p,g,stats(a),stats(b)));allr+=a+b
    s=stats(allr)
    isp=[c for c in cells if c[2]['n']>=20 and c[3]['n']>=10 and c[2]['avgR']>0]
    stay=[c for c in isp if c[3]['avgR']>0]
    res[name]=dict(n=s['n'],win=s['win'],avgR=s['avgR'],pf=s['pf'],cells=len(cells),
                   oos_n=len(isp),oos_stay=len(stay))
    print(f"  {name:<24} n={s['n']:>6,}  win {s['win']:>5.1f}%  avgR {s['avgR']:+.4f}  PF {s['pf']:.2f}  OOS held {len(stay)}/{len(isp)}",flush=True)
json.dump(res,open("/tmp/m1/newstrats.json","w"),indent=1)
