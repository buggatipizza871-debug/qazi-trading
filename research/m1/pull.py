#!/usr/bin/env python3
"""Paginate OANDA M1 bid/ask into per-pair CSVs. Real broker data, no synthesis."""
import json,urllib.request,datetime as dt,csv,os,sys,time

# Token hygiene: a real OANDA practice token used to sit right here in plain
# text, hardcoded — anyone with read access to this file had the account. The
# token now comes from the environment, falling back to paper-bot/.env (the
# same OANDA_API_TOKEN the bot itself reads), and the script refuses to run
# without it rather than shipping a credential in source.
def _token():
    t = os.environ.get("OANDA_API_TOKEN", "").strip()
    if t:
        return t
    env_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".env")
    try:
        with open(env_path) as fh:
            for line in fh:
                line = line.strip()
                if line.startswith("OANDA_API_TOKEN="):
                    v = line.split("=", 1)[1].strip()
                    if v:
                        return v
    except OSError:
        pass
    sys.exit("ERROR: OANDA_API_TOKEN not found. Set the environment variable "
             "or add OANDA_API_TOKEN=... to paper-bot/.env")

TOK=_token()
H="https://api-fxpractice.oanda.com"
def get(u,tries=3):
    for i in range(tries):
        try:
            r=urllib.request.Request(u,headers={"Authorization":f"Bearer {TOK}"})
            return json.load(urllib.request.urlopen(r,timeout=45))
        except Exception as e:
            if i==tries-1: raise
            time.sleep(2)
PAIRS=["EUR_USD","GBP_USD","USD_JPY","AUD_USD"]
DAYS=int(sys.argv[1]) if len(sys.argv)>1 else 120
GRAN=sys.argv[2] if len(sys.argv)>2 else "M5"
os.makedirs("/tmp/m1/data",exist_ok=True)
for p in PAIRS:
    end=dt.datetime.now(dt.timezone.utc); cur=end-dt.timedelta(days=DAYS)
    rows=[];seen=set()
    while cur<end:
        u=(f"{H}/v3/instruments/{p}/candles?granularity={GRAN}&price=BA&count=5000"
           f"&from={cur.strftime('%Y-%m-%dT%H:%M:%SZ')}")
        try: d=get(u)
        except Exception as e: print(f"  {p}: stopped, {e}"); break
        cs=d.get("candles",[])
        if not cs: break
        for c in cs:
            if not c["complete"] or c["time"] in seen: continue
            seen.add(c["time"])
            rows.append([c["time"],c["bid"]["o"],c["bid"]["h"],c["bid"]["l"],c["bid"]["c"],
                         c["ask"]["o"],c["ask"]["h"],c["ask"]["l"],c["ask"]["c"],c["volume"]])
        nxt=dt.datetime.fromisoformat(cs[-1]["time"][:19]).replace(tzinfo=dt.timezone.utc)
        if nxt<=cur: break
        cur=nxt+dt.timedelta(minutes=1)
    rows.sort(key=lambda r:r[0])
    f=f"/tmp/m1/data/{p}_{GRAN}.csv"
    with open(f,"w",newline="") as fh:
        w=csv.writer(fh); w.writerow(["time","bo","bh","bl","bc","ao","ah","al","ac","vol"]); w.writerows(rows)
    if rows:
        sp=sorted((float(r[8])-float(r[4])) for r in rows)
        print(f"  {p} {GRAN}: {len(rows):,} bars  {rows[0][0][:10]} -> {rows[-1][0][:10]}  median spread {sp[len(sp)//2]:.6f}")
