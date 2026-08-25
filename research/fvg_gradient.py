#!/usr/bin/env python3
"""
FVG TIMEFRAME GRADIENT — rebuilt from scratch, 19 Aug 2026.

WHY THIS FILE EXISTS
--------------------
The gradient (1h -0.294R, 4h -0.142R, daily +0.008R) is the only non-negative
result this project has ever produced. KEY v4 is built on it and it is recorded
in persistent memory. The audit of 19 Aug found that NO SAVED SCRIPT IMPLEMENTED
IT -- it could not be reproduced, re-checked for look-ahead, or defended. This
file is that script, written so the result can never go missing again.

DESIGN, and what each choice defends against
--------------------------------------------
1. ONE dataset. Zones for every timeframe are resampled from the SAME M15
   bid/ask series, so the timeframe comparison cannot be confounded with era.
   (The TypeScript hunt had exactly that bug: 15m saw 72 days, 1d saw 17.8 years.)
2. A zone is KNOWN only at the close of the third bar of its own timeframe.
   Timing it any earlier is the look-ahead that has bitten this project 3 times.
3. Entry fills at ask for longs, bid for shorts -- the real spread, on the bar.
4. Stop = far edge of the gap. Target = NEAREST OPPOSING SWING (structural),
   not an ATR multiple. KEY v4 measured structural as +0.22R better.
5. Stop resolves before target on the same bar. Pessimistic by construction.
6. One zone gives at most one trade -- a spent zone can never re-fire.
7. Exit models are pluggable, so the scale-out question (50% at 1R -> BE ->
   runner) is measured on identical entries rather than argued about.

RUN:  python3 fvg_gradient.py [DATA_DIR]     (default /tmp/m1/data)
"""
import csv, sys, os, math, statistics as st
from datetime import datetime, timedelta

PAIRS = ["EUR_USD", "GBP_USD", "USD_JPY", "AUD_USD"]
DATA  = sys.argv[1] if len(sys.argv) > 1 else "/tmp/m1/data"
TF    = {"15m": 1, "1h": 4, "4h": 16, "1d": 96}      # in M15 bars
SWING_LOOKBACK = 60                                   # bars scanned for the opposing swing

def load(pair):
    T,BO,BH,BL,BC,AO,AH,AL,AC = ([] for _ in range(9))
    with open(os.path.join(DATA, f"{pair}_M15.csv")) as f:
        for r in csv.DictReader(f):
            T.append(datetime.fromisoformat(r["time"][:19]))
            for k,arr in (("bo",BO),("bh",BH),("bl",BL),("bc",BC),
                          ("ao",AO),("ah",AH),("al",AL),("ac",AC)):
                arr.append(float(r[k]))
    return T,BO,BH,BL,BC,AO,AH,AL,AC

def resample(T, H, L, C, O, n):
    """Group n M15 bars into one. Returns bars stamped with the M15 index at which
       the bar CLOSES -- that index is when the market knew the bar existed."""
    out = []
    for s in range(0, len(T) - n + 1, n):
        e = s + n - 1
        out.append(dict(o=O[s], h=max(H[s:e+1]), l=min(L[s:e+1]), c=C[e], close_idx=e))
    return out

def find_gaps(bars):
    """3-candle imbalance on the zone's own timeframe.
       known_at = close index of the THIRD bar. Never earlier."""
    gaps = []
    for i in range(2, len(bars)):
        a, c = bars[i-2], bars[i]
        if a["h"] < c["l"]:
            gaps.append(dict(lo=a["h"], hi=c["l"], bull=True,  known_at=c["close_idx"]))
        elif a["l"] > c["h"]:
            gaps.append(dict(lo=c["h"], hi=a["l"], bull=False, known_at=c["close_idx"]))
    return gaps

def structural_target(MH, ML, i, direction):
    """Nearest opposing swing AHEAD of nothing -- only bars already printed are
       scanned. A 3-bar fractal confirmed at or before i-1."""
    lo = max(1, i - SWING_LOOKBACK)
    best = None
    if direction == 1:
        for k in range(i-1, lo, -1):
            if MH[k] >= MH[k-1] and MH[k] >= MH[k+1] and MH[k] > MH[i]:
                best = MH[k]; break
    else:
        for k in range(i-1, lo, -1):
            if ML[k] <= ML[k-1] and ML[k] <= ML[k+1] and ML[k] < ML[i]:
                best = ML[k]; break
    return best

def simulate(D, zone_tf, legs=((3.0,1.0),), be_after=None, atr_target=False):
    T,BO,BH,BL,BC,AO,AH,AL,AC = D
    n = len(T)
    M  = [(BC[i]+AC[i])/2 for i in range(n)]
    MH = [(BH[i]+AH[i])/2 for i in range(n)]
    ML = [(BL[i]+AL[i])/2 for i in range(n)]
    MO = [(BO[i]+AO[i])/2 for i in range(n)]
    bars = resample(T, MH, ML, M, MO, TF[zone_tf])
    gaps = find_gaps(bars)
    # index gaps by the bar at which they become tradeable
    live, byidx = [], {}
    for g in gaps: byidx.setdefault(g["known_at"], []).append(g)

    trades, busy = [], -1
    for i in range(2, n):
        for g in byidx.get(i-1, []): live.append(dict(g, spent=False))
        if i <= busy: continue
        for g in live:
            if g["spent"] or g["known_at"] >= i: continue
            if not (ML[i] <= g["hi"] and MH[i] >= g["lo"]): continue   # tapped
            g["spent"] = True
            d = 1 if g["bull"] else -1
            entry = AC[i] if d == 1 else BC[i]                        # honest side
            stop  = g["lo"] if d == 1 else g["hi"]                     # far edge
            risk  = (entry - stop) * d
            if risk <= 0: break
            # KEY v4 §1 line 7 — MINIMUM LEGAL RISK = 4 x planning spread,
            # planning spread = 1.5 x observed. Without this a hairline 15m gap
            # gives a near-zero denominator and R explodes to millions. It is not
            # a numerical patch: it is the method's own gate, and it is exactly
            # why the method says small gaps are untradeable.
            spread = AC[i] - BC[i]
            if spread <= 0 or risk < 4 * 1.5 * spread: break
            if atr_target:
                tgt = entry + d * 3.0 * risk
            else:
                tgt = structural_target(MH, ML, i, d)
                if tgt is None or (tgt - entry) * d <= 0: break
            rr = (tgt - entry) * d / risk
            rem, tot, cur, hit = 1.0, 0.0, stop, 0
            for k in range(i+1, n):
                stopped = (BL[k] <= cur) if d == 1 else (AH[k] >= cur)
                if stopped:
                    px = min(BO[k], cur) if d == 1 else max(AO[k], cur)  # gap-through
                    tot += rem * ((px - entry) * d / risk); rem = 0; busy = k; break
                for L in range(hit, len(legs)):
                    mult, frac = legs[L]
                    lvl = entry + d * min(mult, rr) * risk
                    reached = (BH[k] >= lvl) if d == 1 else (AL[k] <= lvl)
                    if not reached: break
                    px = max(BO[k], lvl) if d == 1 else min(AO[k], lvl)
                    take = min(frac, rem)
                    tot += take * ((px - entry) * d / risk); rem -= take; hit = L + 1
                    if be_after is not None and hit >= be_after: cur = entry
                    if rem <= 1e-9: break
                if rem <= 1e-9: busy = k; break
            if rem > 1e-9:
                tot += rem * ((M[n-1] - entry) * d / risk); busy = n
            trades.append(tot); break
    return trades

def stats(rs):
    if not rs: return dict(n=0, avgR=0, win=0, se=0, lo=0, hi=0)
    a = sum(rs)/len(rs)
    sd = st.pstdev(rs) if len(rs) > 1 else 0
    se = sd/math.sqrt(len(rs)) if rs else 0
    return dict(n=len(rs), avgR=a, win=100*sum(1 for r in rs if r > 0)/len(rs),
                se=se, lo=a-1.96*se, hi=a+1.96*se)

if __name__ == "__main__":
    print("\nFVG TIMEFRAME GRADIENT — rebuilt, one dataset, structural targets, real spread")
    print("=" * 96)
    data = {p: load(p) for p in PAIRS}
    span = list(data.values())[0]
    print(f"data: {DATA} · {len(span[0]):,} M15 bars/pair · "
          f"{span[0][0].date()} -> {span[0][-1].date()} · SAME window for every timeframe\n")

    for label, legs, be, atr in (
        ("STRUCTURAL target, single exit",       ((99.0,1.0),), None, False),
        ("STRUCTURAL target, 50%@1R + BE",       ((1.0,.5),(99.0,.5)), 1, False),
        ("ATR 3x target (what the bot uses)",    ((3.0,1.0),), None, True),
    ):
        print(f"--- {label} ---")
        print(f"{'zone born on':<14}{'trades':>8}{'win%':>8}{'avg R':>10}{'95% CI':>22}")
        pooled_by_tf = {}
        for tf in ("15m", "1h", "4h", "1d"):
            allr = []
            for p in PAIRS: allr += simulate(data[p], tf, legs, be, atr)
            s = stats(allr); pooled_by_tf[tf] = s
            ci = f"[{s['lo']:+.3f}, {s['hi']:+.3f}]" if s["n"] else "—"
            print(f"{tf:<14}{s['n']:>8,}{s['win']:>8.1f}{s['avgR']:>+10.4f}{ci:>22}")
        seq = [pooled_by_tf[t]["avgR"] for t in ("15m","1h","4h","1d")]
        mono = all(seq[i] <= seq[i+1] for i in range(len(seq)-1))
        print(f"{'':14}monotonic increasing with timeframe? {'YES' if mono else 'NO'}\n")

    # ---- LOOK-AHEAD CHECK -------------------------------------------------
    # If any part of this sees the future, running on a PREFIX of the data must
    # change trades that closed inside the prefix. Bit-identical = causal.
    print("--- look-ahead check: prefix vs full ---")
    for tf in ("1h", "4h", "1d"):
        ok = True
        for p in PAIRS:
            D = data[p]; cut = int(len(D[0]) * 0.7)
            Dp = tuple(x[:cut] for x in D)
            full = simulate(D,  tf, ((99.0,1.0),), None, False)
            pre  = simulate(Dp, tf, ((99.0,1.0),), None, False)
            m = min(len(pre), len(full)) - 2          # ignore the boundary trade
            if m > 0 and any(abs(pre[i]-full[i]) > 1e-9 for i in range(m)): ok = False
        print(f"  {tf:<4} {'PASS — identical on the overlap' if ok else 'FAIL — future data is leaking'}")
