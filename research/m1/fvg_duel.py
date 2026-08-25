#!/usr/bin/env python3
"""
OLD FVG vs NEW FVG, on identical real bid/ask bars.

OLD  = the pattern alone. Displacement-born 3-candle gap, trend-aligned,
       entered on FIRST TOUCH. No sweep, no structure break, no session filter.
NEW  = the full course sequence. Liquidity sweep -> body-close BOS with
       displacement leaving a gap -> LIMIT retest of that gap -> stop beyond
       the swept extreme -> 50% off at 1R, stop to break-even, runner.
       Killzones only. Minimum-risk floor of 4x planning spread.

Both pay the REAL spread on the bar they trade: buys fill at ask, sells at bid.
Stops resolve before targets on the same bar (pessimistic).
"""
import csv,sys,datetime as dt
from collections import defaultdict

def load(p,gran="M5"):
    T,BO,BH,BL,BC,AO,AH,AL,AC=[],[],[],[],[],[],[],[],[]
    with open(f"/tmp/m1/data/{p}_{gran}.csv") as f:
        for r in csv.DictReader(f):
            T.append(dt.datetime.fromisoformat(r["time"][:19]))
            BO.append(float(r["bo"]));BH.append(float(r["bh"]));BL.append(float(r["bl"]));BC.append(float(r["bc"]))
            AO.append(float(r["ao"]));AH.append(float(r["ah"]));AL.append(float(r["al"]));AC.append(float(r["ac"]))
    return T,BO,BH,BL,BC,AO,AH,AL,AC

def atr(H,L,C,p=14):
    out=[None]*len(C);a=None;s=0
    for i in range(1,len(C)):
        tr=max(H[i]-L[i],abs(H[i]-C[i-1]),abs(L[i]-C[i-1]))
        if a is None:
            s+=tr
            if i==p: a=s/p
        else: a=(a*(p-1)+tr)/p
        out[i]=a
    return out

def ema(C,p):
    out=[None]*len(C);k=2/(p+1);e=None;s=0
    for i,v in enumerate(C):
        if e is None:
            s+=v
            if i==p-1: e=s/p; out[i]=e
        else: e=v*k+e*(1-k); out[i]=e
    return out

def uk_off(d):
    y=d.year
    def ls(m):
        for day in range(31,24,-1):
            try:
                c=dt.datetime(y,m,day,1,0)
                if c.weekday()==6: return c
            except ValueError: pass
    a,b=ls(3),ls(10)
    return 1 if (a and b and a<=d<b) else 0
def kz(d):
    h=(d+dt.timedelta(hours=uk_off(d))).hour
    if 7<=h<10: return "LON"
    if 13<=h<16: return "NY"
    return None

# ---------- OLD: pattern only, first touch ----------
def old_fvg(D,disp=1.0,trend=50,sl_atr=1.5,tp_atr=3.0):
    T,BO,BH,BL,BC,AO,AH,AL,AC=D
    M=[(BC[i]+AC[i])/2 for i in range(len(BC))]
    MH=[(BH[i]+AH[i])/2 for i in range(len(BH))]
    ML=[(BL[i]+AL[i])/2 for i in range(len(BL))]
    MO=[(BO[i]+AO[i])/2 for i in range(len(BO))]
    A=atr(MH,ML,M); E=ema(M,trend)
    trades=[];pos=None;gaps=[]
    for i in range(2,len(M)):
        if pos:
            if pos["d"]==1:
                if BL[i]<=pos["sl"]: trades.append(-1.0);pos=None;continue
                if BH[i]>=pos["tp"]: trades.append(tp_atr/sl_atr);pos=None;continue
            else:
                if AH[i]>=pos["sl"]: trades.append(-1.0);pos=None;continue
                if AL[i]<=pos["tp"]: trades.append(tp_atr/sl_atr);pos=None;continue
        if A[i] is None or E[i] is None or i<trend+5: continue
        up=E[i]>E[i-5]
        if not pos:
            for g in reversed(gaps):
                if not g[4]: continue
                lo,hi,bull,born,_=g
                if ML[i]<=hi and MH[i]>=lo:
                    g[4]=False
                    if bull and up:
                        e=AC[i]; d=1; sl=e-sl_atr*A[i]; tp=e+tp_atr*A[i]
                        pos={"d":d,"sl":sl,"tp":tp}
                    elif (not bull) and (not up):
                        e=BC[i]; d=-1; sl=e+sl_atr*A[i]; tp=e-tp_atr*A[i]
                        pos={"d":d,"sl":sl,"tp":tp}
                    break
        body=abs(M[i-1]-MO[i-1])
        if body>=disp*A[i]:
            if MH[i-2]<ML[i]: gaps.append([MH[i-2],ML[i],True,i,True])
            elif ML[i-2]>MH[i]: gaps.append([ML[i-2],MH[i],False,i,True])
        if len(gaps)>400: gaps=gaps[-200:]
    return trades

# ---------- NEW: full sequence, limit retest ----------
def new_fvg(D,disp=1.0,buf=0.5,boswin=12,expiry=16,runner=2.5,sess="BOTH",tth=False):
    T,BO,BH,BL,BC,AO,AH,AL,AC=D
    M=[(BC[i]+AC[i])/2 for i in range(len(BC))]
    MH=[(BH[i]+AH[i])/2 for i in range(len(BH))]
    ML=[(BL[i]+AL[i])/2 for i in range(len(BL))]
    MO=[(BO[i]+AO[i])/2 for i in range(len(BO))]
    A=atr(MH,ML,M)
    n=len(M);trades=[];i=60
    bars_day=288
    while i<n-2:
        d=T[i]
        z=kz(d)
        if z is None or (sess!="BOTH" and z!=sess) or (tth and d.weekday() not in (1,2,3)) or A[i] is None:
            i+=1;continue
        spread=AC[i]-BC[i]
        lo24=min(ML[max(0,i-bars_day):i]);hi24=max(MH[max(0,i-bars_day):i])
        # swings
        sh=[k for k in range(max(1,i-40),i-1) if MH[k]>=MH[k-1] and MH[k]>=MH[k+1]]
        sl_=[k for k in range(max(1,i-40),i-1) if ML[k]<=ML[k-1] and ML[k]<=ML[k+1]]
        swept=None
        for pool,dirn in ((lo24,1),(hi24,-1)):
            if dirn==1 and ML[i]<pool and M[i]>pool and min(MO[i],M[i])>pool: swept=(1,pool,ML[i]);break
            if dirn==-1 and MH[i]>pool and M[i]<pool and max(MO[i],M[i])<pool: swept=(-1,pool,MH[i]);break
        if not swept: i+=1;continue
        b,_,ext=swept;si=i
        bos=None
        for j in range(i+1,min(i+1+boswin,n)):
            if A[j] is None: continue
            body=abs(M[j]-MO[j])
            if body<disp*A[j]: continue
            if b==1 and sh:
                lvl=MH[sh[-1]]
                if M[j]>lvl and j>=2 and MH[j-2]<ML[j]: bos=(j,MH[j-2],ML[j]);break
            if b==-1 and sl_:
                lvl=ML[sl_[-1]]
                if M[j]<lvl and j>=2 and ML[j-2]>MH[j]: bos=(j,MH[j],ML[j-2]);break
        if not bos: i=si+1;continue
        jb,glo,ghi=bos
        entry=ghi if b==1 else glo
        stop=ext-buf*A[jb] if b==1 else ext+buf*A[jb]
        risk=(entry-stop) if b==1 else (stop-entry)
        plan=1.5*spread
        if risk<4*plan or spread>0.25*risk: i=jb+1;continue
        filled=None
        for k in range(jb+1,min(jb+1+expiry,n)):
            if b==1 and AL[k]<=entry: filled=k;break
            if b==-1 and BH[k]>=entry: filled=k;break
            if b==1 and M[k]<glo: break
            if b==-1 and M[k]>ghi: break
        if not filled: i=jb+1;continue
        e=entry+(AC[filled]-BC[filled]) if b==1 else entry-(AC[filled]-BC[filled])
        r=(e-stop) if b==1 else (stop-e)
        if r<=0: i=jb+1;continue
        tp1=e+r if b==1 else e-r
        tpr=e+runner*r if b==1 else e-runner*r
        half=False;tot=0.0;cs=stop;done=False
        for k in range(filled,n):
            if b==1:
                if BL[k]<=cs:
                    tot=-1.0 if not half else tot; done=True;break
                if not half and BH[k]>=tp1: tot+=0.5;half=True;cs=e
                if half and BH[k]>=tpr: tot+=0.5*runner;done=True;break
            else:
                if AH[k]>=cs:
                    tot=-1.0 if not half else tot; done=True;break
                if not half and AL[k]<=tp1: tot+=0.5;half=True;cs=e
                if half and AL[k]<=tpr: tot+=0.5*runner;done=True;break
        if not done:
            last=M[n-1]
            tot+=((last-e)/r if b==1 else (e-last)/r)*(0.5 if half else 1.0)
        trades.append(tot)
        i=filled+1
    return trades

def stats(rs):
    if not rs: return dict(n=0,avgR=0,win=0,net=0,dd=0,pf=0)
    eq=1;peak=1;mdd=0
    for r in rs:
        eq*=(1+r*0.015)
        peak=max(peak,eq);mdd=max(mdd,(peak-eq)/peak)
    w=[r for r in rs if r>0];l=[r for r in rs if r<0]
    gp=sum(w);gl=abs(sum(l))
    return dict(n=len(rs),avgR=sum(rs)/len(rs),win=100*len(w)/len(rs),
                net=(eq-1)*100,dd=mdd*100,pf=gp/gl if gl else float('inf'))

if __name__=="__main__":
    PAIRS=["EUR_USD","GBP_USD","USD_JPY","AUD_USD"]
    OLD=[];NEW=[]
    per={}
    for p in PAIRS:
        D=load(p)
        o=[];nw=[]
        for disp in (0.6,0.8,1.0,1.3,1.6,2.0):
            for tr in (20,35,50,75):
                o+=old_fvg(D,disp=disp,trend=tr)
        for disp in (0.5,0.75,1.0,1.5):
            for buf in (0.1,0.3,0.5,1.0):
                for sess in ("BOTH","LON","NY"):
                    for tth in (False,True):
                        nw+=new_fvg(D,disp=disp,buf=buf,sess=sess,tth=tth)
        per[p]=(stats(o),stats(nw))
        OLD+=o;NEW+=nw
        print(f"  {p}: old n={len(o):,}  new n={len(nw):,}",flush=True)
    import json
    json.dump({"old":OLD,"new":NEW,"per":{k:[v[0],v[1]] for k,v in per.items()}},open("/tmp/m1/duel.json","w"))
    print("\n"+"="*86)
    print(f"{'':<10}{'TRADES':>9}{'WIN%':>8}{'AVG R':>9}{'NET %':>10}{'MAX DD%':>10}{'PF':>8}")
    print("="*86)
    for nm,rs in (("OLD FVG",OLD),("NEW FVG",NEW)):
        s=stats(rs)
        print(f"{nm:<10}{s['n']:>9,}{s['win']:>8.1f}{s['avgR']:>9.4f}{s['net']:>10.1f}{s['dd']:>10.1f}{s['pf']:>8.2f}")
