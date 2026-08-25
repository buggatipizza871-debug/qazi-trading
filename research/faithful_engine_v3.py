#!/usr/bin/env python3
"""
COURSE-FAITHFUL ICT/FVG BACKTEST — mechanisation of THE COURSE METHOD +
FVG KEY v3, real Yahoo candles, no synthetic data, no look-ahead.

Pipeline per trade (all inside killzones, completed-candle decisions only):
 1. DAILY BIAS from COMPLETED days only:
      sweep-reversal: yesterday wicked through prior-day extreme and closed
      back inside -> bias away from the sweep; else close-vs-prior-close.
 2. KILLZONE filter (UK): London 07:00-10:00, NY 13:00-16:00 (UTC+1 in Aug/BST
      approx; stated assumption). Optional Tue-Thu only.
 3. SWEEP: bar wicks through a liquidity pool (prior-day H/L, Asian range H/L,
      rolling 24h extreme) AGAINST bias direction, body closes back inside.
 4. MSS/BOS: within `boswin` bars, a candle BODY closes beyond the most recent
      opposite 3-bar swing, in the bias direction, with DISPLACEMENT
      (body >= disp*ATR14) leaving a real wick-gap FVG.
 5. ENTRY: limit at the FVG near edge or 50% (retest — never first-touch
      market entry), valid `expiry` bars, zone must be virgin.
 6. STOP: beyond the swept extreme +/- buffer*ATR.
      GATES (KEY v3): risk >= 4 * (1.5*spread); spread <= 25% of risk.
 7. MANAGEMENT: TP1 at 1R -> take 50%, stop to break-even; runner to `runner`R.
      Same-bar ambiguity resolved SL-first (pessimistic).
 8. DXY filter (optional): EURUSD/GBPUSD need opposite DXY daily bias,
      USDJPY same-direction; AUDUSD exempt (0% index weight).
 9. Costs: full spread charged on every entry fill.
"""
import json, math, csv, time
from datetime import datetime, timezone, timedelta

DATA="/tmp/sweep/data"
SPREAD={"EURUSD":0.00007,"GBPUSD":0.00009,"USDJPY":0.009,"AUDUSD":0.00012}
PAIRS=[("EURUSD_X","EURUSD"),("GBPUSD_X","GBPUSD"),("USDJPY_X","USDJPY"),("AUDUSD_X","AUDUSD")]
def uk_offset(ts):
    """UK clock offset for a UTC timestamp. BST = last Sunday in March 01:00 UTC
    to last Sunday in October 01:00 UTC. A fixed +1 was a real bug: the 2-year
    datasets span winter, so every winter killzone was shifted by an hour."""
    d=datetime.fromtimestamp(ts,tz=timezone.utc)
    y=d.year
    def last_sun(month):
        for day in range(31,24,-1):
            try:
                c=datetime(y,month,day,1,0,tzinfo=timezone.utc)
                if c.weekday()==6: return c
            except ValueError: continue
        return None
    start,end=last_sun(3),last_sun(10)
    return 1 if (start and end and start<=d<end) else 0

def load(fname):
    j=json.load(open(f"{DATA}/{fname}.json"))
    r=j["chart"]["result"][0]; q=r["indicators"]["quote"][0]
    T,O,H,L,C=[],[],[],[],[]
    for i,ts in enumerate(r["timestamp"]):
        o,h,l,c=q["open"][i],q["high"][i],q["low"][i],q["close"][i]
        if None in (o,h,l,c): continue
        if h<max(o,c): h=max(o,c)
        if l>min(o,c): l=min(o,c)
        T.append(int(ts));O.append(o);H.append(h);L.append(l);C.append(c)
    return T,O,H,L,C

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

def daily_agg(T,O,H,L,C):
    """UTC-day aggregation from intraday bars (completed days only usable)."""
    days={}
    for i in range(len(T)):
        d=datetime.fromtimestamp(T[i],tz=timezone.utc).date()
        if d not in days: days[d]=[O[i],H[i],L[i],C[i]]
        else:
            v=days[d]; v[1]=max(v[1],H[i]); v[2]=min(v[2],L[i]); v[3]=C[i]
    return dict(sorted(days.items()))

def daily_bias_map(days):
    """bias for day X computed ONLY from days before X."""
    ks=list(days.keys()); bias={}
    for i in range(2,len(ks)):
        y=days[ks[i-1]]; p=days[ks[i-2]]   # yesterday, day before
        b=0
        if y[2]<p[2] and y[3]>p[2]: b=1        # swept prior low, closed back -> bullish
        elif y[1]>p[1] and y[3]<p[1]: b=-1     # swept prior high, closed back -> bearish
        else: b=1 if y[3]>p[3] else -1         # fallback: close vs prior close
        bias[ks[i]]=b
    return bias

def swings(H,L,i0,i1):
    """3-bar fractal swing highs/lows in [i0,i1)."""
    sh=[];sl=[]
    for i in range(max(i0,1),min(i1,len(H)-1)):
        if H[i]>=H[i-1] and H[i]>=H[i+1]: sh.append(i)
        if L[i]<=L[i-1] and L[i]<=L[i+1]: sl.append(i)
    return sh,sl

def run(T,O,H,L,C,A,dbias,dxy_bias,pair,spread,cfg):
    kz,days_tth,disp,buf,entry50,runner,use_dxy,boswin,expiry=cfg
    n=len(T); trades=[]; setups=0; fills=0
    # precompute per-bar UK hour/date/weekday
    HRS=[];DTS=[];WDS=[]
    for ts in T:
        dt=datetime.fromtimestamp(ts,tz=timezone.utc)+timedelta(hours=uk_offset(ts))
        HRS.append(dt.hour+dt.minute/60);DTS.append(dt.date());WDS.append(dt.weekday())
    def in_kz(i):
        h=HRS[i]
        lon=7<=h<10; ny=13<=h<16
        return (lon if kz=="LON" else ny if kz=="NY" else (lon or ny))
    # daily pools: prior day H/L, asian range (01:00-05:00 UK), rolling 24h ext
    day_hl={}
    for i in range(n):
        d=DTS[i]
        if d not in day_hl: day_hl[d]=[H[i],L[i]]
        else: day_hl[d][0]=max(day_hl[d][0],H[i]); day_hl[d][1]=min(day_hl[d][1],L[i])
    dates=sorted(set(DTS)); prev_day={}
    for j in range(1,len(dates)): prev_day[dates[j]]=day_hl[dates[j-1]]
    asian={}
    for i in range(n):
        if 1<=HRS[i]<5:
            d=DTS[i]
            if d not in asian: asian[d]=[H[i],L[i]]
            else: asian[d][0]=max(asian[d][0],H[i]); asian[d][1]=min(asian[d][1],L[i])
    bars_per_day = 96 if (T[1]-T[0])==900 else (288 if (T[1]-T[0])==300 else 24)

    i=30
    while i<n-2:
        d=DTS[i]
        b=dbias.get(d,0)
        if b==0 or not in_kz(i) or (days_tth and WDS[i] not in (1,2,3)) or A[i] is None:
            i+=1; continue
        if use_dxy and pair!="AUDUSD":
            dxb=dxy_bias.get(d,0)
            need = -b if pair in ("EURUSD","GBPUSD") else b
            if dxb!=need: i+=1; continue
        # pools against bias: for LONG bias we need a sweep of a LOW pool
        pd=prev_day.get(d); ar=asian.get(d)
        lo24=min(L[max(0,i-bars_per_day):i]); hi24=max(H[max(0,i-bars_per_day):i])
        pools_lo=[x for x in [pd[1] if pd else None, ar[1] if ar else None, lo24] if x]
        pools_hi=[x for x in [pd[0] if pd else None, ar[0] if ar else None, hi24] if x]
        swept=None
        if b==1:
            for p in pools_lo:
                if L[i]<p and C[i]>p and min(O[i],C[i])>p: swept=("LOW",p,L[i]); break
        else:
            for p in pools_hi:
                if H[i]>p and C[i]<p and max(O[i],C[i])<p: swept=("HIGH",p,H[i]); break
        if not swept: i+=1; continue
        sweep_i=i; sweep_ext=swept[2]
        # MSS: body close beyond most recent opposite swing, displacement + FVG
        sh,sl=swings(H,L,max(0,i-40),i)
        bos=None
        for j in range(i+1,min(i+1+boswin,n)):
            if b==1 and sh:
                lvl=H[sh[-1]]
                if max(O[j],C[j])>lvl and C[j]>lvl and abs(C[j]-O[j])>=disp*(A[j] or 1e9):
                    if j>=2 and H[j-2]<L[j]: bos=(j,H[j-2],L[j]); break   # bull FVG c1.high<c3.low
            if b==-1 and sl:
                lvl=L[sl[-1]]
                if min(O[j],C[j])<lvl and C[j]<lvl and abs(C[j]-O[j])>=disp*(A[j] or 1e9):
                    if j>=2 and L[j-2]>H[j]: bos=(j,H[j],L[j-2]); break   # bear FVG c3.high..c1.low
        if not bos: i=sweep_i+1; continue
        jb,glo,ghi=bos
        entry = (glo+ghi)/2 if entry50 else (ghi if b==1 else glo)  # near edge or 50%
        stop  = sweep_ext - buf*A[jb] if b==1 else sweep_ext + buf*A[jb]
        risk  = (entry-stop) if b==1 else (stop-entry)
        plan_spread=1.5*spread
        if risk < 4*plan_spread or spread > 0.25*risk:  # KEY v3 gates
            i=jb+1; continue
        # wait for retest fill (limit), expiry bars, entry only while in killzone day
        filled=None
        for k in range(jb+1,min(jb+1+expiry,n)):
            if b==1 and L[k]<=entry: filled=k;break
            if b==-1 and H[k]>=entry: filled=k;break
            # zone killed if body closes through it before fill
            if b==1 and C[k]<glo: break
            if b==-1 and C[k]>ghi: break
        setups+=1
        if not filled: i=jb+1; continue
        fills+=1
        e=entry + (spread if b==1 else -spread)  # pay spread on entry
        risk_eff=(e-stop) if b==1 else (stop-e)
        if risk_eff<=0: i=jb+1; continue
        tp1 = e+risk_eff if b==1 else e-risk_eff
        tpr = e+runner*risk_eff if b==1 else e-runner*risk_eff
        # manage: 50% off at 1R -> BE; runner to tpr; SL-first pessimistic
        half_done=False; r_total=0.0; cur_stop=stop; outcome=None
        for k in range(filled,n):
            if b==1:
                if L[k]<=cur_stop:
                    r_total += (-1.0 if not half_done else 0.0)*(1.0 if not half_done else 0.5)
                    r_total = -1.0 if not half_done else r_total  # full loss pre-TP1
                    outcome="SL" if not half_done else "BE_RUNNER"; break
                if not half_done and H[k]>=tp1:
                    r_total+=0.5; half_done=True; cur_stop=e  # 50% at 1R, BE
                if half_done and H[k]>=tpr:
                    r_total+=0.5*runner; outcome="TP"; break
            else:
                if H[k]>=cur_stop:
                    r_total = -1.0 if not half_done else r_total
                    outcome="SL" if not half_done else "BE_RUNNER"; break
                if not half_done and L[k]<=tp1:
                    r_total+=0.5; half_done=True; cur_stop=e
                if half_done and L[k]<=tpr:
                    r_total+=0.5*runner; outcome="TP"; break
        if outcome is None:  # end of data with position open: mark at close
            last=C[n-1]
            r_open=((last-e)/risk_eff if b==1 else (e-last)/risk_eff)*(0.5 if half_done else 1.0)
            r_total+=r_open; outcome="EOD"
        trades.append((T[filled],b,round(r_total,4),outcome))
        i=filled+1
    return trades,setups,fills

def main():
    t0=time.time()
    # DXY daily bias (from DXY daily data, completed days)
    Td,Od,Hd,Ld,Cd=load("DX_Y_NYB_1d")
    dxy_days={datetime.fromtimestamp(Td[i],tz=timezone.utc).date():[Od[i],Hd[i],Ld[i],Cd[i]] for i in range(len(Td))}
    dxy_days=dict(sorted(dxy_days.items()))
    dxy_bias=daily_bias_map(dxy_days)

    GRID=[]
    for kz in ("LON","NY","BOTH"):
        for tth in (False,True):
            for disp in (0.5,1.0):
                for e50 in (False,True):
                    for dxyf in (False,True):
                        GRID.append((kz,tth,disp,0.5,e50,2.5,dxyf,12,16))
    print(f"grid cells per pair/tf: {len(GRID)}")

    w=csv.writer(open("/tmp/sweep/faithful_v2.csv","w",newline=""))
    w.writerow(["pair","tf","kz","tue_thu","disp","buf","entry50","runner","dxy","trades","wins","netR","avgR","half1_R","half2_R","n2","setups","fills"])
    tot_runs=0; tot_trades=0
    for fbase,pair in PAIRS:
        for tf in ("15m","1h"):
            T,O,H,L,C=load(f"{fbase}_{tf}")
            A=atr(H,L,C,14)
            days=daily_agg(T,O,H,L,C)
            dbias=daily_bias_map(days)
            spread=SPREAD[pair]
            for cfg in GRID:
                trs,setups,fills=run(T,O,H,L,C,A,dbias,dxy_bias,pair,spread,cfg)
                tot_runs+=1; tot_trades+=len(trs)
                if trs:
                    net=sum(t[2] for t in trs); wins=sum(1 for t in trs if t[2]>0)
                    mid=T[len(T)//2]
                    h1=[t[2] for t in trs if t[0]<mid]; h2=[t[2] for t in trs if t[0]>=mid]
                    w.writerow([pair,tf,cfg[0],cfg[1],cfg[2],cfg[3],cfg[4],cfg[5],cfg[6],
                        len(trs),wins,round(net,3),round(net/len(trs),4),
                        round(sum(h1)/len(h1),4) if h1 else "", round(sum(h2)/len(h2),4) if h2 else "", len(h2), setups, fills])
                else:
                    w.writerow([pair,tf,cfg[0],cfg[1],cfg[2],cfg[3],cfg[4],cfg[5],cfg[6],0,0,0,"","","",0,setups,fills])
            print(f"{pair} {tf} done t={time.time()-t0:.0f}s ({len(T)} bars)",flush=True)
    print(f"RUNS={tot_runs} TRADES={tot_trades} elapsed={time.time()-t0:.0f}s")

if __name__=="__main__": main()
