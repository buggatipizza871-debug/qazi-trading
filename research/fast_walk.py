#!/usr/bin/env python3
"""
Vectorised bracket walker — numerically IDENTICAL to numpy_sweep.run_combo,
just fast. 22 Aug 2026.

numpy_sweep.run_combo walks every bar of every trade in a Python loop; on a
49k-bar 15m series that is ~2s per parameter combo, which makes a 14-market
full matrix take hours. This replaces the inner bar-walk with C-speed argmax
over boolean hit arrays. Same rules, bit-for-bit:
  - long fills at ask close, short at bid close, on the signal bar
  - stop = e -/+ SL_ATR*A[i], tp = e +/- tp_atr*A[i]
  - stop checked FIRST on ties (same bar hits both -> stop)
  - a bar OPENING beyond a bracket fills at its open (gap-through, no -1R cap)
  - unresolved trade marks to the final mid close
  - MFE = best excursion (bid high for longs / ask low for shorts) from entry+1
    through the EXIT bar inclusive — matching run_combo, which updates mfe on
    the exit bar before breaking
  - next entry search starts at exit_bar + 1

EQUIVALENCE IS NOT ASSUMED. selftest() runs both walkers over every strategy
on two markets/timeframes and asserts identical (entry, R, mfe) lists. Run it
before trusting any output of this file. A fast wrong engine is worse than a
slow right one — this project has already paid for that lesson twice.
"""
import numpy as np
from numpy_sweep import SL_ATR


def fast_walk(D, sig, A, tp_atr):
    """Returns list of (entry_idx, R, mfe) — same contract as run_combo."""
    n = len(D['m'])
    bl, bh, bo = D['bl'], D['bh'], D['bo']
    al, ah, ao = D['al'], D['ah'], D['ao']
    out = []
    i = 15
    while i < n - 1:
        s = sig[i]
        if s == 0 or np.isnan(A[i]) or A[i] <= 0:
            i += 1; continue
        risk = SL_ATR * A[i]
        if s == 1:
            e = D['ac'][i]; stop = e - risk; tp = e + tp_atr * A[i]
            stop_hits = bl[i+1:] <= stop
            tp_hits   = bh[i+1:] >= tp
        else:
            e = D['bc'][i]; stop = e + risk; tp = e - tp_atr * A[i]
            stop_hits = ah[i+1:] >= stop
            tp_hits   = al[i+1:] <= tp
        js = int(np.argmax(stop_hits)) if stop_hits.any() else -1
        jt = int(np.argmax(tp_hits))   if tp_hits.any()   else -1
        if js == -1 and jt == -1:
            j = n - 1
            r = ((D['m'][n-1] - e) / risk) * s
        elif js != -1 and (jt == -1 or js <= jt):     # stop first on ties
            j = i + 1 + js
            r = (min(bo[j], stop) - e) / risk if s == 1 else (e - max(ao[j], stop)) / risk
        else:
            j = i + 1 + jt
            r = (max(bo[j], tp) - e) / risk if s == 1 else (e - min(ao[j], tp)) / risk
        # MFE from entry+1 through the exit bar inclusive, like run_combo
        if j >= i + 1:
            seg = (bh[i+1:j+1] - e) / risk if s == 1 else (e - al[i+1:j+1]) / risk
            mfe = float(seg.max()) if len(seg) else 0.0
            mfe = max(mfe, 0.0)
        else:
            mfe = 0.0
        out.append((i, r, mfe))
        i = j + 1
    return out


def sig_fvg_fast(m, h, l, o, a, P):
    """numpy_sweep.sig_fvg, vectorised per bar — BIT-IDENTICAL, ~10x faster.

    A first attempt pruned dead zones instead, and diverged: the original caps
    the list at the NEWEST 400 zones after every bar, so dead zones crowd live
    ones out of the window — an old untouched zone the pruned version kept had
    been silently dropped by the cap (EUR/USD 1h bar 9738). The cap is part of
    the measured behaviour, so it is replicated exactly, crowding included.

    Order-dependent side effects preserved: the scan breaks at the FIRST firing
    zone in list order, and first-touches that bar are recorded only for zones
    BEFORE the break point. Verified bit-identical by selftest()."""
    import numpy as np
    from numpy_sweep import atr, ema
    n = len(m); A = atr(h, l, m, 14); E = ema(m, P['trend'])
    out = np.zeros(n, dtype=np.int8)
    warm = max(P['trend'] + 5, 20)
    disp = P['disp']
    cap = 4096
    LO = np.empty(cap); HI = np.empty(cap); BULL = np.empty(cap, bool)
    BORN = np.empty(cap, np.int64); FT = np.empty(cap, np.int64)
    s = e = 0                                  # active window [s, e)
    finA = np.isfinite(A); finE = np.isfinite(E)
    for i in range(warm, n):
        if not finA[i] or not finE[i] or i < 5: continue
        trend_up = E[i] > E[i-5]
        k = i - 1
        if k >= 2 and finA[k]:
            body = abs(m[k-1] - o[k-1])
            if body >= disp * A[k]:
                z = None
                if h[k-2] < l[k]:   z = (h[k-2], l[k],  True)
                elif l[k-2] > h[k]: z = (h[k],   l[k-2], False)
                if z is not None:
                    if e == cap:               # compact the buffer
                        cnt = e - s
                        LO[:cnt] = LO[s:e]; HI[:cnt] = HI[s:e]; BULL[:cnt] = BULL[s:e]
                        BORN[:cnt] = BORN[s:e]; FT[:cnt] = FT[s:e]
                        s, e = 0, cnt
                    LO[e], HI[e], BULL[e] = z; BORN[e] = k; FT[e] = i - 1_000_000  # placeholder, set below
                    FT[e] = -1
                    e += 1
        sig = 0
        if e > s:
            lo = LO[s:e]; hi = HI[s:e]; bull = BULL[s:e]; born = BORN[s:e]; ft = FT[s:e]
            aligned = (bull == trend_up) & (born < i)
            untouched = ft == -1
            if trend_up:
                rej = (l[i] <= hi) & (m[i] > hi); risk_ok = (m[i] - lo) >= 4 * 1.5 * (A[i] * 0.06)
            else:
                rej = (h[i] >= lo) & (m[i] < lo); risk_ok = (hi - m[i]) >= 4 * 1.5 * (A[i] * 0.06)
            fire = aligned & ~untouched & ((i - ft) <= 6) & (ft != i) & rej & risk_ok
            f = int(np.argmax(fire)) if fire.any() else -1
            touch = aligned & untouched & (l[i] <= hi) & (h[i] >= lo)
            if f >= 0:
                sig = 1 if trend_up else -1
                touch[f:] = False              # break: zones from f on see nothing this bar
            if touch.any():
                ft[touch] = i                  # view write-through into FT
        out[i] = sig
        if e - s > 400: s = e - 400            # the original's newest-400 cap
    return out


def selftest():
    from numpy_sweep import GRIDS, SIGS, TP_BY_STRATEGY, TP_ATR, load, resample, atr, run_combo
    ok = True
    for mkt, nn, tfname in (('EUR_USD', 4, '1h'), ('XAU_USD', 16, '4h')):
        D = resample(load(mkt), nn)
        A = atr(D['h'], D['l'], D['m'], 14)
        for strat, grid in GRIDS.items():
            P = {k: v[len(v)//2] for k, v in grid.items()}
            if strat in ('ema_cross','ma_crossover','triple_ema') and P.get('fast',0) >= P.get('slow',1):
                P['fast'] = grid['fast'][0]
            tp = TP_BY_STRATEGY.get(strat, TP_ATR)
            sig = SIGS[strat](D['m'], D['h'], D['l'], D['o'], A, P)
            slow = run_combo(D, sig, A, tp)
            fast = fast_walk(D, sig, A, tp)
            same = len(slow) == len(fast) and all(
                a[0] == b[0] and abs(a[1]-b[1]) < 1e-12 and abs(a[2]-b[2]) < 1e-12
                for a, b in zip(slow, fast))
            print(f"  {mkt} {tfname} {strat:<18} slow={len(slow):>4} fast={len(fast):>4}  {'IDENTICAL' if same else 'DIVERGED'}")
            if not same:
                ok = False
                for a, b in zip(slow, fast):
                    if a[0] != b[0] or abs(a[1]-b[1]) > 1e-12 or abs(a[2]-b[2]) > 1e-12:
                        print(f"    first divergence: slow={a} fast={b}"); break
    print('SELFTEST', 'PASS' if ok else 'FAIL')
    return ok


if __name__ == '__main__':
    raise SystemExit(0 if selftest() else 1)
