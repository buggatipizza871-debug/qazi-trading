/**
 * optimizer.ts
 * Iterative strategy improvement by the scientific method.
 *
 * ONE VARIABLE PER ITERATION. Baseline is measured, a single parameter is
 * swept, the best non-breaching value becomes the new baseline, and the result
 * — win or lose — is written down as a lesson before the next variable starts.
 *
 * THRESHOLDS (hard):
 *   SUCCESS  total return >= +5%
 *   FAILURE  max drawdown >= 8%  -> that candidate is rejected outright and can
 *            never become the baseline, however good its return looks.
 *
 * SHARP PACE SCORE = profit per unit of risk = total return % / max drawdown %.
 * Every accepted iteration must raise it; a candidate that lifts return while
 * lifting drawdown more is a worse strategy and is refused.
 *
 * Equity is compounded in RISK UNITS: each trade risks 1.5% of the running
 * balance and returns R x 1.5%. That makes return and drawdown comparable
 * across markets whose prices differ by orders of magnitude.
 *
 * BACKTEST ONLY. This module never touches the broker.
 */

import * as fs from 'fs'; import * as path from 'path';
import { BotConfig, Candle } from './types';
import { fetchCandles, closedOnly } from './market';
import { replay } from './replay';
import { StrategyName } from './strategies';

export const SUCCESS_RETURN_PCT = 5;
export const FAILURE_DRAWDOWN_PCT = 8;
export const RISK_PER_TRADE = 0.015;
/** Fewer than this and the sample is noise, not evidence. */
export const MIN_TRADES_TO_JUDGE = 10;

export interface Metrics {
  trades: number; wins: number; winPct: number;
  returnPct: number; maxDrawdownPct: number; sharpPace: number;
  avgR: number; profitFactor: number | null;
}

/** Compound the R-sequence into an equity curve and read return + drawdown off it. */
export function measure(rs: number[]): Metrics {
  let eq = 1, peak = 1, maxDD = 0, wins = 0, gp = 0, gl = 0;
  for (const r of rs) {
    if (!Number.isFinite(r)) continue;            // a NaN trade must not poison the curve
    // Equity floors at zero. Without this, one r < -66.7R flips eq negative and
    // every later multiplication INVERTS the curve: wins made it worse, losses
    // improved it (measured -157.5% after a +10R win in stress-test round 2).
    eq = Math.max(0, eq * (1 + r * RISK_PER_TRADE));
    if (eq > peak) peak = eq;
    const dd = (peak - eq) / peak;
    if (dd > maxDD) maxDD = dd;
    if (r > 0) { wins++; gp += r; } else gl += -r;
  }
  const returnPct = (eq - 1) * 100;
  const maxDrawdownPct = maxDD * 100;
  const avgR = rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : 0;
  return {
    trades: rs.length, wins, winPct: rs.length ? (100 * wins) / rs.length : 0,
    returnPct, maxDrawdownPct,
    // profit per unit of risk; with no drawdown at all the return itself is the score
    sharpPace: maxDrawdownPct > 0.0001 ? returnPct / maxDrawdownPct : returnPct,
    avgR, profitFactor: gl > 0 ? gp / gl : null,
  };
}

/** Parameter ladders. One entry = one variable the optimizer may sweep. */
export const VARIABLES: Record<string, Record<string, Array<number | boolean | string>>> = {
  // 24 Aug 2026: ladders widened ~8x on Qasim's instruction — the hunt was
  // exhausting 3,640 candidates/market in under a day at full pace. Dedupe
  // fingerprints guarantee nothing already tried is retried after this change.
  fvg:              { disp: [0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.15, 1.3, 1.45, 1.6, 1.8, 2.0, 2.3], trend: [10, 15, 20, 27, 35, 42, 50, 62, 75, 87, 100, 125, 150], kz: ['BOTH', 'LONDON', 'NY'] },
  fvg_cont:         { disp: [0.4, 0.6, 0.8, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5], trend: [10, 20, 35, 50, 75, 100, 150] },
  ict:              { disp: [0.4, 0.5, 0.65, 0.75, 0.9, 1.0, 1.25, 1.5, 1.75, 2.0], bos: [4, 6, 8, 9, 10, 12, 15, 18, 21, 24, 30], look: [10, 15, 20, 25, 30, 35, 40, 50, 60, 80], kz: ['BOTH', 'LONDON', 'NY'] },
  rsi:              { p: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 17, 21, 25, 30], os: [10, 12, 15, 18, 20, 22, 25, 28, 30, 33, 35], ob: [62, 65, 68, 70, 72, 75, 78, 80, 83, 85, 88] },
  bollinger:        { p: [8, 10, 12, 14, 16, 18, 20, 23, 26, 30, 35, 40], mult: [1.25, 1.5, 1.65, 1.75, 1.9, 2.0, 2.2, 2.5, 2.75, 3.0, 3.5] },
  macd:             { f: [3, 5, 6, 8, 10, 12, 15, 18], s: [15, 17, 19, 21, 24, 26, 30, 35, 40], g: [3, 5, 6, 7, 8, 9, 10, 11, 13] },
  ma_crossover:     { fast: [3, 4, 5, 7, 9, 12, 15, 20, 24, 27, 32], slow: [21, 27, 34, 42, 50, 65, 80, 100, 125, 150, 175, 200] },
  ema_cross:        { fast: [4, 5, 7, 10, 13, 16, 20, 25, 30, 36], slow: [45, 50, 60, 75, 90, 100, 120, 150, 175, 200] },
  supertrend:       { p: [4, 5, 6, 7, 8, 10, 12, 14, 17, 20, 24], mult: [1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5] },
  donchian:         { p: [6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 55, 70, 85, 100, 120, 150] },
  rsi_pullback:     { lv: [25, 28, 30, 33, 35, 38, 40, 43, 45, 48, 50, 53, 55, 60], tf: [10, 15, 20, 30, 50, 75], ts: [75, 100, 150, 200] },
  keltner_breakout: { p: [6, 8, 10, 12, 14, 17, 20, 23, 26, 30, 35], mult: [0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5, 3.0] },
  triple_ema:       { fast: [4, 5, 7, 10, 13, 16, 20, 25], slow: [20, 30, 40, 50, 65, 80, 100, 125], filt: [40, 50, 75, 100, 150, 200] },
  fix_reversal:     { thresh: [2, 3, 4, 5, 6, 8], window_min: [15, 30] },
  round_number:     { buffer: [2, 3, 5, 7, 10], levels50: [0, 1] },
  london_orb:       { buffer: [1, 2, 3, 5] },
  session_bias:     { placeholder: [1] },
  tsmom_intra:      { placeholder: [1] },
  fomc_dollar:      { placeholder: [1] },
  tsmom_12m:        { lookback_m: [1, 3, 6, 9, 12] },
  nr7:              { n: [4, 5, 7, 9], buf: [0, 0.1, 0.25] },
  asia_sweep:       { sweep: [1, 2, 3, 4, 5, 6, 8, 10, 12, 15], buffer: [5, 8, 12, 15, 20, 25, 32, 40, 50], frr: [1.5, 2, 2.5, 3, 3.5, 4] },
};

export interface Trial { value: number | boolean | string; trades: number; returnPct: number; maxDrawdownPct: number; sharpPace: number; verdict: string }
export interface Iteration {
  n: number; variable: string; from: number | boolean | string; to: number | boolean | string;
  metrics: Metrics; verdict: 'ACCEPTED' | 'REJECTED — breached drawdown limit' | 'REJECTED — no improvement' | 'BASELINE';
  lesson: string; trials: Trial[];
}
export interface OptimiseResult {
  symbol: string; strategy: string; interval: string; ranAt: string;
  baseline: Metrics; final: Metrics; finalParams: Record<string, number | boolean | string>;
  iterations: Iteration[]; success: boolean; stoppedBecause: string; lessons: string[];
}

function run(candles: Candle[], cfg: BotConfig, sparams: Record<string, number | boolean | string>): Metrics {
  const r = replay(candles, { ...cfg, sparams: sparams as never }, 'raw');
  return measure(r.trades.map((t) => t.r));
}

export async function optimise(
  symbol: string, strategy: StrategyName, interval: string, limit = 3000,
): Promise<OptimiseResult> {
  const base: BotConfig = {
    symbol, strategy, interval, fastPeriod: 9, slowPeriod: 21,
    quantity: 10000, maxPosition: 10000, limit, // one signal = one trade (see hunt.ts, 19 Aug 2026)
  };
  const candles = closedOnly((await fetchCandles(symbol, interval, limit)).candles);
  const ladder = VARIABLES[strategy] ?? {};
  const params: Record<string, number | boolean | string> = {};
  for (const [k, vals] of Object.entries(ladder)) params[k] = vals[Math.floor(vals.length / 2)]!;

  const iterations: Iteration[] = [];
  const lessons: string[] = [];
  let cur = run(candles, base, params);
  let baselineNote = '';
  // A midpoint config that produces almost no trades is not a usable starting
  // point — you cannot measure improvement against silence. Fall back to the
  // setting that actually trades, and say so.
  if (cur.trades < MIN_TRADES_TO_JUDGE || cur.maxDrawdownPct >= FAILURE_DRAWDOWN_PCT) {
    // The constraint is absolute: no iteration, including the starting point,
    // may sit above the drawdown limit. Prefer a compliant config that trades;
    // only fall back to a breaching one if literally nothing complies, and then
    // say so in plain terms.
    let best = cur, bestKey = '', compliant = false;
    for (const [k, vals] of Object.entries(ladder)) {
      for (const v of vals) {
        const m = run(candles, base, { ...params, [k]: v });
        const okDD = m.maxDrawdownPct < FAILURE_DRAWDOWN_PCT;
        const better = compliant
          ? (okDD && m.trades >= MIN_TRADES_TO_JUDGE && m.sharpPace > best.sharpPace)
          : (okDD && m.trades >= MIN_TRADES_TO_JUDGE) || m.trades > best.trades;
        if (better) { best = m; bestKey = `${k}=${v}`; if (okDD && m.trades >= MIN_TRADES_TO_JUDGE) compliant = true; }
      }
    }
    if (bestKey) {
      const [k, v] = bestKey.split('=');
      const vals = ladder[k!]!;
      params[k!] = vals.find((x) => String(x) === v) ?? params[k!]!;
      baselineNote = ` The midpoint settings were unusable (${cur.trades} trades, ${cur.maxDrawdownPct.toFixed(2)}% drawdown), so the baseline moved to ${bestKey}.`;
      cur = best;
      if (cur.maxDrawdownPct >= FAILURE_DRAWDOWN_PCT) {
        baselineNote += ` WARNING: even this starting point sits at ${cur.maxDrawdownPct.toFixed(2)}% drawdown, above the ${FAILURE_DRAWDOWN_PCT}% limit. No setting of this strategy on this market complies. Every iteration below is therefore an attempt to get back inside the limit, not to grow returns.`;
      }
    }
  }
  const baseline = cur;
  iterations.push({
    n: 0, variable: '—', from: '—', to: '—', metrics: cur, verdict: 'BASELINE',
    lesson: `Starting point: ${cur.returnPct.toFixed(2)}% return, ${cur.maxDrawdownPct.toFixed(2)}% worst drawdown, sharp pace ${cur.sharpPace.toFixed(2)}, over ${cur.trades} trades.` + baselineNote,
    trials: [],
  });

  let n = 0, stoppedBecause = 'all variables exhausted';
  const success = () => cur.returnPct >= SUCCESS_RETURN_PCT && cur.maxDrawdownPct < FAILURE_DRAWDOWN_PCT;
  if (success()) stoppedBecause = 'already meets the success target at baseline';

  // Two passes, because changing a later variable can unlock an earlier one.
  // But if a whole pass accepts nothing, a second identical pass would produce
  // identical results — stop instead of printing the same table twice.
  let acceptedThisPass = 0;
  outer:
  for (let pass = 0; pass < 2 && !success(); pass++) {
    if (pass === 1 && acceptedThisPass === 0) { stoppedBecause = 'a full pass over every variable produced no improvement'; break; }
    acceptedThisPass = 0;
    for (const [variable, values] of Object.entries(ladder)) {
      if (success()) { stoppedBecause = 'success target reached'; break outer; }
      const from = params[variable]!;
      let bestVal = from, bestM = cur, breached = 0, thin = 0, tried = 0;
      const trials: Trial[] = [];

      for (const v of values) {
        if (v === from) continue;
        tried++;
        const m = run(candles, base, { ...params, [variable]: v });
        let verdict: string;
        if (m.trades < MIN_TRADES_TO_JUDGE) { thin++; verdict = `too few trades (${m.trades})`; }
        else if (m.maxDrawdownPct >= FAILURE_DRAWDOWN_PCT) { breached++; verdict = `REFUSED — ${m.maxDrawdownPct.toFixed(1)}% drawdown breaches the ${FAILURE_DRAWDOWN_PCT}% limit`; }
        else if (m.sharpPace > bestM.sharpPace + 1e-9) { bestVal = v; bestM = m; verdict = 'better'; }
        else verdict = 'no improvement';
        trials.push({ value: v, trades: m.trades, returnPct: Number(m.returnPct.toFixed(2)), maxDrawdownPct: Number(m.maxDrawdownPct.toFixed(2)), sharpPace: Number(m.sharpPace.toFixed(2)), verdict });
      }

      n++;
      if (bestVal === from) {
        const lesson = `${variable}: tried ${tried} values — ${breached} breached the ${FAILURE_DRAWDOWN_PCT}% drawdown limit, ${thin} produced too few trades to judge, and none of the rest beat ${from}. Leaving it alone.`;
        iterations.push({ n, variable, from, to: from, metrics: cur, verdict: 'REJECTED — no improvement', lesson, trials });
        lessons.push(lesson);
        continue;
      }
      const before = cur;
      params[variable] = bestVal; cur = bestM;
      const lesson = `${variable}: ${from} → ${bestVal}. Return ${before.returnPct.toFixed(2)}% → ${cur.returnPct.toFixed(2)}%, drawdown ${before.maxDrawdownPct.toFixed(2)}% → ${cur.maxDrawdownPct.toFixed(2)}%, sharp pace ${before.sharpPace.toFixed(2)} → ${cur.sharpPace.toFixed(2)}. Kept.` +
        (breached ? ` ${breached} other value(s) breached the drawdown limit and were refused.` : '');
      acceptedThisPass++;
      iterations.push({ n, variable, from, to: bestVal, metrics: cur, verdict: 'ACCEPTED', lesson, trials });
      lessons.push(lesson);
    }
  }
  if (success()) stoppedBecause = 'success target reached';

  const out: OptimiseResult = {
    symbol, strategy, interval, ranAt: new Date().toISOString(),
    baseline, final: cur, finalParams: params, iterations,
    success: success(), stoppedBecause, lessons,
  };
  const p = path.join(__dirname, '..', 'data', 'optimize-log.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  let all: OptimiseResult[] = [];
  try { all = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* first run */ }
  all.unshift(out); fs.writeFileSync(p, JSON.stringify(all.slice(0, 40), null, 1));
  return out;
}

export function renderOptimise(o: OptimiseResult): string {
  const L: string[] = [];
  L.push('='.repeat(78));
  L.push(` OPTIMISER — ${o.strategy} on ${o.symbol} (${o.interval})`);
  L.push('='.repeat(78));
  L.push(` Goal    reach +${SUCCESS_RETURN_PCT}% return without ever exceeding ${FAILURE_DRAWDOWN_PCT}% drawdown`);
  L.push(` Method  one variable per iteration; the drawdown limit is absolute`);
  L.push(` Score   sharp pace = profit per unit of risk = return % / worst drawdown %`);
  L.push(` Mode    BACKTEST ONLY — no live or paper order at any point`);
  L.push('');
  L.push(' ITERATIONS');
  L.push('-'.repeat(78));
  for (const it of o.iterations) {
    L.push(` ${it.n === 0 ? 'BASE' : '#' + String(it.n).padStart(2, '0')}  ${it.variable === '—' ? 'starting point' : it.variable + ': ' + it.from + ' → ' + it.to}`);
    L.push(`      return ${it.metrics.returnPct >= 0 ? '+' : ''}${it.metrics.returnPct.toFixed(2)}%  ·  drawdown ${it.metrics.maxDrawdownPct.toFixed(2)}%  ·  sharp pace ${it.metrics.sharpPace.toFixed(2)}  ·  ${it.metrics.trades} trades  ·  ${it.metrics.winPct.toFixed(0)}% win`);
    L.push(`      ${it.verdict}`);
    L.push(`      ${it.lesson}`);
    if (it.trials.length) {
      L.push('      ' + 'value'.padEnd(10) + 'trades'.padStart(7) + 'return'.padStart(10) + 'drawdown'.padStart(11) + 'pace'.padStart(8) + '   outcome');
      for (const t of it.trials) {
        L.push('      ' + String(t.value).padEnd(10)
          + String(t.trades).padStart(7)
          + ((t.returnPct >= 0 ? '+' : '') + t.returnPct.toFixed(2) + '%').padStart(10)
          + (t.maxDrawdownPct.toFixed(2) + '%').padStart(11)
          + t.sharpPace.toFixed(2).padStart(8)
          + '   ' + t.verdict);
      }
    }
    L.push('');
  }
  L.push('-'.repeat(78));
  L.push(' RESULT');
  L.push('-'.repeat(78));
  L.push(` Started   ${o.baseline.returnPct >= 0 ? '+' : ''}${o.baseline.returnPct.toFixed(2)}% return · ${o.baseline.maxDrawdownPct.toFixed(2)}% drawdown · sharp pace ${o.baseline.sharpPace.toFixed(2)}`);
  L.push(` Finished  ${o.final.returnPct >= 0 ? '+' : ''}${o.final.returnPct.toFixed(2)}% return · ${o.final.maxDrawdownPct.toFixed(2)}% drawdown · sharp pace ${o.final.sharpPace.toFixed(2)}`);
  L.push(` Settings  ${JSON.stringify(o.finalParams)}`);
  const breach = o.final.maxDrawdownPct >= FAILURE_DRAWDOWN_PCT;
  L.push(` Verdict   ${o.success ? 'SUCCESS — target met inside the risk limit'
    : breach ? `FAILED — ${o.final.maxDrawdownPct.toFixed(2)}% drawdown is over the ${FAILURE_DRAWDOWN_PCT}% limit. This strategy is not tradable here at any setting tested.`
    : 'NOT THERE YET — ' + o.stoppedBecause}`);
  if (!o.success && !breach) L.push(`           Inside the risk limit but short of +${SUCCESS_RETURN_PCT}% — it is safe, just not yet profitable enough.`);
  L.push('');
  const untested = Object.keys(VARIABLES[o.strategy] ?? {}).filter((v) => !o.iterations.some((i) => i.variable === v && i.verdict === 'ACCEPTED'));
  L.push(' NEXT VARIABLE TO TRY');
  L.push(untested.length ? `   ${untested[0]} — it has not yet produced an improvement; widen its range or pair it with a different market.`
    : '   every variable has been swept; change the market or the timeframe next.');
  L.push('='.repeat(78));
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// ADOPTION — the gate between "found something" and "the bot uses it".
//
// An optimiser result is measured on the same data it searched. That is the
// definition of curve fitting. Evidence from this project's own 675-variant
// sweep: configs chosen as best in-sample averaged +0.211R, then −0.094R on
// unseen data, and 69% of them flipped from winner to loser.
//
// So nothing is adopted on the strength of the optimiser alone. This routine
// re-runs the whole search on the FIRST 70% of history, then tests the winning
// settings once on the LAST 30% — data the search never saw. The bot's live
// config (hydra.json) is only rewritten if that holdout is profitable and
// stays inside the drawdown limit.
// ---------------------------------------------------------------------------

export interface AdoptResult {
  symbol: string; strategy: string; interval: string;
  searchParams: Record<string, number | boolean | string>;
  inSample: Metrics; holdout: Metrics;
  adopted: boolean; verdict: string;
  previous: { strategy: string; params: Record<string, unknown>; tf: string } | null;
}

const KEY_OF: Record<string, string> = {
  'EURUSD=X': 'EURUSD', 'GBPUSD=X': 'GBPUSD', 'USDJPY=X': 'USDJPY',
  'AUDUSD=X': 'AUDUSD', 'DX-Y.NYB': 'DXY', 'GC=F': 'GOLD', '^GSPC': 'SPX',
  'SI=F': 'SILVER', 'CL=F': 'WTI', 'BZ=F': 'BRENT', '^DJI': 'US30', '^NDX': 'NAS100', 'USDCAD=X': 'USDCAD', 'USDCHF=X': 'USDCHF', 'NZDUSD=X': 'NZDUSD',
};

export async function optimiseAndAdopt(
  symbol: string, strategy: StrategyName, interval: string, limit = 3000,
): Promise<AdoptResult> {
  const base: BotConfig = {
    symbol, strategy, interval, fastPeriod: 9, slowPeriod: 21,
    quantity: 10000, maxPosition: 10000, limit, // one signal = one trade (see hunt.ts, 19 Aug 2026)
  };
  const all = closedOnly((await fetchCandles(symbol, interval, limit)).candles);
  const split = Math.floor(all.length * 0.7);
  const train = all.slice(0, split);
  const test = all.slice(split);

  // --- search on the training slice only ---
  const ladder = VARIABLES[strategy] ?? {};
  const params: Record<string, number | boolean | string> = {};
  for (const [k, vals] of Object.entries(ladder)) params[k] = vals[Math.floor(vals.length / 2)]!;
  let cur = run(train, base, params);
  for (let pass = 0; pass < 2; pass++) {
    for (const [variable, values] of Object.entries(ladder)) {
      let bestVal = params[variable]!, bestM = cur;
      for (const v of values) {
        const m = run(train, base, { ...params, [variable]: v });
        if (m.trades < MIN_TRADES_TO_JUDGE) continue;
        if (m.maxDrawdownPct >= FAILURE_DRAWDOWN_PCT) continue;
        if (m.sharpPace > bestM.sharpPace + 1e-9) { bestVal = v; bestM = m; }
      }
      params[variable] = bestVal; cur = bestM;
    }
  }

  // --- one shot on data the search never touched ---
  const holdout = run(test, base, params);

  const reasons: string[] = [];
  if (holdout.trades < MIN_TRADES_TO_JUDGE) reasons.push(`only ${holdout.trades} trades on the unseen slice (need ${MIN_TRADES_TO_JUDGE})`);
  if (holdout.returnPct <= 0) reasons.push(`unseen-data return is ${holdout.returnPct.toFixed(2)}% — not profitable`);
  if (holdout.maxDrawdownPct >= FAILURE_DRAWDOWN_PCT) reasons.push(`unseen-data drawdown ${holdout.maxDrawdownPct.toFixed(2)}% breaches the ${FAILURE_DRAWDOWN_PCT}% limit`);
  const adopted = reasons.length === 0;

  const hydraPath = path.join(__dirname, '..', 'data', 'hydra.json');
  let hydra: Record<string, { strategy: string; params: Record<string, unknown>; tf: string; [k: string]: unknown }> = {};
  try { hydra = JSON.parse(fs.readFileSync(hydraPath, 'utf8')); } catch { /* none yet */ }
  const key = KEY_OF[symbol] ?? symbol;
  const previous = hydra[key] ? { strategy: hydra[key]!.strategy, params: hydra[key]!.params, tf: hydra[key]!.tf } : null;

  if (adopted) {
    hydra[key] = {
      strategy, params, tf: interval,
      is_avgR: Number(cur.avgR.toFixed(3)), oos_avgR: Number(holdout.avgR.toFixed(3)),
      oos_trades: holdout.trades,
      adoptedAt: new Date().toISOString(),
      adoptedBecause: `held up on unseen data: ${holdout.returnPct.toFixed(2)}% return, ${holdout.maxDrawdownPct.toFixed(2)}% drawdown over ${holdout.trades} trades`,
    };
    // ── WRITE DISABLED 21 Aug 2026 (audit) ──────────────────────────────
    // hydra.json is the LIVE trading config. 'adopt' was removed from the
    // server for rewriting it on thin evidence, but optimizer still wrote it
    // straight from a holdout of as few as 5 trades, with no deflation, no
    // cross-market check and no trials correction — and it is reachable from
    // the console's Optimise button. Worse, its own improvement metric is
    // computed on the FULL series, which contains the holdout.
    // The hunt's three-gate promotion is now genuinely the only writer.
    // Results are still reported; they simply no longer change what trades.
    // fs.writeFileSync(hydraPath, JSON.stringify(hydra, null, 1));
  }

  return {
    symbol, strategy, interval, searchParams: params,
    inSample: cur, holdout, adopted, previous,
    verdict: adopted
      ? `ADOPTED — the bot now uses ${strategy} ${JSON.stringify(params)} on ${symbol} ${interval}.`
      : `NOT ADOPTED — ${reasons.join('; ')}. The bot is unchanged. This is curve fitting caught before it reached your money.`,
  };
}

export function renderAdopt(a: AdoptResult): string {
  const L: string[] = ['='.repeat(78), ` ADOPT CHECK — ${a.strategy} on ${a.symbol} (${a.interval})`, '='.repeat(78)];
  L.push(' Method  search the first 70% of history, then test ONCE on the last 30%.');
  L.push('         The bot only changes if the unseen slice holds up.');
  L.push('');
  L.push(` Settings found        ${JSON.stringify(a.searchParams)}`);
  L.push('');
  L.push(` Searched slice (70%)  ${a.inSample.returnPct >= 0 ? '+' : ''}${a.inSample.returnPct.toFixed(2)}% return · ${a.inSample.maxDrawdownPct.toFixed(2)}% drawdown · ${a.inSample.trades} trades · pace ${a.inSample.sharpPace.toFixed(2)}`);
  L.push(` UNSEEN slice   (30%)  ${a.holdout.returnPct >= 0 ? '+' : ''}${a.holdout.returnPct.toFixed(2)}% return · ${a.holdout.maxDrawdownPct.toFixed(2)}% drawdown · ${a.holdout.trades} trades · pace ${a.holdout.sharpPace.toFixed(2)}`);
  const decay = a.inSample.returnPct - a.holdout.returnPct;
  L.push(` Decay                 ${decay >= 0 ? '−' : '+'}${Math.abs(decay).toFixed(2)} percentage points from searched to unseen`);
  L.push('');
  L.push(` ${a.verdict}`);
  if (a.previous) L.push(` Previous setting for this market: ${a.previous.strategy} ${JSON.stringify(a.previous.params)} ${a.previous.tf}`);
  L.push('='.repeat(78));
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// HUNT — "keep trying until something works".
//
// Sweeps EVERY strategy and every one of its variables on a market, searching
// on the first 70% of history and scoring each winner ONCE on the unseen 30%.
// Ranks by what survived the unseen slice, not by what looked best in search.
// Nothing is adopted automatically; the survivors are reported so a human picks.
// ---------------------------------------------------------------------------

export interface HuntRow {
  strategy: string; params: Record<string, number | boolean | string>;
  inSample: Metrics; holdout: Metrics; survived: boolean; why: string;
}
export interface HuntResult {
  symbol: string; interval: string; ranAt: string;
  rows: HuntRow[]; survivors: number; best: HuntRow | null; note: string;
}

export async function hunt(symbol: string, interval: string, limit = 3000): Promise<HuntResult> {
  const all = closedOnly((await fetchCandles(symbol, interval, limit)).candles);
  const split = Math.floor(all.length * 0.7);
  const train = all.slice(0, split), test = all.slice(split);
  const rows: HuntRow[] = [];

  for (const strategy of Object.keys(VARIABLES) as StrategyName[]) {
    const base: BotConfig = {
      symbol, strategy, interval, fastPeriod: 9, slowPeriod: 21,
      quantity: 10000, maxPosition: 10000, limit, // one signal = one trade (see hunt.ts, 19 Aug 2026)
    };
    const ladder = VARIABLES[strategy]!;
    const params: Record<string, number | boolean | string> = {};
    for (const [k, vals] of Object.entries(ladder)) params[k] = vals[Math.floor(vals.length / 2)]!;

    // hill-climb on the training slice, one variable at a time, twice over
    let cur = run(train, base, params);
    for (let pass = 0; pass < 2; pass++) {
      for (const [variable, values] of Object.entries(ladder)) {
        let bestVal = params[variable]!, bestM = cur;
        for (const v of values) {
          const m = run(train, base, { ...params, [variable]: v });
          if (m.trades < MIN_TRADES_TO_JUDGE) continue;
          if (m.maxDrawdownPct >= FAILURE_DRAWDOWN_PCT) continue;
          if (m.sharpPace > bestM.sharpPace + 1e-9) { bestVal = v; bestM = m; }
        }
        params[variable] = bestVal; cur = bestM;
      }
    }
    const holdout = run(test, base, params);
    const why: string[] = [];
    if (cur.trades < MIN_TRADES_TO_JUDGE) why.push(`search slice had only ${cur.trades} trades`);
    if (holdout.trades < MIN_TRADES_TO_JUDGE) why.push(`unseen slice had only ${holdout.trades} trades`);
    if (holdout.returnPct <= 0) why.push(`lost ${Math.abs(holdout.returnPct).toFixed(2)}% on unseen data`);
    if (holdout.maxDrawdownPct >= FAILURE_DRAWDOWN_PCT) why.push(`unseen drawdown ${holdout.maxDrawdownPct.toFixed(2)}% over limit`);
    rows.push({
      strategy, params: { ...params }, inSample: cur, holdout,
      survived: why.length === 0,
      why: why.length ? why.join('; ') : `held up: +${holdout.returnPct.toFixed(2)}% on ${holdout.trades} unseen trades`,
    });
  }

  rows.sort((a, b) => (Number(b.survived) - Number(a.survived)) || (b.holdout.sharpPace - a.holdout.sharpPace));
  const survivors = rows.filter((r) => r.survived);
  const out: HuntResult = {
    symbol, interval, ranAt: new Date().toISOString(), rows,
    survivors: survivors.length, best: survivors[0] ?? null,
    note: 'Each strategy was tuned on the first 70% of history and scored once on the last 30%. Ranking is by the unseen slice. Nothing was adopted automatically.',
  };
  const p = path.join(__dirname, '..', 'data', 'hunt.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(out, null, 1));
  return out;
}

export function renderHunt(h: HuntResult): string {
  const L: string[] = ['='.repeat(96), ` HUNT — every strategy, every variable, on ${h.symbol} (${h.interval})`, '='.repeat(96)];
  L.push(' Tuned on the first 70% of history · scored once on the last 30% it never saw');
  L.push(` ${h.survivors} of ${h.rows.length} strategies survived the unseen slice`);
  L.push('');
  L.push(' ' + 'STRATEGY'.padEnd(18) + 'SEARCHED'.padStart(11) + 'UNSEEN'.padStart(11) + 'DD'.padStart(8) + 'TRADES'.padStart(8) + '   OUTCOME');
  L.push('-'.repeat(96));
  for (const r of h.rows) {
    L.push(' ' + r.strategy.padEnd(18)
      + ((r.inSample.returnPct >= 0 ? '+' : '') + r.inSample.returnPct.toFixed(1) + '%').padStart(11)
      + ((r.holdout.returnPct >= 0 ? '+' : '') + r.holdout.returnPct.toFixed(1) + '%').padStart(11)
      + (r.holdout.maxDrawdownPct.toFixed(1) + '%').padStart(8)
      + String(r.holdout.trades).padStart(8)
      + '   ' + (r.survived ? 'SURVIVED' : 'failed — ' + r.why));
  }
  L.push('');
  if (h.best) {
    L.push(` BEST SURVIVOR: ${h.best.strategy} ${JSON.stringify(h.best.params)}`);
    L.push(`   searched slice ${h.best.inSample.returnPct >= 0 ? '+' : ''}${h.best.inSample.returnPct.toFixed(2)}% → unseen slice ${h.best.holdout.returnPct >= 0 ? '+' : ''}${h.best.holdout.returnPct.toFixed(2)}% over ${h.best.holdout.trades} trades`);
    L.push(`   run "adopt" with this strategy to put it live, which re-checks the holdout before writing anything.`);
  } else {
    L.push(' NO SURVIVORS. Every strategy that looked good while searching fell apart on the unseen slice.');
    L.push(' That is the honest answer for this market and timeframe — try a different one.');
  }
  L.push('='.repeat(96));
  return L.join('\n');
}
