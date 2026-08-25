/**
 * strategies.ts
 * All 11 strategies. Pure functions: candles in, Signal out. No execution here.
 *
 * 1-9  = the nine TradingView-style strategies from the spec
 * 10   = ma_crossover (the v1 9/21 SMA bot strategy)
 * 11   = ict_fvg (mechanical approximation of Qasim's FVG KEY v3 — see notes)
 *
 * Nothing in this file adapts, learns, or reads memory. The memory layer sits
 * OUTSIDE strategy generation (adaptiveFilter.ts) so replay:raw stays honest.
 */

import { Candle, Signal, BotConfig, Action } from './types';
import { generateSignal as maCrossover } from './strategy';

export const STRATEGY_NAMES = [
  'ma_crossover', 'rsi', 'bollinger', 'macd', 'ema_cross', 'supertrend',
  'donchian', 'rsi_pullback', 'keltner_breakout', 'triple_ema', 'fvg', 'ict',
  'fvg_cont', 'asia_sweep', 'nr7',
  'fix_reversal', 'round_number', 'london_orb', 'session_bias', 'tsmom_intra', 'fomc_dollar', 'tsmom_12m',
] as const;
export type StrategyName = typeof STRATEGY_NAMES[number];

// ---------- indicator helpers (all lag-safe: only use candles up to i) ----------

function smaAt(cs: Candle[], i: number, p: number): number | null {
  if (i - p + 1 < 0) return null;
  let s = 0; for (let k = i - p + 1; k <= i; k++) s += cs[k]!.close;
  return s / p;
}
function emaSeries(cs: Candle[], p: number): (number | null)[] {
  const out: (number | null)[] = new Array(cs.length).fill(null);
  const k = 2 / (p + 1); let ema: number | null = null;
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i]!.close;
    if (ema == null) { if (i >= p - 1) { const s = smaAt(cs, i, p); if (s !== null) ema = s; } }
    else ema = c * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}
function rsiSeries(cs: Candle[], p = 14): (number | null)[] {
  const out: (number | null)[] = new Array(cs.length).fill(null);
  let ag = 0, al = 0;
  for (let i = 1; i < cs.length; i++) {
    const ch = cs[i]!.close - cs[i - 1]!.close;
    const g = Math.max(ch, 0), l = Math.max(-ch, 0);
    if (i <= p) { ag += g / p; al += l / p; if (i === p) out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); }
    else { ag = (ag * (p - 1) + g) / p; al = (al * (p - 1) + l) / p; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); }
  }
  return out;
}
function atrSeries(cs: Candle[], p = 14): (number | null)[] {
  const out: (number | null)[] = new Array(cs.length).fill(null);
  let atr: number | null = null; let sum = 0;
  for (let i = 1; i < cs.length; i++) {
    const c = cs[i]!, pc = cs[i - 1]!;
    const tr = Math.max(c.high - c.low, Math.abs(c.high - pc.close), Math.abs(c.low - pc.close));
    if (atr == null) { sum += tr; if (i === p) atr = sum / p; }
    else atr = (atr * (p - 1) + tr) / p;
    out[i] = atr;
  }
  return out;
}
function stdevAt(cs: Candle[], i: number, p: number): number | null {
  const m = smaAt(cs, i, p); if (m == null) return null;
  let v = 0; for (let k = i - p + 1; k <= i; k++) v += (cs[k]!.close - m) ** 2;
  return Math.sqrt(v / p);
}
function highestHigh(cs: Candle[], i: number, p: number): number | null {
  if (i - p + 1 < 0) return null;
  let h = -Infinity; for (let k = i - p + 1; k <= i; k++) h = Math.max(h, cs[k]!.high);
  return h;
}
function lowestLow(cs: Candle[], i: number, p: number): number | null {
  if (i - p + 1 < 0) return null;
  let l = Infinity; for (let k = i - p + 1; k <= i; k++) l = Math.min(l, cs[k]!.low);
  return l;
}

function mkSignal(cfg: BotConfig, cs: Candle[], action: Action, reason: string, strategy: string): Signal {
  const last = cs[cs.length - 1]!;
  return {
    symbol: cfg.symbol, interval: cfg.interval, action, reason,
    price: last.close, candleCloseTime: last.closeTime,
    fastMa: null, slowMa: null, strategy,
    detail: {
      prevFastMa: null, prevSlowMa: null, fastPeriod: cfg.fastPeriod,
      slowPeriod: cfg.slowPeriod, candlesAvailable: cs.length, candlesRequired: 0,
    },
  };
}
const HOLD_SHORT_HISTORY = (cfg: BotConfig, cs: Candle[], name: string, need: number) =>
  mkSignal(cfg, cs, 'HOLD', `HOLD — ${name} needs ${need} candles, only ${cs.length} available.`, name);

// ---------- session / killzone helper ----------
/**
 * UK clock offset for a UTC timestamp. BST runs from the last Sunday in March
 * 01:00 UTC to the last Sunday in October 01:00 UTC.
 * A fixed +1 was a real bug in the research engine: two-year datasets span
 * winter, so every winter killzone was shifted an hour and roughly half the
 * sample tested the wrong window.
 */
function ukOffset(ms: number): number {
  const d = new Date(ms), y = d.getUTCFullYear();
  const lastSun = (month: number): number => {
    for (let day = 31; day >= 25; day--) {
      const c = Date.UTC(y, month, day, 1, 0, 0);
      if (new Date(c).getUTCDay() === 0) return c;
    }
    return Date.UTC(y, month, 25, 1, 0, 0);
  };
  return ms >= lastSun(2) && ms < lastSun(9) ? 1 : 0;
}

/** London 07:00–10:00 and New York 13:00–16:00, UK clock. */
export function killzone(ms: number): 'LONDON' | 'NY' | null {
  const h = new Date(ms + ukOffset(ms) * 3600000).getUTCHours();
  if (h >= 7 && h < 10) return 'LONDON';
  if (h >= 13 && h < 16) return 'NY';
  return null;
}

/**
 * BAR-LENGTH ALIASING — fixed 19 Aug 2026.
 *
 * The session windows are three hours wide. A single timestamp can only place a
 * bar inside one of them if the bar is NARROWER than the window. It is not, above
 * 1h — and the old code tested `killzone(closeTime)` regardless, so:
 *
 *   1d  bars close 23:59 UTC  -> killzone() returned null for all 365 days a year.
 *                               `fvg|1d` and `ict|1d` could NEVER fire. 390 of the
 *                               4,060 variations were guaranteed zero-trade
 *                               discards that still counted as "tested".
 *   4h  bars                  -> London matched a mostly PRE-London bucket, and the
 *                               NY window vanished for ~7 months a year because the
 *                               16:59 BST close fell outside `h < 16`.
 *
 * Verified empirically against the compiled build: a full year of bar close times
 * gave 1d = {LONDON 0, NY 0, none 365} and 4h = {LONDON 365, NY 155, none 1670}.
 *
 * The honest fix is NOT to widen the window until a daily bar fits — that would
 * make the filter mean nothing while still pretending to filter. It is to say
 * that a session filter is undefined above 1h and let those bars through. The
 * hunt drops `kz` from the ladder at 4h/1d to match, so the parameter is removed
 * from the search space rather than silently ignored inside it.
 */
/**
 * 19 Aug 2026 (pm): killzone filter DROPPED on 1h, kept on 15m/30m.
 *
 * Two reasons, both measured. KEY v4 §5: killzone-only on 4h zones bought
 * 0.009R and cost 62% of the sample — a rounding error with a sample-size
 * penalty. And on 19 Aug the bot sat through EURUSD 1.1600→1.1635 between
 * 10:00 and 13:00 UTC explicitly barred from trading by this filter.
 * It stays on sub-hourly bars where the spread argument is strongest
 * (rollover-hour spread is 6x normal and 15m stops are small).
 */
const SESSION_MAX_BAR_MS = 1_800_000;
const BAR_MS: Record<string, number> = {
  '1m': 60_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
  '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000,
};
/** True when the bar is short enough for a 3-hour session window to be meaningful. */
export function sessionApplies(interval: string): boolean {
  return (BAR_MS[interval] ?? SESSION_MAX_BAR_MS) <= SESSION_MAX_BAR_MS;
}

// ---------- the 12 strategies ----------

function stratRsi(cs: Candle[], cfg: BotConfig): Signal {
  const p = P(cfg, 'p', 14), os = P(cfg, 'os', 30), ob = P(cfg, 'ob', 70);
  const need = p + 2; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, 'rsi', need);
  const r = rsiSeries(cs, p); const i = cs.length - 1;
  const cur = r[i], prev = r[i - 1];
  if (cur == null || prev == null) return HOLD_SHORT_HISTORY(cfg, cs, 'rsi', need);
  if (prev <= os && cur > os) return mkSignal(cfg, cs, 'BUY', `BUY — RSI${p} crossed up through ${os} (${prev.toFixed(1)} -> ${cur.toFixed(1)}).`, 'rsi');
  if (prev >= ob && cur < ob) return mkSignal(cfg, cs, 'SELL', `SELL — RSI${p} crossed down through ${ob} (${prev.toFixed(1)} -> ${cur.toFixed(1)}).`, 'rsi');
  return mkSignal(cfg, cs, 'HOLD', `HOLD — RSI${p} at ${cur.toFixed(1)}, no ${os}/${ob} exit this candle.`, 'rsi');
}

function stratBollinger(cs: Candle[], cfg: BotConfig): Signal {
  const p = P(cfg, 'p', 20), mult = P(cfg, 'mult', 2), need = p + 1; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, 'bollinger', need);
  const i = cs.length - 1;
  const m = smaAt(cs, i, p)!, sd = stdevAt(cs, i, p)!;
  const pm = smaAt(cs, i - 1, p)!, psd = stdevAt(cs, i - 1, p)!;
  const c = cs[i]!.close, pc = cs[i - 1]!.close;
  const lower = m - mult * sd, upper = m + mult * sd, plower = pm - mult * psd, pupper = pm + mult * psd;
  if (pc <= plower && c > lower) return mkSignal(cfg, cs, 'BUY', `BUY — close re-entered from below the lower Bollinger band (band ${lower.toFixed(5)}). Mean-reversion long.`, 'bollinger');
  if (pc >= pupper && c < upper) return mkSignal(cfg, cs, 'SELL', `SELL — close re-entered from above the upper Bollinger band (band ${upper.toFixed(5)}). Mean-reversion short.`, 'bollinger');
  return mkSignal(cfg, cs, 'HOLD', `HOLD — price inside the Bollinger bands, no re-entry event.`, 'bollinger');
}

function stratMacd(cs: Candle[], cfg: BotConfig): Signal {
  const f = P(cfg, 'f', 12), sl = P(cfg, 's', 26), g = P(cfg, 'g', 9);
  const need = sl + g + 5; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, 'macd', need);
  const e12 = emaSeries(cs, f), e26 = emaSeries(cs, sl);
  const macd: (number | null)[] = cs.map((_, k) => (e12[k] !== null && e26[k] !== null) ? e12[k]! - e26[k]! : null);
  // signal line = EMA9 of macd
  const sig: (number | null)[] = new Array(cs.length).fill(null);
  const k9 = 2 / (g + 1); let s: number | null = null; let warm: number[] = [];
  for (let k = 0; k < cs.length; k++) {
    const mval = macd[k]; if (mval == null) continue;
    if (s == null) { warm.push(mval); if (warm.length === g) s = warm.reduce((a, b) => a + b) / g; }
    else s = mval * k9 + s * (1 - k9);
    sig[k] = s;
  }
  const i = cs.length - 1;
  if (macd[i] == null || sig[i] == null || macd[i - 1] == null || sig[i - 1] == null)
    return HOLD_SHORT_HISTORY(cfg, cs, 'macd', need);
  const up = macd[i - 1]! <= sig[i - 1]! && macd[i]! > sig[i]!;
  const dn = macd[i - 1]! >= sig[i - 1]! && macd[i]! < sig[i]!;
  if (up) return mkSignal(cfg, cs, 'BUY', `BUY — MACD(12,26) crossed above its 9-period signal line this candle.`, 'macd');
  if (dn) return mkSignal(cfg, cs, 'SELL', `SELL — MACD(12,26) crossed below its 9-period signal line this candle.`, 'macd');
  return mkSignal(cfg, cs, 'HOLD', `HOLD — no MACD/signal crossover this candle.`, 'macd');
}

function stratEmaCross(cs: Candle[], cfg: BotConfig): Signal {
  const fp = P(cfg, 'fast', 20), sp = P(cfg, 'slow', 50);
  const need = sp + 5; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, 'ema_cross', need);
  const e20 = emaSeries(cs, fp), e50 = emaSeries(cs, sp); const i = cs.length - 1;
  if (e20[i] == null || e50[i] == null || e20[i - 1] == null || e50[i - 1] == null)
    return HOLD_SHORT_HISTORY(cfg, cs, 'ema_cross', need);
  if (e20[i - 1]! <= e50[i - 1]! && e20[i]! > e50[i]!)
    return mkSignal(cfg, cs, 'BUY', `BUY — EMA20 crossed above EMA50 (golden cross) this candle.`, 'ema_cross');
  if (e20[i - 1]! >= e50[i - 1]! && e20[i]! < e50[i]!)
    return mkSignal(cfg, cs, 'SELL', `SELL — EMA20 crossed below EMA50 (death cross) this candle.`, 'ema_cross');
  return mkSignal(cfg, cs, 'HOLD', `HOLD — EMA20/EMA50 did not cross this candle.`, 'ema_cross');
}

function stratSupertrend(cs: Candle[], cfg: BotConfig): Signal {
  const p = P(cfg, 'p', 10), mult = P(cfg, 'mult', 3), need = p + 2; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, 'supertrend', need);
  const atr = atrSeries(cs, p);
  // classic supertrend band logic
  let dir: 1 | -1 = 1; let prevDir: 1 | -1 = 1;
  let ub = 0, lb = 0, pub = Infinity, plb = -Infinity;
  for (let i = 1; i < cs.length; i++) {
    const a = atr[i]; if (a == null) continue;
    const mid = (cs[i]!.high + cs[i]!.low) / 2;
    let bub = mid + mult * a, blb = mid - mult * a;
    if (bub < pub || cs[i - 1]!.close > pub) ub = bub; else ub = pub;
    if (blb > plb || cs[i - 1]!.close < plb) lb = blb; else lb = plb;
    prevDir = dir;
    if (cs[i]!.close > ub) dir = 1; else if (cs[i]!.close < lb) dir = -1;
    pub = ub; plb = lb;
  }
  if (prevDir === -1 && dir === 1) return mkSignal(cfg, cs, 'BUY', `BUY — Supertrend(10, 3×ATR) flipped from down to up on this candle.`, 'supertrend');
  if (prevDir === 1 && dir === -1) return mkSignal(cfg, cs, 'SELL', `SELL — Supertrend(10, 3×ATR) flipped from up to down on this candle.`, 'supertrend');
  return mkSignal(cfg, cs, 'HOLD', `HOLD — Supertrend direction unchanged (${dir === 1 ? 'up' : 'down'}).`, 'supertrend');
}

function stratDonchian(cs: Candle[], cfg: BotConfig): Signal {
  const p = P(cfg, 'p', 20), need = p + 2; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, 'donchian', need);
  const i = cs.length - 1;
  const hh = highestHigh(cs, i - 1, p)!, ll = lowestLow(cs, i - 1, p)!; // channel excludes current candle
  const c = cs[i]!.close;
  if (c > hh) return mkSignal(cfg, cs, 'BUY', `BUY — close ${c.toFixed(5)} broke above the 20-bar Donchian high ${hh.toFixed(5)}.`, 'donchian');
  if (c < ll) return mkSignal(cfg, cs, 'SELL', `SELL — close ${c.toFixed(5)} broke below the 20-bar Donchian low ${ll.toFixed(5)}.`, 'donchian');
  return mkSignal(cfg, cs, 'HOLD', `HOLD — close inside the 20-bar Donchian channel.`, 'donchian');
}

function stratRsiPullback(cs: Candle[], cfg: BotConfig): Signal {
  const lv = P(cfg, 'lv', 40), tfp = P(cfg, 'tf', 50), tsp = P(cfg, 'ts', 200);
  const need = tsp + 10; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, 'rsi_pullback', need);
  const i = cs.length - 1;
  const s50 = smaAt(cs, i, tfp)!, s200 = smaAt(cs, i, tsp)!;
  const r = rsiSeries(cs); const cur = r[i], prev = r[i - 1];
  if (cur == null || prev == null) return HOLD_SHORT_HISTORY(cfg, cs, 'rsi_pullback', need);
  if (s50 > s200 && prev <= lv && cur > lv)
    return mkSignal(cfg, cs, 'BUY', `BUY — uptrend (SMA50 ${s50.toFixed(5)} > SMA200 ${s200.toFixed(5)}) and RSI recovered up through 40: pullback entry.`, 'rsi_pullback');
  if (s50 < s200 && prev >= (100 - lv) && cur < (100 - lv))
    return mkSignal(cfg, cs, 'SELL', `SELL — downtrend (SMA50 < SMA200) and RSI rolled down through 60: pullback short.`, 'rsi_pullback');
  return mkSignal(cfg, cs, 'HOLD', `HOLD — no qualifying pullback (trend ${s50 > s200 ? 'up' : 'down'}, RSI ${cur.toFixed(1)}).`, 'rsi_pullback');
}

function stratKeltner(cs: Candle[], cfg: BotConfig): Signal {
  const kp = P(cfg, 'p', 20), mult = P(cfg, 'mult', 2);
  const need = kp + 5; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, 'keltner_breakout', need);
  const e20 = emaSeries(cs, kp), atr = atrSeries(cs, 10); const i = cs.length - 1;
  if (e20[i] == null || atr[i] == null || e20[i - 1] == null || atr[i - 1] == null)
    return HOLD_SHORT_HISTORY(cfg, cs, 'keltner_breakout', need);
  const up = e20[i]! + mult * atr[i]!, dn = e20[i]! - mult * atr[i]!;
  const pup = e20[i - 1]! + mult * atr[i - 1]!, pdn = e20[i - 1]! - mult * atr[i - 1]!;
  const c = cs[i]!.close, pc = cs[i - 1]!.close;
  if (pc <= pup && c > up) return mkSignal(cfg, cs, 'BUY', `BUY — close broke above the Keltner channel (EMA20 + 2×ATR10) this candle.`, 'keltner_breakout');
  if (pc >= pdn && c < dn) return mkSignal(cfg, cs, 'SELL', `SELL — close broke below the Keltner channel (EMA20 − 2×ATR10) this candle.`, 'keltner_breakout');
  return mkSignal(cfg, cs, 'HOLD', `HOLD — price inside the Keltner channel.`, 'keltner_breakout');
}

function stratTripleEma(cs: Candle[], cfg: BotConfig): Signal {
  const fp = P(cfg, 'fast', 20), sp = P(cfg, 'slow', 50), fl = P(cfg, 'filt', 200);
  const need = Math.max(sp, fl) + 10; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, 'triple_ema', need);
  const e20 = emaSeries(cs, fp), e50 = emaSeries(cs, sp); const i = cs.length - 1;
  const s200 = smaAt(cs, i, fl)!;
  if (e20[i] == null || e50[i] == null || e20[i - 1] == null || e50[i - 1] == null)
    return HOLD_SHORT_HISTORY(cfg, cs, 'triple_ema', need);
  const c = cs[i]!.close;
  if (e20[i - 1]! <= e50[i - 1]! && e20[i]! > e50[i]! && c > s200)
    return mkSignal(cfg, cs, 'BUY', `BUY — EMA20/50 golden cross with price above SMA200 trend filter.`, 'triple_ema');
  if (e20[i - 1]! >= e50[i - 1]! && e20[i]! < e50[i]! && c < s200)
    return mkSignal(cfg, cs, 'SELL', `SELL — EMA20/50 death cross with price below SMA200 trend filter.`, 'triple_ema');
  return mkSignal(cfg, cs, 'HOLD', `HOLD — no EMA cross aligned with the SMA200 filter this candle.`, 'triple_ema');
}

/**
 * fvg — FAIR VALUE GAP, faithful build.
 *
 * Rebuilt 18 Aug 2026 from the backtest of the course-faithful engine. The
 * earlier version was a caricature: it entered on FIRST TOUCH, which the
 * method explicitly forbids, and it traded every hour of the day including
 * dead Asian chop. Measured at −0.250 per $1 risked.
 *
 * What the research run actually supported, and what is now enforced here:
 *   - KILLZONE ONLY. Outside London 07:00–10:00 / NY 13:00–16:00 UK, no trade.
 *     (New York scored +0.20 per $1 in testing; London −0.06. That inverts the
 *     usual claim, so both sessions are allowed and the difference is logged
 *     rather than hard-coded.)
 *   - DISPLACEMENT. The middle candle must carry a real move, not a random gap.
 *   - VIRGIN ZONE. A zone is consumed the moment price trades into it.
 *   - RETEST WITH REACTION, NEVER FIRST TOUCH. Price must have entered the zone
 *     on an earlier candle and then closed back out of it in the trend
 *     direction — the rejection is the trigger, not the touch.
 *   - MINIMUM RISK FLOOR. If the resulting stop is inside the noise floor
 *     (4 x planning spread) the setup is skipped rather than flattered.
 */
function stratFvg(cs: Candle[], cfg: BotConfig): Signal {
  const need = 60; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, 'fvg', need);
  const disp = P(cfg, 'disp', 1.0);
  const trendP = P(cfg, 'trend', 50);
  const sessions = String(cfg.sparams?.['kz'] ?? 'BOTH');
  const atr = atrSeries(cs, 14);
  const ema = emaSeries(cs, trendP);
  const i = cs.length - 1;
  const cur = cs[i]!;
  if (atr[i] == null || ema[i] == null || ema[i - 5] == null) return HOLD_SHORT_HISTORY(cfg, cs, 'fvg', need);

  const kz = killzone(cur.closeTime);
  // Above 1h a 3-hour session window cannot be assigned to a bar by one timestamp — see sessionApplies().
  const inSession = !sessionApplies(cfg.interval)
    || (kz !== null && (sessions === 'BOTH' || sessions === kz));
  if (!inSession) {
    return mkSignal(cfg, cs, 'HOLD',
      `HOLD — outside the killzones. It is ${new Date(cur.closeTime).toISOString().slice(11, 16)} UTC; this method only trades London 07:00–10:00 and New York 13:00–16:00 UK. Trading the dead hours is what made the old version lose.`, 'fvg');
  }

  const trendUp = ema[i]! > ema[i - 5]!;

  interface Gap { lo: number; hi: number; bull: boolean; born: number }
  const gaps: Gap[] = [];
  for (let k = 2; k < cs.length - 1; k++) {
    const a = atr[k]; if (a == null) continue;
    const body = Math.abs(cs[k - 1]!.close - cs[k - 1]!.open);
    if (body < disp * a) continue;
    if (cs[k - 2]!.high < cs[k]!.low) gaps.push({ lo: cs[k - 2]!.high, hi: cs[k]!.low, bull: true, born: k });
    else if (cs[k - 2]!.low > cs[k]!.high) gaps.push({ lo: cs[k]!.high, hi: cs[k - 2]!.low, bull: false, born: k });
  }

  // A zone is dead once price traded into it BEFORE the retest candle we are judging.
  let watching = 0;
  for (const g of gaps.reverse()) {
    if (g.bull !== trendUp) continue;
    let firstTouch = -1;
    for (let k = g.born + 1; k <= i; k++) {
      if (cs[k]!.low <= g.hi && cs[k]!.high >= g.lo) { firstTouch = k; break; }
    }
    if (firstTouch === -1) { watching++; continue; }   // untouched — still waiting
    if (firstTouch === i) { watching++; continue; }    // touching right now = FIRST TOUCH, forbidden
    if (i - firstTouch > 6) continue;                  // reaction window has passed

    // reaction confirmation: this candle closes back out of the zone, with the trend
    const rejectedUp = trendUp && cur.low <= g.hi && cur.close > g.hi;
    const rejectedDn = !trendUp && cur.high >= g.lo && cur.close < g.lo;
    const risk = trendUp ? cur.close - g.lo : g.hi - cur.close;
    const floor = 4 * 1.5 * (atr[i]! * 0.06);   // noise floor proxy: 4 x planning spread
    if ((rejectedUp || rejectedDn) && risk >= floor) {
      return mkSignal(cfg, cs, trendUp ? 'BUY' : 'SELL',
        `${trendUp ? 'BUY' : 'SELL'} — ${kz} killzone. Price tapped a virgin ${trendUp ? 'bullish' : 'bearish'} fair value gap ${g.lo.toFixed(5)}–${g.hi.toFixed(5)} ${i - firstTouch} candle(s) ago and has now closed back out of it in the trend direction. That rejection is the trigger — the method never enters on the touch itself.`, 'fvg');
    }
    if (rejectedUp || rejectedDn) {
      return mkSignal(cfg, cs, 'HOLD',
        `HOLD — a valid rejection formed at ${g.lo.toFixed(5)}–${g.hi.toFixed(5)}, but the stop it implies sits inside the noise floor. Skipping rather than taking a sub-noise stop.`, 'fvg');
    }
  }
  return mkSignal(cfg, cs, 'HOLD',
    `HOLD — ${kz} killzone, trend ${trendUp ? 'up' : 'down'}, ${watching} virgin gap(s) on watch. No confirmed rejection out of a zone this candle.`, 'fvg');
}

/**
 * fvg_cont — CONTINUATION entry. Added 19 Aug 2026 at Qasim's request, after the
 * EURUSD 1.1590→1.1660 breakaway rally that fvg (a RETEST strategy) correctly
 * sat out: the gaps it makes on the way up never get tapped, so a retest rule
 * can never board a runaway move. This is the opposite trade — enter WITH the
 * displacement the moment a fresh gap is born in the trend direction.
 *
 *   - a new FVG was completed by THIS candle (the 3rd of the pattern)
 *   - displacement: middle candle body >= disp x ATR14
 *   - trend filter: EMA(trendP) rising for longs, falling for shorts
 *   - momentum guard: this candle itself closes in the move's direction
 *
 * HONESTY NOTE: this is a brand-new, untested idea. It enters exactly where the
 * retest method refuses to — chasing strength — which is also what buying the
 * top of every failed breakout looks like. It gets no benefit of the doubt: it
 * ships flagged unvalidated, joins the hunt ladder, and must clear the same
 * pre-registered bar (≥+0.10R, n≥150, OOS) as everything else before anyone
 * believes a word it says.
 */
function stratFvgCont(cs: Candle[], cfg: BotConfig): Signal {
  const need = 60; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, 'fvg_cont', need);
  const disp = P(cfg, 'disp', 1.0);
  const trendP = P(cfg, 'trend', 50);
  const atr = atrSeries(cs, 14);
  const ema = emaSeries(cs, trendP);
  const i = cs.length - 1;
  const cur = cs[i]!;
  if (atr[i] == null || ema[i] == null || ema[i - 5] == null) return HOLD_SHORT_HISTORY(cfg, cs, 'fvg_cont', need);

  // Same session logic as fvg: filter only where a session window is definable.
  const kzC = killzone(cur.closeTime);
  const sessC = String(cfg.sparams?.['kz'] ?? 'BOTH');
  if (sessionApplies(cfg.interval) && (kzC === null || (sessC !== 'BOTH' && sessC !== kzC))) {
    return mkSignal(cfg, cs, 'HOLD', 'HOLD — outside the killzones (continuation entries obey the same session rule as retests on sub-hourly bars).', 'fvg_cont');
  }

  const trendUp = ema[i]! > ema[i - 5]!;
  const a = atr[i]!;
  const body = Math.abs(cs[i - 1]!.close - cs[i - 1]!.open);
  const displaced = body >= disp * a;

  // Did THIS candle complete a fresh gap? (c1 = i-2, c2 = i-1, c3 = i)
  const bullGap = cs[i - 2]!.high < cur.low;
  const bearGap = cs[i - 2]!.low > cur.high;

  if (displaced && bullGap && trendUp && cur.close > cur.open) {
    return mkSignal(cfg, cs, 'BUY',
      `BUY — continuation: displacement candle (body ${body.toFixed(5)} ≥ ${disp}×ATR) just completed a fresh bullish FVG ${cs[i - 2]!.high.toFixed(5)}–${cur.low.toFixed(5)} with the trend. Entering WITH the move, not waiting for a retest that a breakaway never gives.`, 'fvg_cont');
  }
  if (displaced && bearGap && !trendUp && cur.close < cur.open) {
    return mkSignal(cfg, cs, 'SELL',
      `SELL — continuation: displacement candle just completed a fresh bearish FVG ${cur.high.toFixed(5)}–${cs[i - 2]!.low.toFixed(5)} with the trend. Entering WITH the move.`, 'fvg_cont');
  }
  return mkSignal(cfg, cs, 'HOLD',
    `HOLD — no fresh displacement-born gap in the trend direction this candle (trend ${trendUp ? 'up' : 'down'}).`, 'fvg_cont');
}

/**
 * ict — THE COURSE METHOD, mechanised. This is a full sequence, not a pattern:
 *
 *   1. SWEEP     price wicks through a prior swing high/low (a liquidity pool)
 *                and closes back inside it. No sweep, no trade — the most
 *                repeated rule in the whole method.
 *   2. MSS/BOS   within `bosWindow` bars, a candle BODY closes beyond the most
 *                recent opposite swing, in the direction away from the sweep,
 *                carrying DISPLACEMENT (body >= disp x ATR14).
 *   3. RETRACE   price returns into the order block / gap left by that
 *                displacement leg. Entry fires on the retrace, never on the
 *                break itself.
 *
 * FVG is only step 3's zone. That is why this is a separate strategy: you can
 * have a gap with no sweep and no structure break, and it means nothing here.
 */
function stratIct(cs: Candle[], cfg: BotConfig): Signal {
  const need = 80; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, 'ict', need);
  const disp = P(cfg, 'disp', 1.0);
  const bosWindow = P(cfg, 'bos', 12);
  const lookback = P(cfg, 'look', 40);
  const atr = atrSeries(cs, 14);
  const i = cs.length - 1;
  const a = atr[i];
  if (a == null) return HOLD_SHORT_HISTORY(cfg, cs, 'ict', need);

  // Killzone gate — the course is explicit that entries live in the sessions.
  const kzIct = killzone(cs[i]!.closeTime);
  const sess = String(cfg.sparams?.['kz'] ?? 'BOTH');
  // Above 1h a 3-hour session window cannot be assigned to a bar by one timestamp — see sessionApplies().
  if (sessionApplies(cfg.interval) && (kzIct === null || (sess !== 'BOTH' && sess !== kzIct))) {
    return mkSignal(cfg, cs, 'HOLD',
      `HOLD — outside the killzones (London 07:00–10:00 / New York 13:00–16:00 UK). No entries in the dead hours.`, 'ict');
  }

  // 3-bar fractal swings, excluding the newest bar
  const sh: number[] = [], sl: number[] = [];
  for (let k = Math.max(1, i - lookback); k < i - 1; k++) {
    if (cs[k]!.high >= cs[k - 1]!.high && cs[k]!.high >= cs[k + 1]!.high) sh.push(k);
    if (cs[k]!.low <= cs[k - 1]!.low && cs[k]!.low <= cs[k + 1]!.low) sl.push(k);
  }
  if (!sh.length || !sl.length) return mkSignal(cfg, cs, 'HOLD', 'HOLD — not enough market structure yet to identify a liquidity pool.', 'ict');

  // step 1: find the most recent sweep within the window
  let sweep: { idx: number; dir: 1 | -1; level: number } | null = null;
  for (let k = i - 1; k >= Math.max(1, i - bosWindow - 6); k--) {
    const lows = sl.filter((x) => x < k - 1);
    const highs = sh.filter((x) => x < k - 1);
    const pl = lows.length ? cs[lows[lows.length - 1]!]!.low : null;
    const ph = highs.length ? cs[highs[highs.length - 1]!]!.high : null;
    if (pl != null && cs[k]!.low < pl && cs[k]!.close > pl) { sweep = { idx: k, dir: 1, level: pl }; break; }
    if (ph != null && cs[k]!.high > ph && cs[k]!.close < ph) { sweep = { idx: k, dir: -1, level: ph }; break; }
  }
  if (!sweep) return mkSignal(cfg, cs, 'HOLD', 'HOLD — no liquidity sweep in the recent window. The course rule is absolute: no sweep, no trade.', 'ict');

  // step 2: market structure shift with displacement, away from the sweep
  let bos: { idx: number; lo: number; hi: number } | null = null;
  for (let j = sweep.idx + 1; j <= i; j++) {
    const body = Math.abs(cs[j]!.close - cs[j]!.open);
    const aj = atr[j]; if (aj == null || body < disp * aj) continue;
    if (sweep.dir === 1) {
      const hs = sh.filter((x) => x < j);
      const lvl = hs.length ? cs[hs[hs.length - 1]!]!.high : null;
      if (lvl != null && cs[j]!.close > lvl && j >= 2 && cs[j - 2]!.high < cs[j]!.low) { bos = { idx: j, lo: cs[j - 2]!.high, hi: cs[j]!.low }; break; }
    } else {
      const ls = sl.filter((x) => x < j);
      const lvl = ls.length ? cs[ls[ls.length - 1]!]!.low : null;
      if (lvl != null && cs[j]!.close < lvl && j >= 2 && cs[j - 2]!.low > cs[j]!.high) { bos = { idx: j, lo: cs[j]!.high, hi: cs[j - 2]!.low }; break; }
    }
  }
  if (!bos) {
    return mkSignal(cfg, cs, 'HOLD',
      `HOLD — a ${sweep.dir === 1 ? 'low' : 'high'} at ${sweep.level.toFixed(5)} was swept ${i - sweep.idx} bars ago, but structure has not shifted with displacement yet. Waiting for the break, not guessing it.`, 'ict');
  }

  // step 3: entry only on the retrace into the displacement zone
  const cur = cs[i]!;
  const touching = cur.low <= bos.hi && cur.high >= bos.lo;
  if (!touching) {
    return mkSignal(cfg, cs, 'HOLD',
      `HOLD — sweep and structure shift both confirmed ${sweep.dir === 1 ? 'bullish' : 'bearish'}, zone ${bos.lo.toFixed(5)}–${bos.hi.toFixed(5)}. Price has not retraced into it. The method enters on the retrace, never on the break.`, 'ict');
  }
  if (bos.idx === i) {
    return mkSignal(cfg, cs, 'HOLD', 'HOLD — the displacement candle is the current candle; the retrace has not happened yet.', 'ict');
  }
  return mkSignal(cfg, cs, sweep.dir === 1 ? 'BUY' : 'SELL',
    `${sweep.dir === 1 ? 'BUY' : 'SELL'} — full sequence complete: liquidity ${sweep.dir === 1 ? 'low' : 'high'} ${sweep.level.toFixed(5)} was swept ${i - sweep.idx} bars ago, structure then shifted ${sweep.dir === 1 ? 'up' : 'down'} with displacement, and price has now retraced into the resulting zone ${bos.lo.toFixed(5)}–${bos.hi.toFixed(5)}.`, 'ict');
}

// ---------- dispatcher ----------

function P(cfg: BotConfig, key: string, dflt: number): number {
  const v = cfg.sparams?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}
function PB(cfg: BotConfig, key: string, dflt: boolean): boolean {
  const v = cfg.sparams?.[key];
  return typeof v === 'boolean' ? v : dflt;
}


/* ═══════════════════════════════════════════════════════════════════════════
   ABO USD ASIA SWEEP  —  added 21 Aug 2026, Qasim's own strategy
   ═══════════════════════════════════════════════════════════════════════════

   THE IDEA. In the last hours of New York, price carves out a high and a low.
   Overnight, Asian liquidity is thin, and price often pokes just beyond one of
   those levels to trigger the stops resting there — then reverses. The trade is
   to take the reversal the moment the level is swept.

   THE RULES, exactly as specified:
     1. NY WINDOW  20:00-23:00 broker time (GMT+2) = 18:00-21:00 UTC.
        Mark the highest high and lowest low of that window: NY_HIGH, NY_LOW.
     2. ASIA WINDOW 00:00-07:00 broker time = 22:00-05:00 UTC (crosses midnight).
        Watch every M15 bar for a wick beyond either level by >= SWEEP points.
     3. ENTRY on that same candle. Wick above NY_HIGH -> SELL. Below NY_LOW -> BUY.
     4. STOP beyond the sweep extreme, plus a BUFFER.
     5. TARGET the opposite NY level. If that is nearer than MIN_RR allows, fall
        back to a 3:1 target instead of taking a bad ratio.
     6. One trade per Asia session, maximum.

   POINTS. On gold, 1 point = $0.10 (Qasim's call, 21 Aug). So the default
   3-point sweep is $0.30 and the 15-point buffer is $1.50. For any non-gold
   instrument the same "point" is scaled off the quote's own precision, so the
   rule means the same thing on EUR/USD as it does on XAU/USD.

   WHY THE SWEEP MUST EXCEED BY A THRESHOLD. A wick that merely touches the level
   is not a sweep — it is the level doing its job. The threshold is what
   separates "price took the liquidity" from "price arrived".

   HONEST NOTE. This has NOT been validated on this account. It is a rule set
   from the internet, implemented faithfully so it can be MEASURED. Treat every
   signal as unproven until the forward record says otherwise.
   ═══════════════════════════════════════════════════════════════════════════ */

/** Broker time is GMT+2, so broker hour H is UTC hour H-2. */
const NY_START_UTC = 18, NY_END_UTC = 21;      // 20:00-23:00 broker
const ASIA_START_UTC = 22, ASIA_END_UTC = 5;   // 00:00-07:00 broker, crosses midnight

/** One "point" in price terms for this instrument. Gold: $0.10. */
function pointSize(symbol: string): number {
  const s = symbol.toUpperCase();
  if (s.includes('XAU') || s.includes('GC=')) return 0.1;      // gold
  if (s.includes('XAG') || s.includes('SI=')) return 0.01;     // silver
  if (s.includes('JPY')) return 0.01;                          // JPY pairs
  if (s.includes('^') || s.includes('US30') || s.includes('NAS') || s.includes('SPX')) return 1;
  if (s.includes('CL=') || s.includes('BZ=') || s.includes('WTI') || s.includes('BCO')) return 0.01;
  return 0.0001;                                               // FX majors
}

const inNyWindow = (h: number): boolean => h >= NY_START_UTC && h < NY_END_UTC;
const inAsiaWindow = (h: number): boolean => h >= ASIA_START_UTC || h < ASIA_END_UTC;

/**
 * The Asia session that the bar at time `ms` belongs to, as a YYYY-MM-DD key.
 * A session that starts at 22:00 UTC on the 4th and ends 05:00 on the 5th is ONE
 * session; keying on the calendar date alone would split it in half and allow
 * two trades where the rules permit one.
 */
function asiaSessionKey(ms: number): string {
  const d = new Date(ms);
  const h = d.getUTCHours();
  // Bars from 00:00-05:00 UTC belong to the session that opened the previous evening.
  const anchor = h < ASIA_END_UTC ? new Date(ms - 86400000) : d;
  return anchor.toISOString().slice(0, 10);
}


/** PR-0013 — NR7 volatility-contraction breakout (Crabel 1990; clustering per
 *  Engle 1982). FIRST MECHANISM STRATEGY in the bot (24 Aug 2026): the setup is
 *  a fact about volatility (narrowest range of the last N bars), not an
 *  indicator level. Compression predicts expansion; direction is taken from
 *  which side of the compressed bar breaks first. Preregistered in the research
 *  ledger as PR-0013 with pass criteria; results must be logged there.
 *  Params: n = contraction lookback (bar must be narrowest of last n),
 *          buf = breakout buffer as a fraction of the NR bar's range. */
export function stratNr7(cs: Candle[], cfg: BotConfig): Signal {
  const name = 'nr7';
  const n = Math.max(3, Math.round(P(cfg, 'n', 7)));
  const buf = P(cfg, 'buf', 0.1);
  const need = n + 3;
  if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, name, need);

  const i = cs.length - 1;              // current (deciding) bar
  const setup = cs[i - 1]!;             // the bar that must be the narrowest
  const setupRange = setup.high - setup.low;
  if (!(setupRange > 0)) return mkSignal(cfg, cs, 'HOLD', 'HOLD — setup bar has zero range (dead session).', name);

  let narrowest = true;
  for (let k = i - n; k < i - 1; k++) {
    const r = cs[k]!.high - cs[k]!.low;
    if (r > 0 && r <= setupRange) { narrowest = false; break; }
  }
  if (!narrowest) {
    return mkSignal(cfg, cs, 'HOLD',
      `HOLD — no compression: the previous bar is not the narrowest of the last ${n}. NR${n} trades the coil, not the noise.`, name);
  }

  const up = setup.high + setupRange * buf;
  const dn = setup.low - setupRange * buf;
  const cur = cs[i]!;
  if (cur.close > up) {
    return mkSignal(cfg, cs, 'BUY',
      `BUY — NR${n} breakout: previous bar was the narrowest of ${n} (range ${setupRange.toFixed(5)}), and this bar closed above its high${buf ? ` + ${(buf * 100).toFixed(0)}% buffer` : ''}. Compression resolves upward; whoever sold the quiet range is now the fuel.`, name);
  }
  if (cur.close < dn) {
    return mkSignal(cfg, cs, 'SELL',
      `SELL — NR${n} breakdown: previous bar was the narrowest of ${n} (range ${setupRange.toFixed(5)}), and this bar closed below its low${buf ? ` - ${(buf * 100).toFixed(0)}% buffer` : ''}. Compression resolves downward.`, name);
  }
  return mkSignal(cfg, cs, 'HOLD',
    `HOLD — NR${n} coil is set (previous bar narrowest of ${n}) but price has not broken either side yet. Waiting for the spring.`, name);
}


/* ════════════ MECHANISM STRATEGIES — added 25 Aug 2026 ════════════
 * Six preregistered, published, counterparty-backed strategies (research
 * ledger PR-0024, PR-0010, PR-0012, PR-0015, PR-0004, PR-0025). Unlike the
 * indicator family, each names WHO loses. All are signal-only here — the
 * generic bracket/risk layer sizes and exits like every other strategy.
 * London times via ukOffset() (DST-correct). */

function lonHM(ms: number): number {
  const d = new Date(ms + ukOffset(ms) * 3600000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}
function lonDateStr(ms: number): string {
  return new Date(ms + ukOffset(ms) * 3600000).toISOString().slice(0, 10);
}
let FOMC_CACHE: Set<string> | null = null;
function fomcDates(): Set<string> {
  if (FOMC_CACHE) return FOMC_CACHE;
  try {
    const txt = require('fs').readFileSync(require('path').join(__dirname, '..', 'data', 'fomc_dates.txt'), 'utf8');
    FOMC_CACHE = new Set(txt.split('\n').map((l: string) => l.trim()).filter(Boolean));
  } catch { FOMC_CACHE = new Set(); }
  return FOMC_CACHE;
}

/** PR-0024 · Evans (2018 JBF): fade the 15:45→16:00 pre-fix move just after the
 *  4pm London fix. Loser: fill-at-fix flow benchmarked to the fix itself. */
export function stratFixReversal(cs: Candle[], cfg: BotConfig): Signal {
  const name = 'fix_reversal';
  if (!['15m', '30m'].includes(cfg.interval))
    return mkSignal(cfg, cs, 'HOLD', 'HOLD — fix reversal needs a 15m/30m chart; the whole event lives in minutes around 16:00 London.', name);
  if (cs.length < 5) return HOLD_SHORT_HISTORY(cfg, cs, name, 5);
  const thresh = P(cfg, 'thresh', 4) * pointSize(cfg.symbol) * (cfg.symbol.includes('JPY') ? 100 : 1);
  const cur = cs[cs.length - 1]!, prev = cs[cs.length - 2]!;
  const hm = lonHM(cur.closeTime);
  if (hm < 16 * 60 || hm > 16 * 60 + Number(P(cfg, 'window_min', 15)))
    return mkSignal(cfg, cs, 'HOLD', `HOLD — outside the fix window. This trades one moment a day: the bar closing at 16:00 London (now ${Math.floor(hm/60)}:${String(hm%60).padStart(2,'0')} London).`, name);
  const move = cur.close - prev.close;
  if (Math.abs(move) < thresh)
    return mkSignal(cfg, cs, 'HOLD', `HOLD — pre-fix move ${(move/pointSize(cfg.symbol)).toFixed(1)} pts is under the ${P(cfg,'thresh',4)}-pip threshold; no fix pressure to fade.`, name);
  const dir = move > 0 ? 'SELL' : 'BUY';
  return mkSignal(cfg, cs, dir,
    `${dir} — WMR fix reversal (Evans 2018): price was pushed ${move > 0 ? 'up' : 'down'} into the 16:00 London fix by fill-at-fix order flow; that pressure reverses after the print. Fading the ${(Math.abs(move)/pointSize(cfg.symbol)).toFixed(1)}-pt pre-fix move.`, name);
}

/** PR-0010 · Osler (2003/2005): stops cluster just beyond round numbers; a close
 *  through the level rides the cascade. Loser: whoever anchored a stop at .00. */
export function stratRoundNumber(cs: Candle[], cfg: BotConfig): Signal {
  const name = 'round_number';
  if (!['15m', '30m', '1h'].includes(cfg.interval))
    return mkSignal(cfg, cs, 'HOLD', 'HOLD — round-number cascades are an intraday order-book event; use 15m-1h.', name);
  const need = 30; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, name, need);
  const p = pointSize(cfg.symbol);
  const lvlStep = (cfg.symbol.includes('JPY') ? 100 : 100) * p * (cfg.symbol.includes('JPY') ? 1 : 1) * (P(cfg, 'levels50', 0) ? 0.5 : 1) * (cfg.symbol.includes('JPY') ? 1 : 100 / 100);
  const step = (P(cfg, 'levels50', 0) ? 50 : 100) * p * (cfg.symbol.includes('JPY') ? 100 : 1);
  const buf = P(cfg, 'buffer', 5) * p * (cfg.symbol.includes('JPY') ? 100 : 1);
  const cur = cs[cs.length - 1]!;
  const lvl = Math.round(cur.close / step) * step;
  const barsBack = Math.min(cs.length - 1, cfg.interval === '1h' ? 24 : cfg.interval === '30m' ? 48 : 96);
  const win = cs.slice(-barsBack - 1, -1);
  const touchedBelow = win.some((b) => b.low <= lvl - buf);
  const touchedAbove = win.some((b) => b.high >= lvl + buf);
  if (cur.close >= lvl + buf && touchedBelow)
    return mkSignal(cfg, cs, 'BUY', `BUY — round-number cascade (Osler): closed ${((cur.close-lvl)/p).toFixed(0)} pts above the ${lvl.toFixed(cfg.symbol.includes('JPY')?2:4)} level after trading below it in the last 24h. Stops clustered beyond the level are now market orders in our direction.`, name);
  if (cur.close <= lvl - buf && touchedAbove)
    return mkSignal(cfg, cs, 'SELL', `SELL — round-number cascade (Osler): closed below ${lvl.toFixed(cfg.symbol.includes('JPY')?2:4)} after trading above it; the stop cluster fires downward.`, name);
  return mkSignal(cfg, cs, 'HOLD', `HOLD — no fresh break of the ${lvl.toFixed(cfg.symbol.includes('JPY')?2:4)} round level (need a close ${P(cfg,'buffer',5)} pips beyond it with the opposite side touched in 24h).`, name);
}

/** PR-0012 · Crabel/Breedon-Ranaldo: break of the Asian range after London open.
 *  Loser: the range-fader who worked for 7 quiet hours and meets the open. */
export function stratLondonOrb(cs: Candle[], cfg: BotConfig): Signal {
  const name = 'london_orb';
  if (!['15m', '30m', '1h'].includes(cfg.interval))
    return mkSignal(cfg, cs, 'HOLD', 'HOLD — the opening-range break is an intraday event; use 15m-1h.', name);
  const need = 40; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, name, need);
  const cur = cs[cs.length - 1]!;
  const hm = lonHM(cur.closeTime);
  if (hm < 7 * 60 || hm >= 10 * 60)
    return mkSignal(cfg, cs, 'HOLD', `HOLD — entries only 07:00-10:00 London (now ${Math.floor(hm/60)}:${String(hm%60).padStart(2,'0')}). Before 07:00 the range is still forming; after 10:00 the edge is spent.`, name);
  let hi = -Infinity, lo = Infinity, n = 0;
  const today = lonDateStr(cur.closeTime);
  for (const b of cs) {
    if (lonDateStr(b.closeTime) !== today) continue;
    const h = lonHM(b.closeTime);
    if (h < 7 * 60) { hi = Math.max(hi, b.high); lo = Math.min(lo, b.low); n++; }
  }
  if (n < 4 || !isFinite(hi))
    return mkSignal(cfg, cs, 'HOLD', `HOLD — cannot read today's Asian range (only ${n} bars before 07:00 London).`, name);
  const p = pointSize(cfg.symbol) * (cfg.symbol.includes('JPY') ? 100 : 1);
  const buf = P(cfg, 'buffer', 2) * p;
  if (cur.close > hi + buf)
    return mkSignal(cfg, cs, 'BUY', `BUY — London ORB: closed above the Asian range high ${hi.toFixed(5)} + buffer. Overnight shorts' stops sit above that line; London liquidity runs them.`, name);
  if (cur.close < lo - buf)
    return mkSignal(cfg, cs, 'SELL', `SELL — London ORB: closed below the Asian range low ${lo.toFixed(5)} - buffer; overnight longs are the fuel.`, name);
  return mkSignal(cfg, cs, 'HOLD', `HOLD — inside the Asian range (${lo.toFixed(5)}-${hi.toFixed(5)}); a break either side is the trade.`, name);
}

/** PR-0015 · Breedon-Ranaldo: a currency drifts DOWN in its own trading hours
 *  (locals are net FX buyers at their desks). Loser: office-hours corporate flow. */
export function stratSessionBias(cs: Candle[], cfg: BotConfig): Signal {
  const name = 'session_bias';
  if (!['15m', '30m', '1h'].includes(cfg.interval))
    return mkSignal(cfg, cs, 'HOLD', 'HOLD — session bias is a within-day effect; use 15m-1h.', name);
  if (cs.length < 5) return HOLD_SHORT_HISTORY(cfg, cs, name, 5);
  const cur = cs[cs.length - 1]!;
  const hm = lonHM(cur.closeTime);
  // home-session windows (London clock): which side of the pair is "at work"?
  const s = cfg.symbol.toUpperCase();
  let dir: 'BUY' | 'SELL' | null = null; let why = '';
  const inWin = (a: number, b: number) => hm >= a * 60 && hm < b * 60;
  if (s.startsWith('EURUSD') && inWin(7, 11)) { dir = 'SELL'; why = 'EUR desks are buying foreign currency in Frankfurt hours'; }
  else if (s.startsWith('GBPUSD') && inWin(8, 12)) { dir = 'SELL'; why = 'UK corporates buy FX in London morning'; }
  else if (s.startsWith('USDJPY') && inWin(0, 6)) { dir = 'BUY'; why = 'Tokyo desks sell JPY for foreign assets in Tokyo hours'; }
  else if (s.startsWith('AUDUSD') && (hm >= 22 * 60 || hm < 4 * 60)) { dir = 'SELL'; why = 'Sydney-hours AUD selling pressure'; }
  if (!dir)
    return mkSignal(cfg, cs, 'HOLD', 'HOLD — outside this pair\'s home-session window; the documented pressure only exists while its own desks are at work.', name);
  return mkSignal(cfg, cs, dir, `${dir} — session bias (Breedon-Ranaldo 2013): ${why}; the home currency systematically drifts down in its own office hours.`, name);
}

/** PR-0004 · Gao et al. (2018): the first London hour's direction repeats in the
 *  late session. Loser: end-of-day rebalancers forced to chase. */
export function stratTsmomIntra(cs: Candle[], cfg: BotConfig): Signal {
  const name = 'tsmom_intra';
  if (!['15m', '30m', '1h'].includes(cfg.interval))
    return mkSignal(cfg, cs, 'HOLD', 'HOLD — intraday momentum needs an intraday chart (15m-1h).', name);
  const need = 30; if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, name, need);
  const cur = cs[cs.length - 1]!;
  const hm = lonHM(cur.closeTime);
  if (hm < 15 * 60 || hm >= 16 * 60)
    return mkSignal(cfg, cs, 'HOLD', `HOLD — entry window is 15:00-16:00 London only (now ${Math.floor(hm/60)}:${String(hm%60).padStart(2,'0')}); the paper's edge is early-session direction carrying the LATE session.`, name);
  const today = lonDateStr(cur.closeTime);
  let openPx: number | null = null, hourPx: number | null = null;
  for (const b of cs) {
    if (lonDateStr(b.closeTime) !== today) continue;
    const h = lonHM(b.closeTime);
    if (h <= 7 * 60 + 5 && openPx === null) openPx = b.open;
    if (h >= 8 * 60 && hourPx === null) hourPx = b.close;
  }
  if (openPx === null || hourPx === null)
    return mkSignal(cfg, cs, 'HOLD', 'HOLD — cannot measure the 07:00-08:00 London opening hour from this history.', name);
  const move = hourPx - openPx;
  if (move === 0) return mkSignal(cfg, cs, 'HOLD', 'HOLD — flat opening hour, no signal.', name);
  const dir = move > 0 ? 'BUY' : 'SELL';
  return mkSignal(cfg, cs, dir, `${dir} — intraday TSMOM (Gao et al. 2018): the 07:00-08:00 London hour moved ${move > 0 ? 'up' : 'down'}; late-session rebalancing flow tends to repeat the early direction into the NY close.`, name);
}

/** PR-0025 · Mueller et al. (2017 JF): the dollar underperforms on scheduled
 *  FOMC decision days. Loser: constrained intermediaries paying the uncertainty premium. */
export function stratFomcDollar(cs: Candle[], cfg: BotConfig): Signal {
  const name = 'fomc_dollar';
  if (cs.length < 3) return HOLD_SHORT_HISTORY(cfg, cs, name, 3);
  const cur = cs[cs.length - 1]!;
  const today = lonDateStr(cur.closeTime);
  if (!fomcDates().has(today))
    return mkSignal(cfg, cs, 'HOLD', 'HOLD — not a scheduled FOMC decision day (8 per year; calendar in data/fomc_dates.txt). This strategy only exists on those days.', name);
  const hm = lonHM(cur.closeTime);
  if (hm >= 19 * 60)
    return mkSignal(cfg, cs, 'HOLD', 'HOLD — FOMC statement (19:00 London) is out; the pre-announcement premium is spent.', name);
  const s = cfg.symbol.toUpperCase();
  const usdIsBase = s.startsWith('USD');
  const dir = usdIsBase ? 'SELL' : 'BUY';
  return mkSignal(cfg, cs, dir, `${dir} — FOMC-day dollar premium (Mueller et al. 2017): scheduled decision day; short-USD positions earn the monetary-policy uncertainty premium into the 19:00 London statement.`, name);
}


/** PR-0001 · Moskowitz-Ooi-Pedersen (2012 JFE): 12-month time-series momentum.
 *  Sign of the trailing N-month return sets the position; monthly rhythm on D1.
 *  Loser: schedule-driven hedgers and "it's gone too far" contrarians.
 *  Honesty note: the FX sleeve has decayed since ~2010 — in the bot so the
 *  hunt can judge it, not because we expect much. */
export function stratTsmom12m(cs: Candle[], cfg: BotConfig): Signal {
  const name = 'tsmom_12m';
  if (cfg.interval !== '1d')
    return mkSignal(cfg, cs, 'HOLD', 'HOLD — time-series momentum is a monthly-rhythm strategy; it only reads daily charts.', name);
  const months = Math.max(1, Math.round(P(cfg, 'lookback_m', 12)));
  const need = months * 21 + 2;
  if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, name, need);
  const cur = cs[cs.length - 1]!;
  const past = cs[cs.length - 1 - months * 21]!;
  const ret = cur.close / past.close - 1;
  if (ret === 0) return mkSignal(cfg, cs, 'HOLD', 'HOLD — flat trailing return, no trend to follow.', name);
  const dir = ret > 0 ? 'BUY' : 'SELL';
  return mkSignal(cfg, cs, dir,
    `${dir} — time-series momentum (MOP 2012): trailing ${months}-month return is ${(ret*100).toFixed(1)}%; under-reaction to slow macro news says the drift continues. (Known-decayed edge — the hunt gates decide if it still pays.)`, name);
}

export function stratAsiaSweep(cs: Candle[], cfg: BotConfig): Signal {
  const name = 'asia_sweep';
  const need = 100;
  if (cs.length < need) return HOLD_SHORT_HISTORY(cfg, cs, name, need);

  const pt = pointSize(cfg.symbol);
  const sweepPts = P(cfg, 'sweep', 3);        // how far beyond the level counts
  const bufferPts = P(cfg, 'buffer', 15);     // stop buffer beyond the sweep extreme
  const fallbackRR = P(cfg, 'frr', 3);        // used when the opposite level is too close
  const sweepDist = sweepPts * pt;
  const buffer = bufferPts * pt;

  const i = cs.length - 1;
  const cur = cs[i]!;
  const hour = new Date(cur.closeTime).getUTCHours();

  if (!inAsiaWindow(hour)) {
    return mkSignal(cfg, cs, 'HOLD',
      `HOLD — Asia Sweep only trades the Asia session (22:00-05:00 UTC / midnight-7am broker). It is ${String(hour).padStart(2, '0')}:00 UTC.`, name);
  }

  // ── 1. the levels: the NY window that came BEFORE this Asia session ───────
  const sessionKey = asiaSessionKey(cur.closeTime);
  const nyDayStart = Date.parse(`${sessionKey}T${String(NY_START_UTC).padStart(2, '0')}:00:00Z`);
  const nyDayEnd = Date.parse(`${sessionKey}T${String(NY_END_UTC).padStart(2, '0')}:00:00Z`);

  let nyHigh = -Infinity, nyLow = Infinity, nyBars = 0;
  for (const c of cs) {
    if (c.closeTime > nyDayStart && c.closeTime <= nyDayEnd) {
      if (c.high > nyHigh) nyHigh = c.high;
      if (c.low < nyLow) nyLow = c.low;
      nyBars++;
    }
  }
  if (nyBars < 4 || !Number.isFinite(nyHigh) || !Number.isFinite(nyLow)) {
    return mkSignal(cfg, cs, 'HOLD',
      `HOLD — could not read the New York window (${NY_START_UTC}:00-${NY_END_UTC}:00 UTC) for ${sessionKey}: only ${nyBars} bars. No levels, no trade.`, name);
  }

  // ── 2. one trade per Asia session ─────────────────────────────────────────
  // If an earlier bar in THIS session already swept, the session is spent.
  for (let k = i - 1; k >= 0; k--) {
    const c = cs[k]!;
    if (c.closeTime <= nyDayEnd) break;                       // reached the NY window, stop looking
    if (asiaSessionKey(c.closeTime) !== sessionKey) break;
    const sweptHigh = c.high > nyHigh + sweepDist;
    const sweptLow = c.low < nyLow - sweepDist;
    if (sweptHigh || sweptLow) {
      return mkSignal(cfg, cs, 'HOLD',
        `HOLD — this Asia session already swept its level at ${new Date(c.closeTime).toISOString().slice(11, 16)} UTC. The method allows one trade per session.`, name);
    }
  }

  // ── 3. is THIS candle the sweep? ──────────────────────────────────────────
  const tookHigh = cur.high > nyHigh + sweepDist;
  const tookLow = cur.low < nyLow - sweepDist;
  if (!tookHigh && !tookLow) {
    const dHigh = ((nyHigh + sweepDist) - cur.high) / pt;
    const dLow = (cur.low - (nyLow - sweepDist)) / pt;
    return mkSignal(cfg, cs, 'HOLD',
      `HOLD — no sweep yet. NY high ${nyHigh.toFixed(2)} (${dHigh.toFixed(0)} pts above price), NY low ${nyLow.toFixed(2)} (${dLow.toFixed(0)} pts below). A wick must exceed a level by ${sweepPts} points to count.`, name);
  }
  if (tookHigh && tookLow) {
    return mkSignal(cfg, cs, 'HOLD',
      `HOLD — this candle swept BOTH levels (${nyLow.toFixed(2)} and ${nyHigh.toFixed(2)}). That is a violent range expansion, not a liquidity sweep, and the method has no direction for it.`, name);
  }

  // ── 4. the trade ──────────────────────────────────────────────────────────
  const side: Action = tookHigh ? 'SELL' : 'BUY';
  const swept = tookHigh ? nyHigh : nyLow;
  const extreme = tookHigh ? cur.high : cur.low;
  const oppositeLevel = tookHigh ? nyLow : nyHigh;
  const entry = cur.close;
  const stop = tookHigh ? extreme + buffer : extreme - buffer;
  const risk = Math.abs(entry - stop);

  if (!(risk > 0)) {
    return mkSignal(cfg, cs, 'HOLD', `HOLD — the sweep left no usable stop distance.`, name);
  }
  const rrToOpposite = Math.abs(oppositeLevel - entry) / risk;
  // The house floor is 2:1 (broker.MIN_RR). Not imported: strategies.ts is a
  // pure signal module and must not pull in the order-placement path.
  const usingFallback = rrToOpposite < 2.0;
  const target = usingFallback
    ? entry + (side === 'BUY' ? 1 : -1) * fallbackRR * risk
    : oppositeLevel;

  const dir = side === 'BUY' ? 'below' : 'above';
  return mkSignal(cfg, cs, side,
    `${side} — Asia sweep. Price wicked ${dir} the New York ${tookHigh ? 'high' : 'low'} of ${swept.toFixed(2)} ` +
    `(reached ${extreme.toFixed(2)}, ${(Math.abs(extreme - swept) / pt).toFixed(0)} points beyond) and this is the sweep candle. ` +
    `Stop ${stop.toFixed(2)} — ${bufferPts} points past the extreme. ` +
    (usingFallback
      ? `The opposite level (${oppositeLevel.toFixed(2)}) is only ${rrToOpposite.toFixed(2)}:1 away, too close, so the target falls back to ${fallbackRR}:1 at ${target.toFixed(2)}.`
      : `Target is the opposite New York level ${target.toFixed(2)} — ${rrToOpposite.toFixed(1)}:1.`),
    name);
}

export function runStrategy(name: StrategyName, cs: Candle[], cfg: BotConfig): Signal {
  switch (name) {
    // ma_crossover predates the sparams system and reads cfg.fastPeriod /
    // cfg.slowPeriod directly. Without this bridge the optimiser's `fast` and
    // `slow` ladders were silently ignored and all 36 of its combinations
    // returned byte-identical results. Found 19 Aug 2026 by spotting three
    // duplicate rows in a hunt report.
    case 'ma_crossover': {
      const bridged: BotConfig = {
        ...cfg,
        fastPeriod: P(cfg, 'fast', cfg.fastPeriod),
        slowPeriod: P(cfg, 'slow', cfg.slowPeriod),
      };
      const s = maCrossover(cs, bridged);
      return { ...s, strategy: 'ma_crossover' };
    }
    case 'asia_sweep': return stratAsiaSweep(cs, cfg);
    case 'nr7': return stratNr7(cs, cfg);
    case 'fix_reversal': return stratFixReversal(cs, cfg);
    case 'round_number': return stratRoundNumber(cs, cfg);
    case 'london_orb': return stratLondonOrb(cs, cfg);
    case 'session_bias': return stratSessionBias(cs, cfg);
    case 'tsmom_intra': return stratTsmomIntra(cs, cfg);
    case 'fomc_dollar': return stratFomcDollar(cs, cfg);
    case 'tsmom_12m': return stratTsmom12m(cs, cfg);
    case 'rsi': return stratRsi(cs, cfg);
    case 'bollinger': return stratBollinger(cs, cfg);
    case 'macd': return stratMacd(cs, cfg);
    case 'ema_cross': return stratEmaCross(cs, cfg);
    case 'supertrend': return stratSupertrend(cs, cfg);
    case 'donchian': return stratDonchian(cs, cfg);
    case 'rsi_pullback': return stratRsiPullback(cs, cfg);
    case 'keltner_breakout': return stratKeltner(cs, cfg);
    case 'triple_ema': return stratTripleEma(cs, cfg);
    case 'fvg': return stratFvg(cs, cfg);
    case 'ict': return stratIct(cs, cfg);
    case 'fvg_cont': return stratFvgCont(cs, cfg);
  }
}
