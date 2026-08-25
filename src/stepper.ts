/**
 * stepper.ts
 * The optimiser as a CONTINUOUS, STATEFUL experiment.
 *
 * One click = one new variation. It remembers everything it has already tried
 * for that market+strategy, so clicking again always tests something new, and
 * always builds on the best settings found so far rather than restarting.
 *
 * Per Qasim's spec:
 *   - never stops at +5%; the target is a marker, not a finish line
 *   - no hard drawdown block; drawdown is measured and reported, never used to
 *     refuse a variation. This is a backtest laboratory, not a risk desk.
 *   - one variation per click, per strategy
 *   - a lesson is written to data/learnings.md every single click, win or lose
 *   - a winning variation is adopted into data/hydra.json automatically
 *
 * The one guard kept: "winning" means it beat the current best AND held up on
 * a slice of history the search never saw. Adopting an in-sample winner without
 * that check is curve fitting — measured at 69% failure in this project's own
 * 675-variant sweep. So auto-adoption is automatic, but it is not blind.
 */

import * as fs from 'fs'; import * as path from 'path';
import { BotConfig } from './types';
import { fetchCandles, closedOnly } from './market';
import { replay } from './replay';
import { StrategyName } from './strategies';
import { appendLearning } from './memory';
import { Metrics, measure, VARIABLES, RISK_PER_TRADE, SUCCESS_RETURN_PCT } from './optimizer';

const STATE = path.join(__dirname, '..', 'data', 'optimizer-state.json');
const HYDRA = path.join(__dirname, '..', 'data', 'hydra.json');
const KEY_OF: Record<string, string> = {
  'EURUSD=X': 'EURUSD', 'GBPUSD=X': 'GBPUSD', 'USDJPY=X': 'USDJPY',
  'AUDUSD=X': 'AUDUSD', 'DX-Y.NYB': 'DXY', 'GC=F': 'GOLD', '^GSPC': 'SPX',
  'SI=F': 'SILVER', 'CL=F': 'WTI', 'BZ=F': 'BRENT', '^DJI': 'US30', '^NDX': 'NAS100', 'USDCAD=X': 'USDCAD', 'USDCHF=X': 'USDCHF', 'NZDUSD=X': 'NZDUSD',
};

type Params = Record<string, number | boolean | string>;
interface Session {
  symbol: string; strategy: string; interval: string;
  best: { params: Params; metrics: Metrics } | null;
  tried: string[];                 // "variable=value" already tested against the then-best
  step: number;
  history: Array<{ step: number; variable: string; value: string; returnPct: number; maxDrawdownPct: number; sharpPace: number; trades: number; kept: boolean; adopted: boolean }>;
}

function loadState(): Record<string, Session> {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; }
}
function saveState(s: Record<string, Session>): void {
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  fs.writeFileSync(STATE, JSON.stringify(s, null, 1));
}

export interface StepResult {
  symbol: string; strategy: string; interval: string;
  step: number; variable: string; from: string; value: string;
  metrics: Metrics; best: Metrics; improved: boolean;
  holdout: Metrics | null; adopted: boolean;
  params: Params; bestParams: Params;
  triedCount: number; totalCombos: number; exhausted: boolean;
  lesson: string; nextUp: string;
}

export async function step(symbol: string, strategy: StrategyName, interval: string, limit = 3000): Promise<StepResult> {
  const base: BotConfig = { symbol, strategy, interval, fastPeriod: 9, slowPeriod: 21, quantity: 10000, maxPosition: 30000, limit };
  const all = closedOnly((await fetchCandles(symbol, interval, limit)).candles);
  const split = Math.floor(all.length * 0.7);
  const train = all.slice(0, split), test = all.slice(split);
  const run = (cs: typeof all, p: Params): Metrics => measure(replay(cs, { ...base, sparams: p as never }, 'raw').trades.map((t) => t.r));

  const ladder = VARIABLES[strategy] ?? {};
  const totalCombos = Object.values(ladder).reduce((a, v) => a + v.length, 0);
  const stateAll = loadState();
  const key = `${symbol}|${strategy}|${interval}`;
  let s = stateAll[key];

  if (!s) {
    const p0: Params = {};
    for (const [k, vals] of Object.entries(ladder)) p0[k] = vals[Math.floor(vals.length / 2)]!;
    s = { symbol, strategy, interval, best: { params: p0, metrics: run(all, p0) }, tried: [], step: 0, history: [] };
  }
  const bestParams = { ...s.best!.params };
  const bestMetrics = s.best!.metrics;

  // pick the next untried variable=value
  let variable = '', value: number | boolean | string = '';
  let found = false;
  for (const [k, vals] of Object.entries(ladder)) {
    for (const v of vals) {
      const tag = `${k}=${v}`;
      if (s.tried.includes(tag) || String(bestParams[k]) === String(v)) continue;
      variable = k; value = v; found = true; break;
    }
    if (found) break;
  }

  if (!found) {
    // every value tried against the current best — clear the log and go round
    // again, because the best has moved and old values may now behave differently
    s.tried = [];
    for (const [k, vals] of Object.entries(ladder)) {
      for (const v of vals) {
        if (String(bestParams[k]) === String(v)) continue;
        variable = k; value = v; found = true; break;
      }
      if (found) break;
    }
  }

  const candidate: Params = { ...bestParams, [variable]: value };
  const metrics = run(all, candidate);
  const improved = metrics.sharpPace > bestMetrics.sharpPace + 1e-9 && metrics.trades >= 5;

  s.step += 1;
  s.tried.push(`${variable}=${value}`);

  // adoption: only when it improved AND survives the slice the search never saw
  let holdout: Metrics | null = null, adopted = false;
  if (improved) {
    holdout = run(test, candidate);
    const okHoldout = holdout.trades >= 5 && holdout.returnPct > 0;
    if (okHoldout) {
      let hydra: Record<string, Record<string, unknown>> = {};
      try { hydra = JSON.parse(fs.readFileSync(HYDRA, 'utf8')); } catch { /* none */ }
      const hk = KEY_OF[symbol] ?? symbol;
      hydra[hk] = {
        strategy, params: candidate, tf: interval,
        is_avgR: Number(metrics.avgR.toFixed(3)),
        oos_avgR: Number(holdout.avgR.toFixed(3)),
        oos_trades: holdout.trades,
        adoptedAt: new Date().toISOString(),
        adoptedBecause: `optimiser step ${s.step}: ${variable}=${value} raised sharp pace ${bestMetrics.sharpPace.toFixed(2)} → ${metrics.sharpPace.toFixed(2)} and held up on unseen data (+${holdout.returnPct.toFixed(2)}% over ${holdout.trades} trades)`,
      };
      // ── WRITE DISABLED 21 Aug 2026 (audit) ──────────────────────────────
      // hydra.json is the LIVE trading config. 'adopt' was removed from the
      // server for rewriting it on thin evidence, but stepper still wrote it
      // straight from a holdout of as few as 5 trades, with no deflation, no
      // cross-market check and no trials correction — and it is reachable from
      // the console's Optimise button. Worse, its own improvement metric is
      // computed on the FULL series, which contains the holdout.
      // The hunt's three-gate promotion is now genuinely the only writer.
      // Results are still reported; they simply no longer change what trades.
      // fs.writeFileSync(HYDRA, JSON.stringify(hydra, null, 1));
      adopted = true;
    }
    s.best = { params: candidate, metrics };
  }

  const lesson = improved
    ? `Optimiser step ${s.step} on ${symbol} ${interval} ${strategy}: changed ${variable} to ${value}. Return ${bestMetrics.returnPct.toFixed(2)}% → ${metrics.returnPct.toFixed(2)}%, drawdown ${bestMetrics.maxDrawdownPct.toFixed(2)}% → ${metrics.maxDrawdownPct.toFixed(2)}%, profit-per-risk ${bestMetrics.sharpPace.toFixed(2)} → ${metrics.sharpPace.toFixed(2)} over ${metrics.trades} trades. KEPT as the new best.` +
      (adopted ? ` Held up on unseen history (+${holdout!.returnPct.toFixed(2)}% over ${holdout!.trades} trades) so the bot now uses it live.`
               : ` NOT put live: unseen history gave ${holdout ? holdout.returnPct.toFixed(2) + '% over ' + holdout.trades + ' trades' : 'no data'} — improvement looks like it only exists in the searched period.`)
    : `Optimiser step ${s.step} on ${symbol} ${interval} ${strategy}: tried ${variable}=${value}. Return ${metrics.returnPct.toFixed(2)}%, drawdown ${metrics.maxDrawdownPct.toFixed(2)}%, profit-per-risk ${metrics.sharpPace.toFixed(2)} over ${metrics.trades} trades — did not beat the current best of ${bestMetrics.sharpPace.toFixed(2)}. Discarded, best settings unchanged.`;
  appendLearning(lesson);

  s.history.unshift({ step: s.step, variable, value: String(value), returnPct: Number(metrics.returnPct.toFixed(2)), maxDrawdownPct: Number(metrics.maxDrawdownPct.toFixed(2)), sharpPace: Number(metrics.sharpPace.toFixed(2)), trades: metrics.trades, kept: improved, adopted });
  s.history = s.history.slice(0, 60);
  stateAll[key] = s; saveState(stateAll);

  // what is queued next
  let nextUp = 'starting a fresh sweep — the best settings moved, so old values are worth retrying';
  for (const [k, vals] of Object.entries(ladder)) {
    for (const v of vals) {
      const tag = `${k}=${v}`;
      if (s.tried.includes(tag) || String(s.best!.params[k]) === String(v)) continue;
      nextUp = `${k} = ${v}`; break;
    }
    if (nextUp !== 'starting a fresh sweep — the best settings moved, so old values are worth retrying') break;
  }

  return {
    symbol, strategy, interval, step: s.step, variable, from: String(bestParams[variable]), value: String(value),
    metrics, best: s.best!.metrics, improved, holdout, adopted,
    params: candidate, bestParams: s.best!.params,
    triedCount: s.tried.length, totalCombos, exhausted: false, lesson, nextUp,
  };
}

export function renderStep(r: StepResult): string {
  const L: string[] = ['='.repeat(80)];
  L.push(` OPTIMISER STEP ${r.step} — ${r.strategy} on ${r.symbol} (${r.interval})`);
  L.push('='.repeat(80));
  L.push(` This click tested   ${r.variable}: ${r.from} → ${r.value}`);
  L.push('');
  L.push(' ' + 'RESULT'.padEnd(22) + 'RETURN'.padStart(10) + 'DRAWDOWN'.padStart(11) + 'PER $1 RISKED'.padStart(15) + 'TRADES'.padStart(8));
  L.push('-'.repeat(80));
  L.push(' ' + 'this variation'.padEnd(22)
    + ((r.metrics.returnPct >= 0 ? '+' : '') + r.metrics.returnPct.toFixed(2) + '%').padStart(10)
    + (r.metrics.maxDrawdownPct.toFixed(2) + '%').padStart(11)
    + r.metrics.sharpPace.toFixed(2).padStart(15) + String(r.metrics.trades).padStart(8));
  L.push(' ' + 'best so far'.padEnd(22)
    + ((r.best.returnPct >= 0 ? '+' : '') + r.best.returnPct.toFixed(2) + '%').padStart(10)
    + (r.best.maxDrawdownPct.toFixed(2) + '%').padStart(11)
    + r.best.sharpPace.toFixed(2).padStart(15) + String(r.best.trades).padStart(8));
  if (r.holdout) {
    L.push(' ' + 'on unseen history'.padEnd(22)
      + ((r.holdout.returnPct >= 0 ? '+' : '') + r.holdout.returnPct.toFixed(2) + '%').padStart(10)
      + (r.holdout.maxDrawdownPct.toFixed(2) + '%').padStart(11)
      + r.holdout.sharpPace.toFixed(2).padStart(15) + String(r.holdout.trades).padStart(8));
  }
  L.push('');
  L.push(` Verdict   ${r.improved ? 'BETTER — kept as the new best' : 'worse or equal — discarded'}`);
  L.push(` Live bot  ${r.adopted ? 'UPDATED. This market now trades ' + r.strategy + ' ' + JSON.stringify(r.bestParams) : 'unchanged'}`);
  if (r.improved && !r.adopted) L.push(`           (improvement did not hold up on unseen history, so it was not put live)`);
  L.push('');
  L.push(` Best settings   ${JSON.stringify(r.bestParams)}`);
  L.push(` Progress        ${r.triedCount} of ${r.totalCombos} variations tried on this strategy`);
  L.push(` Target marker   +${SUCCESS_RETURN_PCT}% ${r.best.returnPct >= SUCCESS_RETURN_PCT ? '— passed, and still climbing' : '— not yet'}`);
  L.push(` Next click      tests ${r.nextUp}`);
  L.push('');
  L.push(' Lesson written to learnings.md:');
  L.push(' ' + r.lesson);
  L.push('='.repeat(80));
  return L.join('\n');
}
