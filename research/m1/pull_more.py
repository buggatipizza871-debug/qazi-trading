#!/usr/bin/env python3
"""Pull 2y of M15 BID/ASK for the OANDA markets pull6.py didn't cover.
Same format, same folder. Usage: python3 pull_more.py INST [INST...]"""
import json, urllib.request, datetime as dt, csv, os, sys, time, re

env = open(os.path.join(os.path.dirname(__file__), '..', '..', '.env')).read()
TOK = re.search(r'^OANDA_API_TOKEN\s*=\s*(.+)$', env, re.M).group(1).strip()
H = "https://api-fxpractice.oanda.com"

def get(u, tries=3):
    for i in range(tries):
        try:
            r = urllib.request.Request(u, headers={"Authorization": f"Bearer {TOK}"})
            return json.load(urllib.request.urlopen(r, timeout=45))
        except Exception:
            if i == tries - 1: raise
            time.sleep(2)

D = os.path.join(os.path.dirname(__file__), 'data')
for p in sys.argv[1:]:
    f = f"{D}/{p}_M15.csv"
    if os.path.exists(f) and os.path.getsize(f) > 2_000_000:
        print(f"  {p}: already cached"); continue
    end = dt.datetime.now(dt.timezone.utc); cur = end - dt.timedelta(days=730)
    rows = []; seen = set()
    while cur < end:
        u = (f"{H}/v3/instruments/{p}/candles?granularity=M15&price=BA&count=5000"
             f"&from={cur.strftime('%Y-%m-%dT%H:%M:%SZ')}")
        try: d = get(u)
        except Exception as e: print(f"  {p}: stopped, {e}"); break
        cs = d.get("candles", [])
        if not cs: break
        for c in cs:
            if not c["complete"] or c["time"] in seen: continue
            seen.add(c["time"])
            rows.append([c["time"], c["bid"]["o"], c["bid"]["h"], c["bid"]["l"], c["bid"]["c"],
                         c["ask"]["o"], c["ask"]["h"], c["ask"]["l"], c["ask"]["c"], c["volume"]])
        nxt = dt.datetime.fromisoformat(cs[-1]["time"][:19]).replace(tzinfo=dt.timezone.utc)
        if nxt <= cur: break
        cur = nxt + dt.timedelta(minutes=1)
    rows.sort(key=lambda r: r[0])
    with open(f, "w", newline="") as fh:
        w = csv.writer(fh); w.writerow(["time","bo","bh","bl","bc","ao","ah","al","ac","vol"]); w.writerows(rows)
    sp = sorted((float(r[8]) - float(r[4])) for r in rows) if rows else [0]
    print(f"  {p}: {len(rows):,} bars  {rows[0][0][:10]}->{rows[-1][0][:10]}  med spread {sp[len(sp)//2]:.5f}", flush=True)
