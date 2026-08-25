#!/usr/bin/env python3
"""One-shot patch: convert fetch.py from serial (one file at a time, ~20s each
due to Dukascopy per-connection throttling) to chunked-parallel (16 trading
days = 32 files in flight, ~5x measured throughput). Keeps resume + per-pair
sequential writes. Run on the VPS: python3 dukascopy_patch.py"""
P = "/opt/meridian/data/dukascopy/fetch.py"
s = open(P).read()

if "ThreadPoolExecutor(32)" in s:
    print("already patched")
    raise SystemExit(0)

old = '''    sc = scale(pair); n_days = 0
    while day <= END:
        if day.weekday() < 6:  # skip Saturday only; Sunday has evening bars
            u = f"{BASE}/{pair}/{day.year}/{day.month-1:02d}/{day.day:02d}"
            bid = decode(fetch(u+"/BID_candles_min_1.bi5"), day, sc); time.sleep(0.15)
            ask = decode(fetch(u+"/ASK_candles_min_1.bi5"), day, sc); time.sleep(0.15)
            for t in sorted(set(bid) & set(ask)):
                b, a = bid[t], ask[t]
                iso = datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M")
                fh.write(f"{iso},{b[0]:.6f},{b[1]:.6f},{b[2]:.6f},{b[3]:.6f},{a[0]:.6f},{a[1]:.6f},{a[2]:.6f},{a[3]:.6f},{b[4]:.2f}\\n")
        n_days += 1
        if n_days % 25 == 0:
            fh.flush(); open(prog_f,"w").write(day.isoformat())
            print(f"[{pair}] {day} done", flush=True)
        day += datetime.timedelta(days=1)'''

new = '''    sc = scale(pair); n_days = 0
    import concurrent.futures as cf
    pool = cf.ThreadPoolExecutor(32)
    while day <= END:
        # 16 trading days per chunk -> 32 files in flight. Dukascopy throttles
        # per-connection (~15-40s/file serial); parallel gets ~5x throughput.
        chunk = []
        d = day
        while len(chunk) < 16 and d <= END:
            if d.weekday() < 6:
                chunk.append(d)
            d += datetime.timedelta(days=1)
        nxt = d
        if not chunk:
            break
        urls = []
        for cd in chunk:
            u = f"{BASE}/{pair}/{cd.year}/{cd.month-1:02d}/{cd.day:02d}"
            urls += [u + "/BID_candles_min_1.bi5", u + "/ASK_candles_min_1.bi5"]
        raws = list(pool.map(fetch, urls))
        for j, cd in enumerate(chunk):
            bid = decode(raws[2*j], cd, sc)
            ask = decode(raws[2*j+1], cd, sc)
            for t in sorted(set(bid) & set(ask)):
                b, a = bid[t], ask[t]
                iso = datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M")
                fh.write(f"{iso},{b[0]:.6f},{b[1]:.6f},{b[2]:.6f},{b[3]:.6f},{a[0]:.6f},{a[1]:.6f},{a[2]:.6f},{a[3]:.6f},{b[4]:.2f}\\n")
        n_days += len(chunk)
        fh.flush(); open(prog_f, "w").write(chunk[-1].isoformat())
        print(f"[{pair}] {chunk[-1]} done ({n_days} days this run)", flush=True)
        day = nxt'''

assert old in s, "anchor not found — fetch.py differs from expected"
open(P, "w").write(s.replace(old, new, 1))
import py_compile
py_compile.compile(P, doraise=True)
print("patched + compiles")
