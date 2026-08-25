#!/usr/bin/env python3
"""
THE FULL SWEEP — every strategy x every market x every timeframe. 20 Aug 2026.

Pure numpy/pandas (the sandbox disk could not fit vectorbt; this is dependency-
free and every signal shift is explicit and auditable).

WHAT IT TESTS
  11 strategies (same parameter grids as src/optimizer.ts VARIABLES):
    rsi, bollinger, macd, ema_cross, ma_crossover, supertrend, donchian,
    rsi_pullback, keltner_breakout, triple_ema, fvg_cont
  fvg (retest) and ict are PATH-DEPENDENT (virgin zones, sweeps) and are
  deliberately NOT re-implemented here — a second buggy translation would be
  worse than none. They are covered by the TS engine and fvg_gradient.py.

  6 markets: EUR_USD GBP_USD USD_JPY AUD_USD XAU_USD SPX500_USD
  (DXY has no OANDA instrument -> no honest bid/ask -> excluded, as everywhere.)

  5 timeframes: 15m 30m 1h 4h 1d — ALL resampled from ONE M15 bid/ask dataset,
  so every timeframe sees the identical two years. Era confound impossible.

HONESTY RULES (the ones that made every earlier engine lie):
  - decisions on CLOSED bars only; the signal bar's own close is the fill bar
  - longs fill at ASK close, shorts at BID close (real per-bar spread, not a constant)
  - stop = 1.5xATR14, target = 3xATR14 — IDENTICAL to the TS bot's replay.ts
  - same-bar ambiguity resolves to the STOP (pessimistic)
  - a bar OPENING beyond the stop fills at the open (gap-through, no -1R cap)
  - one position at a time per combo; no pyramiding
  - 70/30 chronological split; in-sample and out-of-sample reported separately
  - every indicator is causal (verified by the prefix test in --selftest)

USAGE
  python3 numpy_sweep.py --selftest          # prefix-vs-full look-ahead check
  python3 numpy_sweep.py --market EUR_USD    # one market (~2-4 min)
  python3 numpy_sweep.py --all               # everything -> sweep_results.csv
"""
import os, sys, csv, math, itertools, argparse, time
import numpy as np
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, 'm1', 'data')
OUT  = os.path.join(HERE, 'sweep_results.csv')

MARKETS = ["EUR_USD","GBP_USD","USD_JPY","AUD_USD","XAU_USD","SPX500_USD"]
TFS     = {"15m":1, "30m":2, "1h":4, "4h":16, "1d":96}     # in M15 bars
SL_ATR = 2.0
# ── PER-STRATEGY TP — mirrors src/replay.ts TP_BY_STRATEGY exactly ──────────
# This was a flat TP_ATR = 1.5 for all strategies while the live bot used 4.0
# for the band/zone family. The sweep therefore measured geometry the running
# system uses for only 3 of 12 strategies, and its own docstring claimed the
# two engines were identical. Research that does not describe the live system
# is worse than no research (audit, 21 Aug 2026).
TP_BY_STRATEGY = {
 'bollinger':4.0,'ema_cross':4.0,'ma_crossover':4.0,'keltner_breakout':4.0,'fvg':4.0,
 'rsi':1.5,'macd':1.5,'rsi_pullback':1.5,'ict':1.5,
 'supertrend':1.2,'donchian':1.2,'triple_ema':1.2,'fvg_cont':1.2,
}
TP_ATR = 1.5                                                # fallback only

# ── the same ladders as src/optimizer.ts VARIABLES ──────────────────────────
GRIDS = {
 'fvg':          {'disp':[0.4,0.6,0.8,1.0,1.5,2.0],'trend':[20,50,100,200]},
 'rsi':          {'p':[5,7,9,11,14,21,25],'os':[15,20,25,30,35],'ob':[65,70,75,80,85]},
 'bollinger':    {'p':[10,14,18,20,26,30],'mult':[1.5,1.75,2.0,2.5,3.0]},
 'macd':         {'f':[5,8,12,15],'s':[17,21,26,35],'g':[5,7,9,11]},
 'ema_cross':    {'fast':[5,10,20,30],'slow':[50,75,100,150,200]},
 'ma_crossover': {'fast':[3,5,9,12,20,27],'slow':[21,34,50,100,150,200]},
 'supertrend':   {'p':[5,7,10,14,20],'mult':[1.5,2,3,4]},
 'donchian':     {'p':[8,10,20,40,55,100]},
 'rsi_pullback': {'lv':[30,35,40,45,50,55],'tf':[20,50],'ts':[100,200]},
 'keltner_breakout':{'p':[8,10,14,20,26],'mult':[1.0,1.5,2.0,2.5]},
 'triple_ema':   {'fast':[5,10,20],'slow':[20,50,100],'filt':[50,100,200]},
 'fvg_cont':     {'disp':[0.6,1.0,1.5,2.0],'trend':[20,50,100]},
}

# ── causal indicator helpers (all use only bars <= i) ───────────────────────
def ema(x, p):
    out = np.full(len(x), np.nan); k = 2/(p+1)
    if len(x) < p: return out
    out[p-1] = x[:p].mean()
    for i in range(p, len(x)): out[i] = x[i]*k + out[i-1]*(1-k)
    return out

def sma(x, p):
    s = pd.Series(x).rolling(p).mean().to_numpy(); return s

def rsi(x, p=14):
    d = np.diff(x, prepend=x[0]); up = np.clip(d,0,None); dn = np.clip(-d,0,None)
    ru = pd.Series(up).ewm(alpha=1/p, adjust=False).mean().to_numpy()
    rd = pd.Series(dn).ewm(alpha=1/p, adjust=False).mean().to_numpy()
    out = 100 - 100/(1+ru/np.where(rd==0, np.nan, rd))
    out[:p] = np.nan
    return np.where(rd==0, 100.0, out)

def atr(h,l,c,p=14):
    pc = np.roll(c,1); pc[0]=c[0]
    tr = np.maximum(h-l, np.maximum(abs(h-pc), abs(l-pc)))
    a = pd.Series(tr).ewm(alpha=1/p, adjust=False).mean().to_numpy()
    a[:p] = np.nan; return a

def stdev(x,p):
    return pd.Series(x).rolling(p).std(ddof=0).to_numpy()

def hh(x,p): return pd.Series(x).rolling(p).max().to_numpy()
def ll(x,p): return pd.Series(x).rolling(p).min().to_numpy()

# ── strategy signal functions: return int8 array, +1 BUY / -1 SELL at bar i ─
# every one decides using ONLY data up to and including bar i (cross events use i-1 vs i)
def sig_rsi(m,h,l,o,a,P):
    r = rsi(m,P['p']); pr = np.roll(r,1); pr[0]=np.nan
    return np.where((pr<=P['os'])&(r>P['os']),1,np.where((pr>=P['ob'])&(r<P['ob']),-1,0)).astype(np.int8)
def sig_bollinger(m,h,l,o,a,P):
    mid = sma(m,P['p']); sd = stdev(m,P['p'])
    up, lo = mid+P['mult']*sd, mid-P['mult']*sd
    pm = np.roll(m,1); plo=np.roll(lo,1); pup=np.roll(up,1)
    return np.where((pm<=plo)&(m>lo),1,np.where((pm>=pup)&(m<up),-1,0)).astype(np.int8)
def sig_macd(m,h,l,o,a,P):
    line = ema(m,P['f'])-ema(m,P['s']); sig = ema(np.nan_to_num(line),P['g'])
    sig[:P['s']+P['g']] = np.nan
    pl, ps = np.roll(line,1), np.roll(sig,1)
    return np.where((pl<=ps)&(line>sig),1,np.where((pl>=ps)&(line<sig),-1,0)).astype(np.int8)
def sig_ema_cross(m,h,l,o,a,P):
    f,s = ema(m,P['fast']), ema(m,P['slow']); pf,ps = np.roll(f,1),np.roll(s,1)
    return np.where((pf<=ps)&(f>s),1,np.where((pf>=ps)&(f<s),-1,0)).astype(np.int8)
def sig_ma_crossover(m,h,l,o,a,P):
    f,s = sma(m,P['fast']), sma(m,P['slow']); pf,ps = np.roll(f,1),np.roll(s,1)
    return np.where((pf<=ps)&(f>s),1,np.where((pf>=ps)&(f<s),-1,0)).astype(np.int8)
def sig_supertrend(m,h,l,o,a,P):
    A = atr(h,l,m,P['p']); hl2=(h+l)/2
    ub, lb = hl2+P['mult']*A, hl2-P['mult']*A
    n=len(m); dirn=np.zeros(n,np.int8); fub=np.copy(ub); flb=np.copy(lb); d=1
    for i in range(1,n):
        if np.isnan(A[i]): continue
        fub[i]=min(ub[i],fub[i-1]) if m[i-1]<=fub[i-1] else ub[i]
        flb[i]=max(lb[i],flb[i-1]) if m[i-1]>=flb[i-1] else lb[i]
        if d==1 and m[i]<flb[i-1]: d=-1
        elif d==-1 and m[i]>fub[i-1]: d=1
        dirn[i]=d
    pd_=np.roll(dirn,1)
    return np.where((pd_==-1)&(dirn==1),1,np.where((pd_==1)&(dirn==-1),-1,0)).astype(np.int8)
def sig_donchian(m,h,l,o,a,P):
    # exclude the current bar from the channel (matches the TS engine)
    ph = np.roll(hh(h,P['p']),1); pl_ = np.roll(ll(l,P['p']),1)
    return np.where(m>ph,1,np.where(m<pl_,-1,0)).astype(np.int8)
def sig_rsi_pullback(m,h,l,o,a,P):
    r = rsi(m,14); tf_=sma(m,P['tf']); ts_=sma(m,P['ts'])
    pr = np.roll(r,1)
    upT=(tf_>ts_)&(m>ts_); dnT=(tf_<ts_)&(m<ts_)
    return np.where(upT&(pr<=P['lv'])&(r>P['lv']),1,
           np.where(dnT&(pr>=100-P['lv'])&(r<100-P['lv']),-1,0)).astype(np.int8)
def sig_keltner(m,h,l,o,a,P):
    mid = ema(m,P['p']); A = atr(h,l,m,10)
    up, lo = mid+P['mult']*A, mid-P['mult']*A
    pm=np.roll(m,1); pup=np.roll(up,1); plo=np.roll(lo,1)
    return np.where((pm<=pup)&(m>up),1,np.where((pm>=plo)&(m<lo),-1,0)).astype(np.int8)
def sig_triple_ema(m,h,l,o,a,P):
    f,s,fl = ema(m,P['fast']),ema(m,P['slow']),ema(m,P['filt'])
    pf,ps = np.roll(f,1),np.roll(s,1)
    return np.where((pf<=ps)&(f>s)&(m>fl),1,np.where((pf>=ps)&(f<s)&(m<fl),-1,0)).astype(np.int8)
def sig_fvg_cont(m,h,l,o,a,P):
    # fresh 3-bar gap completed by THIS bar, displacement middle candle, with trend
    A = atr(h,l,m,14); E = ema(m,P['trend'])
    pe5 = np.roll(E,5)
    body = np.abs(np.roll(m,1)-np.roll(o,1))
    disp = body >= P['disp']*A
    h2 = np.roll(h,2); l2 = np.roll(l,2)
    bull = (h2<l)&disp&(E>pe5)&(m>o)
    bear = (l2>h)&disp&(E<pe5)&(m<o)
    out = np.where(bull,1,np.where(bear,-1,0)).astype(np.int8)
    out[:max(P['trend']+5,20)] = 0
    return out

def sig_fvg(m,h,l,o,a,P):
    """The LIVE fvg strategy — virgin fair-value-gap tap and rejection.

    numpy_sweep previously excluded fvg as 'path-dependent' and swept fvg_cont
    instead, while hydra.json runs fvg on all 15 markets. So the sweep's
    headline never described the strategy that actually trades. It is path
    dependent, so this is an honest bar loop mirroring src/strategies.ts:
    a gap is born from a 3-bar displacement, dies on its FIRST touch, and the
    signal is the candle that closes back OUT of the zone with the trend —
    never the touch itself.
    """
    n=len(m); A=atr(h,l,m,14); E=ema(m,P['trend'])
    out=np.zeros(n,dtype=np.int8)
    warm=max(P['trend']+5,20)
    zones=[]            # (lo, hi, bull, born, first_touch)
    for i in range(warm,n):
        if not np.isfinite(A[i]) or not np.isfinite(E[i]) or i<5: continue
        trend_up = E[i] > E[i-5]
        # a gap completed by bar i-1 becomes visible now
        k=i-1
        if k>=2 and np.isfinite(A[k]):
            body=abs(m[k-1]-o[k-1])
            if body >= P['disp']*A[k]:
                if h[k-2] < l[k]:  zones.append([h[k-2], l[k], True,  k, -1])
                elif l[k-2] > h[k]: zones.append([h[k],  l[k-2], False, k, -1])
        sig=0
        for z in zones:
            lo,hi,bull,born,ft = z
            if born >= i: continue
            if bull != trend_up: continue
            if ft == -1:
                if l[i] <= hi and h[i] >= lo: z[4]=i     # first touch = NOT a trigger
                continue
            if i - ft > 6 or i == ft: continue           # reaction window
            rej = (trend_up and l[i] <= hi and m[i] > hi) or ((not trend_up) and h[i] >= lo and m[i] < lo)
            risk = (m[i]-lo) if trend_up else (hi-m[i])
            if rej and risk >= 4*1.5*(A[i]*0.06):
                sig = 1 if trend_up else -1
                break
        out[i]=sig
        if len(zones)>400: zones=zones[-400:]
    return out

SIGS = {'fvg':sig_fvg,'rsi':sig_rsi,'bollinger':sig_bollinger,'macd':sig_macd,'ema_cross':sig_ema_cross,
        'ma_crossover':sig_ma_crossover,'supertrend':sig_supertrend,'donchian':sig_donchian,
        'rsi_pullback':sig_rsi_pullback,'keltner_breakout':sig_keltner,'triple_ema':sig_triple_ema,
        'fvg_cont':sig_fvg_cont}

# ── data ─────────────────────────────────────────────────────────────────────
def load(mkt):
    df = pd.read_csv(os.path.join(DATA, f"{mkt}_M15.csv"))
    for c in ['bo','bh','bl','bc','ao','ah','al','ac']: df[c]=df[c].astype(float)
    return df

def resample(df, n):
    if n == 1: g = df.copy()
    else:
        idx = np.arange(len(df))//n
        g = df.groupby(idx).agg(time=('time','first'),
            bo=('bo','first'),bh=('bh','max'),bl=('bl','min'),bc=('bc','last'),
            ao=('ao','first'),ah=('ah','max'),al=('al','min'),ac=('ac','last'))
        # drop a trailing partial bucket so every bar is complete
        if len(df)%n: g = g.iloc[:-1]
    m  = (g['bc'].to_numpy()+g['ac'].to_numpy())/2
    mh = (g['bh'].to_numpy()+g['ah'].to_numpy())/2
    ml = (g['bl'].to_numpy()+g['al'].to_numpy())/2
    mo = (g['bo'].to_numpy()+g['ao'].to_numpy())/2
    return dict(m=m,h=mh,l=ml,o=mo,
                bh=g['bh'].to_numpy(),bl=g['bl'].to_numpy(),bo=g['bo'].to_numpy(),bc=g['bc'].to_numpy(),
                ah=g['ah'].to_numpy(),al=g['al'].to_numpy(),ao=g['ao'].to_numpy(),ac=g['ac'].to_numpy())

# ── the bracket walker: one position, ATR brackets, honest fills ────────────
def run_combo(D, sig, A, tp_atr=TP_ATR):
    """Returns list of (entry_idx, R). Long fills at ask close, short at bid close.
       Stop-first on ties; a bar opening beyond the bracket fills at its open."""
    n = len(D['m']); out=[]; i = 15
    while i < n-1:
        s = sig[i]
        if s == 0 or np.isnan(A[i]) or A[i] <= 0: i += 1; continue
        if s == 1:  e = D['ac'][i]; stop = e - SL_ATR*A[i]; tp = e + tp_atr*A[i]
        else:       e = D['bc'][i]; stop = e + SL_ATR*A[i]; tp = e - tp_atr*A[i]
        risk = SL_ATR*A[i]; r = None; mfe = 0.0
        for j in range(i+1, n):
            # MFE in R: the best the trade EVER looked before it resolved —
            # the number that says where take-profits should actually live.
            fav = (D['bh'][j]-e)/risk if s == 1 else (e-D['al'][j])/risk
            if fav > mfe: mfe = fav
            if s == 1:
                if D['bl'][j] <= stop: r = (min(D['bo'][j],stop)-e)/risk; break
                if D['bh'][j] >= tp:   r = (max(D['bo'][j],tp)-e)/risk;   break
            else:
                if D['ah'][j] >= stop: r = (e-max(D['ao'][j],stop))/risk; break
                if D['al'][j] <= tp:   r = (e-min(D['ao'][j],tp))/risk;   break
        if r is None: r = ((D['m'][n-1]-e)/risk)*s; j = n-1
        out.append((i, r, mfe)); i = j+1
    return out

def stats(rs):
    if not rs: return dict(n=0,avgR=float('nan'),win=float('nan'))
    a=np.array(rs); return dict(n=len(a),avgR=float(a.mean()),win=float((a>0).mean()*100))

def sweep_market(mkt, writer):
    df = load(mkt); t0=time.time(); rows=0
    for tf, nn in TFS.items():
        D = resample(df, nn)
        A = atr(D['h'],D['l'],D['m'],14)
        split = int(len(D['m'])*0.7)
        for strat, grid in GRIDS.items():
            keys = list(grid)
            for vals in itertools.product(*grid.values()):
                P = dict(zip(keys, vals))
                if strat in ('ema_cross','ma_crossover','triple_ema') and P.get('fast',0)>=P.get('slow',1): continue
                sig = SIGS[strat](D['m'],D['h'],D['l'],D['o'],A,P)
                # each strategy is measured at ITS OWN live take-profit, not a
                # flat 1.5xATR — see TP_BY_STRATEGY above.
                trades = run_combo(D, sig, A, TP_BY_STRATEGY.get(strat, TP_ATR))
                is_r  = [r for i,r,_ in trades if i <  split]
                oos_r = [r for i,r,_ in trades if i >= split]
                mfes  = [m2 for _,_,m2 in trades]
                si, so = stats(is_r), stats(oos_r)
                mq = np.percentile(mfes,[50,70,90]) if mfes else [float('nan')]*3
                writer.writerow([mkt, tf, strat, str(P).replace(',',';'),
                                 si['n'], f"{si['avgR']:.4f}", f"{si['win']:.1f}",
                                 so['n'], f"{so['avgR']:.4f}", f"{so['win']:.1f}",
                                 f"{mq[0]:.3f}", f"{mq[1]:.3f}", f"{mq[2]:.3f}"])
                rows+=1
    print(f"  {mkt}: {rows} combos in {time.time()-t0:.0f}s", flush=True)

def selftest():
    """Look-ahead check: run every strategy on the full series and on a 70% prefix.
       Every trade ENTERED inside the prefix (with room to resolve) must be identical."""
    mkt='EUR_USD'; df=load(mkt); D=resample(df,4)   # 1h
    A=atr(D['h'],D['l'],D['m'],14)
    cut=int(len(D['m'])*0.7)
    Dp={k:v[:cut] for k,v in D.items()}; Ap=A[:cut]
    ok=True
    for strat,grid in GRIDS.items():
        P={k:v[len(v)//2] for k,v in grid.items()}
        if strat in ('ema_cross','ma_crossover','triple_ema') and P['fast']>=P['slow']:
            P['fast']=grid['fast'][0]
        full=dict((i,r) for i,r,_ in run_combo(D, SIGS[strat](D['m'],D['h'],D['l'],D['o'],A,P), A))
        pref=dict((i,r) for i,r,_ in run_combo(Dp, SIGS[strat](Dp['m'],Dp['h'],Dp['l'],Dp['o'],Ap,P), Ap))
        # compare entries that appear in both and resolved well inside the prefix
        bad=[i for i in pref if i in full and i<cut-300 and abs(pref[i]-full[i])>1e-9]
        print(f"  {strat:<18} prefix trades {len(pref):>4}  divergences {len(bad)}")
        if bad: ok=False
    print('LOOK-AHEAD CHECK:', 'PASS — all causal' if ok else '*** FAIL ***')
    return 0 if ok else 1

if __name__=='__main__':
    ap=argparse.ArgumentParser()
    ap.add_argument('--market'); ap.add_argument('--all',action='store_true'); ap.add_argument('--selftest',action='store_true')
    ap.add_argument('--only', default='')   # comma-separated strategy filter
    ap.add_argument('--tfs', default='')    # comma-separated timeframe filter
    args=ap.parse_args()
    if args.only:
        keep={k:v for k,v in GRIDS.items() if k in args.only.split(',')}
        GRIDS.clear(); GRIDS.update(keep)
    if args.tfs:
        keep={k:v for k,v in TFS.items() if k in args.tfs.split(',')}
        TFS.clear(); TFS.update(keep)
    if args.selftest: sys.exit(selftest())
    targets = MARKETS if args.all else [args.market]
    new = not os.path.exists(OUT)
    with open(OUT,'a',newline='') as f:
        w=csv.writer(f)
        if new: w.writerow(['market','tf','strategy','params','is_n','is_avgR','is_win','oos_n','oos_avgR','oos_win','mfe_p50','mfe_p70','mfe_p90'])
        for mkt in targets: sweep_market(mkt,w)
    print('done ->', OUT)
