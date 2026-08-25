#!/usr/bin/env python3
"""
mechanism_backtest.py — first honest backtests of the preregistered mechanism
strategies on REAL Dukascopy M1 bid/ask data. Runs on the VPS.

Implements, per the research ledger's preregistered specs (conventional params):
  PR-0024  Daily 4pm fix reversal (Evans 2018)        — fade the 15:45→16:00 pre-fix move
  PR-0010  Round-number stop cascade (Osler 2003/05)  — H1 close through .00 level
  PR-0012  London opening-range breakout (Crabel)     — Asian range, break 07-10h
  PR-0015  Local-hours session bias (Breedon-Ranaldo) — short EUR in EUR hours
  PR-0013  NR7 contraction breakout (Crabel/Engle)    — daily coil, OCO break
  PR-0004  Intraday TSMOM (Gao et al. 2018)           — first London hour signs the late day

Execution honesty: longs ENTER at ask / EXIT at bid; shorts mirror. Stops are
checked bar-by-bar on M1, stop-first when both sides touch. Times are
Europe/London wall clock (DST correct). No swap modelled (intraday holds).

Usage:
  python3 mechanism_backtest.py PAIR [--label PARTIAL]
  python3 mechanism_backtest.py --watch     # wait for download completion, run all pairs
Outputs: /opt/meridian/data/dukascopy/backtests/<PAIR>_<label>.{json,md}
"""
import csv, gzip, io, json, math, os, sys, time, datetime as dt
from zoneinfo import ZoneInfo

DIR = "/opt/meridian/data/dukascopy"
OUT = os.path.join(DIR, "backtests")
LON = ZoneInfo("Europe/London")
UTC = dt.timezone.utc
PAIRS = ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCHF", "USDCAD", "NZDUSD"]

def pip(pair): return 0.01 if "JPY" in pair else 0.0001

# ---------------------------------------------------------------- data loading
def stream_days(pair):
    """Yield (london_date, bars) where bars = list of dicts with london time + OHLC bid/ask."""
    path = os.path.join(DIR, f"{pair}_m1_bidask.csv.gz")
    cur_date, bars = None, []
    import zlib
    fh = gzip.open(path, "rt")
    r = csv.reader(fh)
    try:
        next(r)
        for row in r:
            t = dt.datetime.strptime(row[0], "%Y-%m-%dT%H:%M").replace(tzinfo=UTC).astimezone(LON)
            d = t.date()
            if d != cur_date:
                if bars: yield cur_date, bars
                cur_date, bars = d, []
            bars.append({"t": t, "hm": t.hour*60 + t.minute,
                "bo": float(row[1]), "bh": float(row[2]), "bl": float(row[3]), "bc": float(row[4]),
                "ao": float(row[5]), "ah": float(row[6]), "al": float(row[7]), "ac": float(row[8])})
    except (EOFError, zlib.error, OSError):
        # The downloader appends to this file live: a truncated final gzip
        # member just means "end of the data written so far". Use what we have.
        pass
    finally:
        fh.close()
    if bars: yield cur_date, bars

def mid(b): return (b["bc"] + b["ac"]) / 2

def walk_exit(bars, i0, side, stop, target, last_i):
    """Walk M1 bars from i0; return (exit_price, exit_kind). Stop-first on conflict.
    Long exits at bid; short exits at ask."""
    for i in range(i0, min(last_i + 1, len(bars))):
        b = bars[i]
        if side > 0:
            hit_s = stop is not None and b["bl"] <= stop
            hit_t = target is not None and b["bh"] >= target
            if hit_s: return stop, "stop"
            if hit_t: return target, "target"
        else:
            hit_s = stop is not None and b["ah"] >= stop
            hit_t = target is not None and b["al"] <= target
            if hit_s: return stop, "stop"
            if hit_t: return target, "target"
    b = bars[min(last_i, len(bars) - 1)]
    return (b["bc"] if side > 0 else b["ac"]), "time"

def rec(trades, day, side, entry, exitp, kind, risk, pair):
    p = pip(pair)
    pips = (exitp - entry) / p if side > 0 else (entry - exitp) / p
    trades.append({"d": str(day), "side": side, "pips": round(pips, 2), "kind": kind,
                   "R": round(pips / risk, 3) if risk else None})

# ---------------------------------------------------------------- strategies
def s_fix_reversal(pair, day, bars, trades):
    """PR-0024: threshold 4 pips, enter at 16:01 close against the 15:45→16:00 move, exit 16:30."""
    by = {b["hm"]: b for b in bars}
    a, b0, e, x = by.get(15*60+45), by.get(16*60), by.get(16*60+1), by.get(16*60+30)
    if not (a and b0 and e and x): return
    move = (mid(b0) - mid(a)) / pip(pair)
    if abs(move) < 4: return
    side = -1 if move > 0 else 1
    entry = e["ac"] if side > 0 else e["bc"]
    exitp = x["bc"] if side > 0 else x["ac"]
    rec(trades, day, side, entry, exitp, "time", None, pair)

def s_orb(pair, day, bars, trades):
    """PR-0012: Asian range 00:00-06:59; first M1 close beyond ±2 pips in 07:00-09:59;
    stop = opposite side of range; target = 1x range width; hard exit 16:00."""
    p = pip(pair)
    rng = [b for b in bars if b["hm"] < 7*60]
    if len(rng) < 120: return
    hi, lo = max(mid(b) for b in rng), min(mid(b) for b in rng)
    width = hi - lo
    if width <= 0: return
    last16 = next((i for i, b in enumerate(bars) if b["hm"] >= 16*60), len(bars)-1)
    for i, b in enumerate(bars):
        if not (7*60 <= b["hm"] < 10*60): continue
        m = mid(b)
        if m > hi + 2*p:
            entry = b["ac"]; stop, target = lo, entry + width
            xp, kind = walk_exit(bars, i+1, 1, stop, target, last16)
            rec(trades, day, 1, entry, xp, kind, (entry-stop)/p, pair); return
        if m < lo - 2*p:
            entry = b["bc"]; stop, target = hi, entry - width
            xp, kind = walk_exit(bars, i+1, -1, stop, target, last16)
            rec(trades, day, -1, entry, xp, kind, (stop-entry)/p, pair); return

def s_session(pair, day, bars, trades):
    """PR-0015 (EURUSD leg): short EUR during EUR hours 07:00→11:00 London."""
    if pair != "EURUSD": return
    by = {b["hm"]: b for b in bars}
    e, x = by.get(7*60), by.get(11*60)
    if not (e and x): return
    rec(trades, day, -1, e["bc"], x["ac"], "time", None, pair)

def s_tsmom_intraday(pair, day, bars, trades):
    """PR-0004: sign of 07:00→08:00 London return; enter 15:00, exit 22:00 London (17:00 NY)."""
    by = {b["hm"]: b for b in bars}
    a, b0, e, x = by.get(7*60), by.get(8*60), by.get(15*60), by.get(22*60)
    if not (a and b0 and e and x): return
    move = mid(b0) - mid(a)
    if move == 0: return
    side = 1 if move > 0 else -1
    entry = e["ac"] if side > 0 else e["bc"]
    exitp = x["bc"] if side > 0 else x["ac"]
    rec(trades, day, side, entry, exitp, "time", None, pair)

class RoundNumber:
    """PR-0010: levels every 100 pips (x.xx00 / JPY xxx.00). Entry: H1 close ≥ level+5p
    having traded ≤ level−5p in prior 24h. Stop level−10p, target next 50-level, 24h max."""
    def __init__(self, pair):
        self.pair, self.p = pair, pip(pair)
        self.lvl = 100 * self.p          # 00-levels
        self.tgt_step = 50 * self.p
        self.hist = []                    # (t, mid_low, mid_high) rolling 24h of H1
    def run(self, day, bars, trades):
        p = self.p
        # build H1 buckets
        h1, cur, key = [], None, None
        for b in bars:
            k = b["hm"] // 60
            if k != key:
                if cur: h1.append(cur)
                key, cur = k, {"t": b["t"], "lo": mid(b), "hi": mid(b), "c": mid(b),
                               "ac": b["ac"], "bc": b["bc"], "i_end": None}
            cur["lo"] = min(cur["lo"], mid(b)); cur["hi"] = max(cur["hi"], mid(b)); cur["c"] = mid(b)
            cur["ac"], cur["bc"] = b["ac"], b["bc"]
        if cur: h1.append(cur)
        idx = {b["hm"]: i for i, b in enumerate(bars)}
        for h in h1:
            c = h["c"]; lvl = round(c / self.lvl) * self.lvl
            cutoff = h["t"] - dt.timedelta(hours=24)
            self.hist = [(t, lo, hi) for t, lo, hi in self.hist if t >= cutoff]
            crossed_up = c >= lvl + 5*p and any(lo <= lvl - 5*p for _, lo, _ in self.hist)
            crossed_dn = c <= lvl - 5*p and any(hi >= lvl + 5*p for _, _, hi in self.hist)
            if crossed_up or crossed_dn:
                side = 1 if crossed_up else -1
                entry = h["ac"] if side > 0 else h["bc"]
                stop = lvl - 10*p if side > 0 else lvl + 10*p
                target = entry + side * self.tgt_step
                i0 = idx.get(h["t"].hour*60 + 59, None)
                if i0 is not None:
                    xp, kind = walk_exit(bars, i0, side, stop, target, len(bars)-1)
                    rec(trades, day, side, entry, xp, kind, abs(entry-stop)/p, pair=self.pair)
                self.hist.append((h["t"], h["lo"], h["hi"]))
                return  # max one per day per pair (spec: one attempt per level per day)
            self.hist.append((h["t"], h["lo"], h["hi"]))

class NR7:
    """PR-0013: daily (mid) OHLC; if yesterday was narrowest of 7, OCO stops ±3 pips
    beyond its extremes today; stop = opposite extreme; exit close of day 5."""
    def __init__(self, pair):
        self.pair, self.p = pair, pip(pair)
        self.days = []                    # (date, hi, lo, close)
        self.open_pos = None              # dict: side, entry, stop, opened_date, expiry_n
    def run(self, day, bars, trades):
        p = self.p
        hi = max(mid(b) for b in bars); lo = min(mid(b) for b in bars); cl = mid(bars[-1])
        # manage open position first
        if self.open_pos:
            o = self.open_pos
            xp, kind = walk_exit(bars, 0, o["side"], o["stop"], None, len(bars)-1)
            if kind == "stop":
                rec(trades, day, o["side"], o["entry"], xp, "stop", abs(o["entry"]-o["stop"])/p, self.pair)
                self.open_pos = None
            else:
                o["days_held"] += 1
                if o["days_held"] >= 5:
                    xp = bars[-1]["bc"] if o["side"] > 0 else bars[-1]["ac"]
                    rec(trades, day, o["side"], o["entry"], xp, "time", abs(o["entry"]-o["stop"])/p, self.pair)
                    self.open_pos = None
        elif len(self.days) >= 7:
            y = self.days[-1]
            rng_y = y[1] - y[2]
            if rng_y > 0 and all(rng_y <= (d[1]-d[2]) for d in self.days[-7:-1]):
                up, dn = y[1] + 3*p, y[2] - 3*p
                for i, b in enumerate(bars):
                    if mid(b) >= up:
                        entry = b["ac"]
                        self.open_pos = {"side": 1, "entry": entry, "stop": y[2], "days_held": 0}
                        xp, kind = walk_exit(bars, i+1, 1, y[2], None, len(bars)-1)
                        if kind == "stop":
                            rec(trades, day, 1, entry, xp, "stop", (entry-y[2])/p, self.pair); self.open_pos = None
                        break
                    if mid(b) <= dn:
                        entry = b["bc"]
                        self.open_pos = {"side": -1, "entry": entry, "stop": y[1], "days_held": 0}
                        xp, kind = walk_exit(bars, i+1, -1, y[1], None, len(bars)-1)
                        if kind == "stop":
                            rec(trades, day, -1, entry, xp, "stop", (y[1]-entry)/p, self.pair); self.open_pos = None
                        break
        self.days.append((day, hi, lo, cl))
        if len(self.days) > 10: self.days.pop(0)

# ------------------------------------------------- panel-driven strategies
class PanelSignals:
    """Daily closes for equity indices + oil (from research panel_adjclose.csv)
    and the FOMC decision-date calendar. All signals use data through the
    PREVIOUS trading day — observable well before any entry, no look-ahead."""
    IDX = {"EURUSD": "^STOXX50E", "GBPUSD": "^FTSE", "USDJPY": "^N225",
           "AUDUSD": "^AXJO", "USDCHF": "^SSMI", "USDCAD": "^GSPTSE"}
    def __init__(self):
        self.closes, self.dates = {}, []
        p = os.path.join(DIR, "panel_adjclose.csv")
        if os.path.exists(p):
            with open(p) as fh:
                r = csv.reader(fh); head = next(r)
                cols = {name: i for i, name in enumerate(head)}
                for row in r:
                    d = row[0][:10]
                    self.dates.append(d)
                    for name, i in cols.items():
                        if i == 0 or not row[i]: continue
                        self.closes.setdefault(name, {})[d] = float(row[i])
        self.fomc = set()
        fp = os.path.join(DIR, "fomc_dates.txt")
        if os.path.exists(fp):
            self.fomc = {l.strip() for l in open(fp) if l.strip()}
        spx = sorted(self.closes.get("^GSPC", {}))
        self.next_trading = {spx[i]: spx[i+1] for i in range(len(spx)-1)}
        self.prev_trading = {spx[i+1]: spx[i] for i in range(len(spx)-1)}
        self.spx_days = set(spx)
    def is_month_end(self, d):
        n = self.next_trading.get(str(d))
        return n is not None and n[:7] != str(d)[:7]
    def mtd_rel(self, pair, d):
        """MTD(foreign index) - MTD(SPX) using closes through the previous trading day."""
        sym = self.IDX.get(pair)
        if not sym: return None
        prev = self.prev_trading.get(str(d))
        if not prev: return None
        month = str(d)[:7]
        def mtd(s):
            c = self.closes.get(s, {})
            if prev not in c: return None
            firsts = [x for x in sorted(c) if x[:7] == month and x <= prev]
            if not firsts: return None
            base = c[firsts[0]]
            return c[prev]/base - 1 if base else None
        f, u = mtd(sym), mtd("^GSPC")
        return None if f is None or u is None else f - u
    def oil_ret(self, d):
        c = self.closes.get("CL=F", {})
        p1 = self.prev_trading.get(str(d))
        p2 = self.prev_trading.get(p1) if p1 else None
        if not (p1 and p2 and p1 in c and p2 in c and c[p2]): return None
        return c[p1]/c[p2] - 1

def s_monthend_fix(pair, day, bars, trades, panel):
    """PR-0014: last trading day of month; foreign index outperformed SPX MTD ->
    SELL the foreign currency into the 16:00 fix. Enter 15:00, exit 16:05 London."""
    if pair not in PanelSignals.IDX or not panel.is_month_end(day): return
    rel = panel.mtd_rel(pair, day)
    if rel is None: return
    foreign_first = pair[:3] != "USD"            # EURUSD: foreign ccy is base
    sell_foreign = rel > 0
    side = (-1 if sell_foreign else 1) if foreign_first else (1 if sell_foreign else -1)
    by = {b["hm"]: b for b in bars}
    e = by.get(15*60); x = by.get(16*60+5) or by.get(16*60+6) or by.get(16*60+10)
    if not (e and x): return
    entry = e["ac"] if side > 0 else e["bc"]
    exitp = x["bc"] if side > 0 else x["ac"]
    rec(trades, day, side, entry, exitp, "time", None, pair)

def s_fomc_dollar(pair, day, bars, trades, panel):
    """PR-0025: on FOMC decision days hold short-USD through the day.
    XXXUSD pairs -> long; USDXXX pairs -> short. Open->close of the London day."""
    if str(day) not in panel.fomc or len(bars) < 200: return
    side = 1 if pair[:3] != "USD" else -1
    e, x = bars[0], bars[-1]
    entry = e["ac"] if side > 0 else e["bc"]
    exitp = x["bc"] if side > 0 else x["ac"]
    rec(trades, day, side, entry, exitp, "time", None, pair)

def s_oil_cad(pair, day, bars, trades, panel):
    """PR-0026: yesterday's WTI return signs today's USDCAD position (oil up ->
    CAD strength -> short USDCAD). Threshold 0.5%. Day open -> day close."""
    if pair != "USDCAD" or len(bars) < 200: return
    r = panel.oil_ret(day)
    if r is None or abs(r) < 0.005: return
    side = -1 if r > 0 else 1
    e, x = bars[0], bars[-1]
    entry = e["ac"] if side > 0 else e["bc"]
    exitp = x["bc"] if side > 0 else x["ac"]
    rec(trades, day, side, entry, exitp, "time", None, pair)

# ---------------------------------------------------------------- metrics
def summarise(trades):
    if not trades: return {"n": 0}
    pips = [t["pips"] for t in trades]
    wins = [x for x in pips if x > 0]; losses = [x for x in pips if x <= 0]
    n = len(pips); mean = sum(pips)/n
    var = sum((x-mean)**2 for x in pips)/max(1, n-1)
    sd = math.sqrt(var)
    t_stat = mean/(sd/math.sqrt(n)) if sd > 0 else 0.0
    cum = dd = peak = 0.0
    for x in pips:
        cum += x; peak = max(peak, cum); dd = min(dd, cum-peak)
    rs = [t["R"] for t in trades if t["R"] is not None]
    pre = [t["pips"] for t in trades if t["d"] < "2015-01-01"]
    post = [t["pips"] for t in trades if t["d"] >= "2015-01-01"]
    return {"n": n, "win_pct": round(100*len(wins)/n, 1), "avg_pips": round(mean, 2),
        "sum_pips": round(sum(pips), 1), "t_stat": round(t_stat, 2),
        "profit_factor": round(sum(wins)/abs(sum(losses)), 2) if losses and sum(losses) != 0 else None,
        "max_dd_pips": round(dd, 1), "avg_R": round(sum(rs)/len(rs), 3) if rs else None,
        "pre2015": {"n": len(pre), "avg_pips": round(sum(pre)/len(pre), 2) if pre else None},
        "post2015": {"n": len(post), "avg_pips": round(sum(post)/len(post), 2) if post else None}}

# ---------------------------------------------------------------- runner
def run_pair(pair, label):
    os.makedirs(OUT, exist_ok=True)
    T = {k: [] for k in ["fix_reversal_PR0024", "orb_PR0012", "session_PR0015",
                          "tsmom_intraday_PR0004", "round_number_PR0010", "nr7_PR0013",
                          "monthend_fix_PR0014", "fomc_dollar_PR0025", "oil_cad_PR0026"]}
    rn, nr7, panel = RoundNumber(pair), NR7(pair), PanelSignals()
    days = 0
    for day, bars in stream_days(pair):
        if len(bars) < 200: continue
        days += 1
        s_fix_reversal(pair, day, bars, T["fix_reversal_PR0024"])
        s_orb(pair, day, bars, T["orb_PR0012"])
        s_session(pair, day, bars, T["session_PR0015"])
        s_tsmom_intraday(pair, day, bars, T["tsmom_intraday_PR0004"])
        rn.run(day, bars, T["round_number_PR0010"])
        nr7.run(day, bars, T["nr7_PR0013"])
        s_monthend_fix(pair, day, bars, T["monthend_fix_PR0014"], panel)
        s_fomc_dollar(pair, day, bars, T["fomc_dollar_PR0025"], panel)
        s_oil_cad(pair, day, bars, T["oil_cad_PR0026"], panel)
    res = {"pair": pair, "label": label, "days": days,
           "generated": dt.datetime.now(UTC).isoformat(timespec="seconds"),
           "cost_model": "real bid/ask fills (long: enter ask exit bid); no swap; stop-first on conflicts",
           "strategies": {k: summarise(v) for k, v in T.items()}}
    with open(os.path.join(OUT, f"{pair}_{label}.json"), "w") as f: json.dump(res, f, indent=1)
    L = [f"# {pair} mechanism backtests — {label}", f"{days} trading days · real bid/ask · generated {res['generated']}", ""]
    L.append("| strategy | n | win% | avg pips | sum | PF | t | maxDD | avgR | pre15 avg | post15 avg |")
    L.append("|---|---|---|---|---|---|---|---|---|---|---|")
    for k, s in res["strategies"].items():
        if s["n"] == 0: L.append(f"| {k} | 0 | | | | | | | | | |"); continue
        L.append(f"| {k} | {s['n']} | {s['win_pct']} | {s['avg_pips']} | {s['sum_pips']} | "
                 f"{s['profit_factor']} | {s['t_stat']} | {s['max_dd_pips']} | {s['avg_R']} | "
                 f"{s['pre2015']['avg_pips']} | {s['post2015']['avg_pips']} |")
    open(os.path.join(OUT, f"{pair}_{label}.md"), "w").write("\n".join(L))
    print(json.dumps(res["strategies"], indent=1)[:2000])
    return res

def watch():
    """Wait for the downloader to finish every pair, then run all pairs FULL."""
    while True:
        done = all(os.path.exists(os.path.join(DIR, f"{p}.progress")) and
                   not os.popen("pgrep -f 'python3 fetch.py'").read().strip() for p in PAIRS)
        if done: break
        time.sleep(600)
    for p in PAIRS:
        try: run_pair(p, "FULL")
        except Exception as e: print(p, "failed:", e, flush=True)
    open(os.path.join(OUT, "FULL_COMPLETE.marker"), "w").write(dt.datetime.now(UTC).isoformat())

if __name__ == "__main__":
    if "--watch" in sys.argv: watch()
    else:
        pair = sys.argv[1] if len(sys.argv) > 1 else "EURUSD"
        label = sys.argv[sys.argv.index("--label")+1] if "--label" in sys.argv else "FULL"
        run_pair(pair, label)
