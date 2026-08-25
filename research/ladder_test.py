#!/usr/bin/env python3
"""Qasim's requested TP ladder (1.5% / 2.5% / 3% of account at 0.5% risk = 3R/5R/6R)
   vs the ladder currently built, on identical FVG entries. 4h and 1h zones."""
import sys; sys.argv=[sys.argv[0]]
from fvg_gradient import load, simulate, stats, PAIRS
data={p:load(p) for p in PAIRS}
LADDERS=[
 ("CURRENT  TP1 1R / TP2 2R / TP3 structural", ((1,1/3),(2,1/3),(99,1/3)), 1),
 ("QASIM    TP1 3R / TP2 5R / TP3 6R",         ((3,1/3),(5,1/3),(6,1/3)),  1),
 ("single 1R  (take the money)",               ((1,1.0),),                 None),
 ("single 3R  (=your TP1 alone)",              ((3,1.0),),                 None),
 ("single 6R  (=your TP3 alone)",              ((6,1.0),),                 None),
]
for tf in ("4h","1h"):
    print(f"\n=== FVG zones born on {tf} · 2y · 4 pairs · real spread ===")
    print(f"{'ladder':<44}{'trades':>8}{'win%':>8}{'avg R':>9}{'total R':>10}")
    for label,legs,be in LADDERS:
        allr=[]
        for p in PAIRS: allr+=simulate(data[p],tf,legs,be,False)
        s=stats(allr)
        print(f"{label:<44}{s['n']:>8,}{s['win']:>8.1f}{s['avgR']:>+9.4f}{sum(allr):>10.1f}")
