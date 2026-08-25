#!/usr/bin/env python3
"""
THE FULL MATRIX — every implementable strategy x every timeframe x every market,
at the LIVE geometry. 22 Aug 2026.

WHY THIS EXISTS
  Qasim: "backtest all strategies on all time frames on all the given markets."
  The TradingView MCP covers 9/14 strategies on 2/5 timeframes. The 20 Aug
  12,900-row sweep covered 6/15 markets AND predates the 21 Aug TP fix, so it
  measured flat 1.5xATR targets the live bot does not use — unusable. This run
  supersedes both: 14 OANDA markets (DXY has no instrument), 5 timeframes,
  12 strategies (ict and asia_sweep have no numpy port — a rushed translation
  is how this project got burned before; they stay flagged UNTESTED).

WHAT IS DIFFERENT FROM numpy_sweep.py
  - imports numpy_sweep's engine untouched (same fills, spreads, ATR, split)
  - MARKETS extended from 6 to 14 (data pulled 22 Aug via pull_more.py)
  - parameter grids SAMPLED at --sample evenly spaced combos per strategy
    (uniform across timeframes so medians are comparable; this is a strategy
    verdict, not a parameter hunt)
  - appends, so it can run in timeout-sized chunks

USAGE
  python3 full_sweep.py --markets EUR_USD,GBP_USD --sample 12 --append
"""
import os, sys, csv, time, argparse, itertools
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from numpy_sweep import (TFS, GRIDS, TP_BY_STRATEGY, TP_ATR, SL_ATR,
                         load, resample, atr, stats)
# Vectorised walker + fvg signal, both proven bit-identical to numpy_sweep's
# originals (fast_walk.selftest 24/24 cells; sig_fvg 15/15 cells incl. the
# 400-zone cap's crowding artifact — 22 Aug 2026). Re-run both selftests after
# ANY edit to either engine before trusting new output.
from fast_walk import fast_walk as run_combo, sig_fvg_fast
import numpy_sweep as _ns
_ns.SIGS = dict(_ns.SIGS); _ns.SIGS['fvg'] = sig_fvg_fast
SIGS = _ns.SIGS

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'full_matrix_results.csv')

ALL_MARKETS = ["EUR_USD","GBP_USD","USD_JPY","AUD_USD","NZD_USD","USD_CAD","USD_CHF",
               "XAU_USD","XAG_USD","WTICO_USD","BCO_USD","SPX500_USD","US30_USD","NAS100_USD"]

HEADER = ['market','tf','strategy','params','tp_atr',
          'is_n','is_avgR','is_win','oos_n','oos_avgR','oos_win',
          'mfe_p50','mfe_p70','mfe_p90']


def param_sets(strat, grid, sample):
    keys = list(grid)
    allc = [dict(zip(keys, v)) for v in itertools.product(*grid.values())]
    allc = [P for P in allc
            if not (strat in ('ema_cross','ma_crossover','triple_ema')
                    and P.get('fast',0) >= P.get('slow',1))]
    if sample <= 0 or len(allc) <= sample:
        return allc
    idx = np.linspace(0, len(allc)-1, sample).round().astype(int)
    return [allc[i] for i in sorted(set(idx))]


def sweep(mkt, writer, sample, only_tfs=None):
    df = load(mkt); t0 = time.time(); rows = 0
    for tf, nn in TFS.items():
        if only_tfs and tf not in only_tfs: continue
        D = resample(df, nn)
        A = atr(D['h'], D['l'], D['m'], 14)
        split = int(len(D['m']) * 0.7)
        for strat, grid in GRIDS.items():
            tp = TP_BY_STRATEGY.get(strat, TP_ATR)
            for P in param_sets(strat, grid, sample):
                sig = SIGS[strat](D['m'], D['h'], D['l'], D['o'], A, P)
                trades = run_combo(D, sig, A, tp)
                is_r  = [r for i, r, _ in trades if i <  split]
                oos_r = [r for i, r, _ in trades if i >= split]
                mfes  = [m for _, _, m in trades]
                si, so = stats(is_r), stats(oos_r)
                mq = np.percentile(mfes, [50,70,90]) if mfes else [float('nan')]*3
                writer.writerow([mkt, tf, strat, str(P).replace(',',';'), tp,
                                 si['n'], f"{si['avgR']:.4f}", f"{si['win']:.1f}",
                                 so['n'], f"{so['avgR']:.4f}", f"{so['win']:.1f}",
                                 f"{mq[0]:.3f}", f"{mq[1]:.3f}", f"{mq[2]:.3f}"])
                rows += 1
    print(f"  {mkt}: {rows} rows in {time.time()-t0:.0f}s", flush=True)


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--markets', required=True)
    ap.add_argument('--tfs')
    ap.add_argument('--sample', type=int, default=12)
    ap.add_argument('--append', action='store_true')
    ap.add_argument('--out', default=OUT)
    a = ap.parse_args()
    mkts = ALL_MARKETS if a.markets == 'ALL' else [m.strip() for m in a.markets.split(',')]
    tfs = [t.strip() for t in a.tfs.split(',')] if a.tfs else None
    exists = a.append and os.path.exists(a.out)
    t0 = time.time()
    with open(a.out, 'a' if a.append else 'w', newline='') as f:
        w = csv.writer(f)
        if not exists: w.writerow(HEADER)
        for m in mkts:
            sweep(m, w, a.sample, tfs)
            f.flush()
    print(f"done in {time.time()-t0:.0f}s -> {a.out}")
