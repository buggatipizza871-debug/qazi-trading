#!/usr/bin/env python3
"""
GEOMETRY TEST — how do we make the 2:1 floor reachable by all 14 strategies?
22 Aug 2026.

THE PROBLEM
  Stop is 2.0xATR for everyone. Target varies. So RR is decided by the config:
    TP 4.0xATR -> 2.00:1   ma_crossover bollinger ema_cross keltner fvg asia_sweep
    TP 1.5xATR -> 0.75:1   rsi macd rsi_pullback ict
    TP 1.2xATR -> 0.60:1   supertrend donchian triple_ema fvg_cont
  MIN_RR = 2.0, so 8 of 14 strategies are MATHEMATICALLY barred from ever
  trading. In the 22 Aug 01:35 scan that killed 15 of 25 live signals (60%) on
  geometry rather than performance. Qasim: "don't prioritise any strategies."

THE THREE CANDIDATE FIXES, MEASURED HEAD TO HEAD
  OLD    SL 2.0xATR, TP = current per-strategy table.  (RR 2.0 / 0.75 / 0.6)
  TIGHT  SL = TP/2.  Target stays exactly where it is; the STOP moves in.
         Honours the logged finding that short-TP winners peak ~0.8R.
  WIDE   SL 2.0xATR, TP 4.0xATR for everyone. Uniform, but stretches targets
         past where those winners actually peak.

  TIGHT and WIDE both give RR = 2.00:1 for every strategy. OLD is the baseline.

THE SPREAD GATE (this is the whole question for TIGHT)
  autotrade.ts L12 refuses any trade whose stop is under 6x the spread. A
  tighter stop means more trades hit that wall. Every geometry here is measured
  BOTH ways -- ungated, and with the live 6x gate applied at the entry bar using
  that bar's REAL observed ask-bid. `gated_out` is how many entries the live bot
  would have refused.

NOTIONAL
  Risk is fixed at 1% of NAV and size is derived from stop distance, so halving
  the stop DOUBLES the lot size and doubles notional exposure. Reported per
  geometry as `notional_x` (mean multiple of the OLD geometry's position size)
  because the handover already flags notional at 6-9x NAV and a -43,500
  worst-case weekend gap.

HONESTY
  Same engine, fills, spread handling and split as numpy_sweep.py -- this
  imports from it rather than re-implementing, because a second translation of
  the same rules is exactly how this project got burned before.

USAGE
  python3 geometry_test.py --market EUR_USD
  python3 geometry_test.py --all
"""
import os, sys, csv, time, argparse, itertools
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from numpy_sweep import (MARKETS, TFS, GRIDS, SIGS, TP_BY_STRATEGY, TP_ATR,
                         SL_ATR, load, resample, atr)

HERE = os.path.dirname(os.path.abspath(__file__))
OUT  = os.path.join(HERE, 'geometry_results.csv')

SPREAD_GATE = 6.0     # autotrade.ts L12: stop must be >= 6x the spread


def geometries(strat):
    """(name, sl_atr, tp_atr) for the three candidates. Both fixes are 2.00:1."""
    tp_old = TP_BY_STRATEGY.get(strat, TP_ATR)
    return [
        ('OLD',   SL_ATR,     tp_old),   # RR = tp_old / 2.0
        ('TIGHT', tp_old/2.0, tp_old),   # RR = 2.0, target untouched
        ('WIDE',  SL_ATR,     4.0),      # RR = 2.0, stop untouched
    ]


def walk(D, sig, A, sl_atr, tp_atr):
    """Bracket walker. Mirrors numpy_sweep.run_combo exactly, but the stop
       multiple is a parameter and the spread at entry is carried out so the
       live 6x gate can be applied afterwards rather than silently baked in.

       Returns (entry_idx, R, mfe_in_R, stop_distance, spread_at_entry)."""
    n = len(D['m']); out = []; i = 15
    while i < n - 1:
        s = sig[i]
        if s == 0 or np.isnan(A[i]) or A[i] <= 0:
            i += 1; continue
        risk = sl_atr * A[i]
        if s == 1:
            e = D['ac'][i]; stop = e - risk; tp = e + tp_atr * A[i]
        else:
            e = D['bc'][i]; stop = e + risk; tp = e - tp_atr * A[i]
        spread = float(D['ac'][i] - D['bc'][i])
        r = None; mfe = 0.0
        for j in range(i + 1, n):
            fav = (D['bh'][j] - e) / risk if s == 1 else (e - D['al'][j]) / risk
            if fav > mfe: mfe = fav
            if s == 1:
                if D['bl'][j] <= stop: r = (min(D['bo'][j], stop) - e) / risk; break
                if D['bh'][j] >= tp:   r = (max(D['bo'][j], tp) - e) / risk;   break
            else:
                if D['ah'][j] >= stop: r = (e - max(D['ao'][j], stop)) / risk; break
                if D['al'][j] <= tp:   r = (e - min(D['ao'][j], tp)) / risk;   break
        if r is None:
            r = ((D['m'][n - 1] - e) / risk) * s; j = n - 1
        out.append((i, r, mfe, risk, spread))
        i = j + 1
    return out


def stats(rs):
    if not rs: return dict(n=0, avgR=float('nan'), win=float('nan'))
    a = np.array(rs)
    return dict(n=len(a), avgR=float(a.mean()), win=float((a > 0).mean() * 100))


def param_sets(strat, grid, sample):
    """Every combo when sample<=0, else `sample` EVENLY SPACED across the full
       product. This is a geometry test, not a parameter hunt: the comparison is
       OLD vs TIGHT vs WIDE on the SAME parameter sets, so an unbiased subset
       answers it just as well as exhausting the grid, at a fraction of the
       cost. Even spacing (not the first N, not random) so the subset spans the
       whole grid rather than clustering at one end."""
    keys = list(grid)
    allc = [dict(zip(keys, v)) for v in itertools.product(*grid.values())]
    allc = [P for P in allc
            if not (strat in ('ema_cross', 'ma_crossover', 'triple_ema')
                    and P.get('fast', 0) >= P.get('slow', 1))]
    if sample <= 0 or len(allc) <= sample:
        return allc
    idx = np.linspace(0, len(allc) - 1, sample).round().astype(int)
    return [allc[i] for i in sorted(set(idx))]


def sweep(mkt, writer, sample=0, only_tfs=None):
    df = load(mkt); t0 = time.time(); rows = 0
    for tf, nn in TFS.items():
        if only_tfs and tf not in only_tfs:
            continue
        D = resample(df, nn)
        A = atr(D['h'], D['l'], D['m'], 14)
        split = int(len(D['m']) * 0.7)
        for strat, grid in GRIDS.items():
            for P in param_sets(strat, grid, sample):
                sig = SIGS[strat](D['m'], D['h'], D['l'], D['o'], A, P)
                for gname, sl_a, tp_a in geometries(strat):
                    tr = walk(D, sig, A, sl_a, tp_a)
                    if not tr:
                        continue
                    # live gate: stop must be >= 6x the spread observed at entry
                    kept = [t for t in tr if t[3] >= SPREAD_GATE * t[4]]
                    gated = len(tr) - len(kept)

                    ung_is  = [r for i, r, _, _, _ in tr   if i <  split]
                    ung_oos = [r for i, r, _, _, _ in tr   if i >= split]
                    gat_is  = [r for i, r, _, _, _ in kept if i <  split]
                    gat_oos = [r for i, r, _, _, _ in kept if i >= split]

                    ui, uo = stats(ung_is), stats(ung_oos)
                    gi, go = stats(gat_is), stats(gat_oos)
                    # notional multiple vs OLD: risk is fixed, so size scales
                    # with 1/stop_distance -> SL_ATR / sl_a
                    notional_x = SL_ATR / sl_a
                    mfes = [m for _, _, m, _, _ in tr]
                    mq = np.percentile(mfes, [50, 70, 90]) if mfes else [float('nan')] * 3

                    writer.writerow([
                        mkt, tf, strat, gname, f"{sl_a:.3f}", f"{tp_a:.3f}",
                        f"{tp_a/sl_a:.2f}", f"{notional_x:.2f}",
                        str(P).replace(',', ';'),
                        ui['n'], f"{ui['avgR']:.4f}", uo['n'], f"{uo['avgR']:.4f}", f"{uo['win']:.1f}",
                        gated, gi['n'], f"{gi['avgR']:.4f}", go['n'], f"{go['avgR']:.4f}", f"{go['win']:.1f}",
                        f"{mq[0]:.3f}", f"{mq[1]:.3f}", f"{mq[2]:.3f}",
                    ])
                    rows += 1
    print(f"  {mkt}: {rows} rows in {time.time()-t0:.0f}s", flush=True)


HEADER = ['market', 'tf', 'strategy', 'geometry', 'sl_atr', 'tp_atr', 'rr', 'notional_x', 'params',
          'is_n', 'is_avgR', 'oos_n', 'oos_avgR', 'oos_win',
          'gated_out', 'g_is_n', 'g_is_avgR', 'g_oos_n', 'g_oos_avgR', 'g_oos_win',
          'mfe_p50', 'mfe_p70', 'mfe_p90']

if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--market'); ap.add_argument('--all', action='store_true')
    ap.add_argument('--markets', help='comma list')
    ap.add_argument('--tfs', help='comma list, e.g. 1d,4h')
    ap.add_argument('--sample', type=int, default=0, help='param combos per strategy (0 = all)')
    ap.add_argument('--append', action='store_true')
    ap.add_argument('--out', default=OUT)
    a = ap.parse_args()
    if a.all:        mkts = MARKETS
    elif a.markets:  mkts = [m.strip() for m in a.markets.split(',')]
    elif a.market:   mkts = [a.market]
    else:            mkts = ['EUR_USD']
    tfs = [t.strip() for t in a.tfs.split(',')] if a.tfs else None
    t0 = time.time()
    new = a.append and os.path.exists(a.out)
    with open(a.out, 'a' if a.append else 'w', newline='') as f:
        w = csv.writer(f)
        if not new: w.writerow(HEADER)
        for m in mkts:
            sweep(m, w, a.sample, tfs)
            f.flush()
    print(f"done in {time.time()-t0:.0f}s -> {a.out}")
