/**
 * setupfinder.ts
 * The full sweep: 7 markets x 5 timeframes x 11 strategies = 385 combinations
 * per scan, ranked into "here is the best setup on each market, and here is the
 * single best trade on the board right now".
 *
 * Two passes, because 385 full replays would be far too slow for a 15-minute
 * cycle:
 *   PASS 1 (cheap)  — fetch each market/timeframe ONCE, run all 11 strategies
 *                     on the newest closed candle. Signals only.
 *   PASS 2 (costly) — only for combinations that are actually signalling now,
 *                     replay the full history to measure that combination's
 *                     real historical edge (avg R, win rate, sample size).
 *
 * Ranking is deliberately conservative:
 *   score = avgR x sampleWeight x confluenceBoost
 *   sampleWeight = n / (n + 20)   — a +2R edge on 3 trades scores far below a
 *                                   +0.3R edge on 200 trades. Small samples are
 *                                   noise and must not win the leaderboard.
 * A setup is only ELIGIBLE if it is signalling, at least one other strategy on
 * the same market agrees, the memory gate allows it, its historical avg R is
 * positive, and it has >= 10 historical trades.
 *
 * Nothing here places an order. It ranks; you decide.
 */

import * as fs from 'fs';
import * as path from 'path';
import { BotConfig, Candle, Signal } from './types';
import { fetchCandles, closedOnly } from './market';
import { runStrategy, STRATEGY_NAMES, StrategyName } from './strategies';
import { replay, SL_ATR, tpAtrFor } from './replay';
import { consult } from './adaptiveFilter';
import { readLedger } from './memory';
import { WATCHLIST, sizeFromNotional, refreshAccountNotional, accountNotionalUsd } from './autoscan';
import { OANDA_MAP } from './oanda';
import { RISK_PER_TRADE } from './autotrade';

// Re-exported from types.ts, which is now the single definition — autoscan and
// hunt floor to the same list, so the three scanning paths cannot drift apart.
// (22 Aug 2026: autoscan was reading its timeframes out of hydra.json with a
// single-'1h' fallback, so a hydra write without a `tfs` key would silently
// have cut it from 5 timeframes to 1.)
export { TIMEFRAMES } from './types';
export type { Tf } from './types';
import { TIMEFRAMES } from './types';
import type { Tf } from './types';

/** Candles to pull per timeframe — enough history for a 200-bar warmup + a real sample. */
const LIMIT: Record<Tf, number> = { '1d': 750, '4h': 1200, '1h': 1500, '30m': 1500, '15m': 1500 };
const MIN_SAMPLE = 10;

function atr14(cs: Candle[]): number | null {
  const p = 14; if (cs.length < p + 1) return null;
  let a: number | null = null, sum = 0;
  for (let i = 1; i < cs.length; i++) {
    const tr = Math.max(cs[i]!.high - cs[i]!.low, Math.abs(cs[i]!.high - cs[i - 1]!.close), Math.abs(cs[i]!.low - cs[i - 1]!.close));
    if (a === null) { sum += tr; if (i === p) a = sum / p; } else a = (a * (p - 1) + tr) / p;
  }
  return a;
}

export interface Setup {
  market: string; symbol: string; key: string; tf: Tf; strategy: string;
  side: 'BUY' | 'SELL';
  price: number; entry: number; stop: number; target: number; atr: number;
  riskUsd: number; rewardUsd: number; rr: number; units: number;
  histTrades: number; histWinPct: number; histAvgR: number; histNetUsd: number;
  confluence: number; agreeing: string[];
  memoryVerdict: string; eligible: boolean; blockedBy: string;
  score: number; reason: string; tradableAtBroker: boolean;
}

export interface SetupScan {
  ranAt: string;
  combinationsChecked: number;
  signalling: number;
  perMarketBest: Record<string, Setup | null>;
  bestTrade: Setup | null;
  allSetups: Setup[];
  errors: string[];
  note: string;
}

/**
 * ── WHY AUTO-EXECUTE NEVER FIRED — fixed 21 Aug 2026 ────────────────────────
 *
 * autotrade.cycle() is fed from data/autoscan.json, and autoscan only ever
 * evaluates ONE strategy per market: the hydra primary, which is `fvg`
 * everywhere. Its 45 rows were 45 fvg rows, all `fire:false`.
 *
 * Meanwhile THIS file sweeps 975 combinations — 15 markets x 5 timeframes x 13
 * strategies — and had three eligible 2:1 setups on the board at the same
 * moment (NZD/USD bollinger, NAS100 ma_crossover, WTI ema_cross). Auto-execute
 * could not see any of them. It was structurally blind to 962 of the 975
 * combinations the bot scans, and could only ever trade fvg.
 *
 * That is the whole explanation for "auto execute still isn't executing
 * trades". This converts eligible setups into the ScanRow shape cycle()
 * consumes, so the executor sees everything the scanner finds. Every limit
 * still applies afterwards — RR floor, 1% sizing, news, dollar bias, cooldown,
 * spread, max positions — because those all live in cycle(), untouched.
 */
export function eligibleAsScanRows(scan: SetupScan): Array<Record<string, unknown>> {
  return scan.allSetups
    .filter((s) => s.eligible && s.tradableAtBroker && s.side !== undefined)
    .map((s) => ({
      symbol: s.symbol, label: s.market, key: s.key, tf: s.tf,
      price: s.price, candleTime: Date.now(),
      primary: s.strategy, primarySource: 'recent-best' as const,
      hydraOosR: s.histAvgR, hydraOosN: s.histTrades,
      signal: s.side, reason: s.reason,
      confluence: s.confluence, agreeing: s.agreeing,
      memoryVerdict: s.memoryVerdict,
      // Eligibility here already means: signalling, confluent, memory-allowed,
      // positive historical edge, >= MIN_SAMPLE trades, and >= the RR floor.
      fire: true, blockedBy: null,
      entry: s.entry, stop: s.stop, target: s.target, atr: s.atr,
      oandaInstrument: OANDA_MAP[s.symbol] ?? null,
      suggestedUnits: s.units,
      perStrategy: [],
    }));
}

export async function findSetups(baseCfg: BotConfig): Promise<SetupScan> {
  const ledger = readLedger();
  await refreshAccountNotional();
  const errors: string[] = [];
  const all: Setup[] = [];
  let checked = 0, signalling = 0;

  // market -> list of live signals across every timeframe (for top-down confluence)
  const liveByMarket = new Map<string, Array<{ tf: Tf; strategy: StrategyName; side: 'BUY' | 'SELL' }>>();
  const pending: Array<{ inst: typeof WATCHLIST[number]; tf: Tf; candles: Candle[]; A: number; name: StrategyName; sig: Signal }> = [];

  const t0 = Date.now();
  for (const inst of WATCHLIST) {
    // fetch all 5 timeframes for this market concurrently — the network was
    // never the bottleneck, but this keeps the wall clock down anyway.
    const fetched = await Promise.all(TIMEFRAMES.map(async (tf) => {
      try { return { tf, candles: closedOnly((await fetchCandles(inst.yahoo, tf, LIMIT[tf])).candles), err: null as string | null }; }
      catch (e) { return { tf, candles: [] as Candle[], err: (e as Error).message.slice(0, 90) }; }
    }));
    process.stdout.write(`  scanning ${inst.label} ... `);

    for (const { tf, candles, err } of fetched) {
      if (err) { errors.push(`${inst.label} ${tf}: ${err}`); continue; }
      if (candles.length < 60) { errors.push(`${inst.label} ${tf}: only ${candles.length} candles`); continue; }

      const A = atr14(candles);
      const last = candles[candles.length - 1]!;

      // ---- PASS 1: current signal from all 11 strategies on this market/tf ----
      const sigs = new Map<StrategyName, Signal>();
      for (const name of STRATEGY_NAMES) {
        const cfg: BotConfig = { ...baseCfg, symbol: inst.yahoo, interval: tf, strategy: name,
          quantity: inst.defaultUnits, maxPosition: inst.defaultUnits * 3 };
        sigs.set(name, runStrategy(name, candles, cfg));
        checked++;
      }
      const live = [...sigs.entries()].filter(([, s]) => s.action !== 'HOLD');
      if (live.length === 0 || !A) continue;

      for (const [name, sig] of live) {
        signalling++;
        const arr = liveByMarket.get(inst.key) ?? [];
        arr.push({ tf, strategy: name, side: sig.action as 'BUY' | 'SELL' });
        liveByMarket.set(inst.key, arr);
        pending.push({ inst, tf, candles, A, name, sig });
      }
    }
    console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
  console.log(`  measuring ${pending.length} live signal(s) against history...`);

  // ---- PASS 2: measure only the ones actually signalling ----
  {
    for (const { inst, tf, candles, A, name, sig } of pending) {
      {
        const last = candles[candles.length - 1]!;
        const cfg: BotConfig = { ...baseCfg, symbol: inst.yahoo, interval: tf, strategy: name,
          quantity: inst.defaultUnits, maxPosition: inst.defaultUnits * 3 };
        const rep = replay(candles, cfg, 'raw');
        const s = rep.summary;
        const n = s.completedTrades;
        const avgR = s.avgR ?? 0;

        // TOP-DOWN CONFLUENCE: any other strategy on this market agreeing on
        // direction, on ANY timeframe. A 4h and a 1h agreeing is the strongest
        // form of this and is exactly what the top-down method looks for.
        const marketLive = liveByMarket.get(inst.key) ?? [];
        const agree = marketLive.filter((x) => x.side === sig.action && !(x.tf === tf && x.strategy === name));
        const agreeing = agree.map((x) => `${x.strategy}@${x.tf}`);
        const tfsAgreeing = new Set(agree.map((x) => x.tf)).size;
        const filt = consult(sig, ledger);

        const dir = sig.action === 'BUY' ? 1 : -1;
        const entry = last.close;
        const stop = entry - dir * SL_ATR * A;
        // Per-strategy TP since .31 — this banner was still quoting the universal
        // 0.75R geometry, so an ma_crossover setup showed "make $326" when the
        // bot would actually target 1.5R (= "make $651"). Caught by Qasim.
        const target = entry + dir * tpAtrFor(name) * A;
        /**
         * SIZE FROM RISK, NOT NOTIONAL — fixed 21 Aug 2026.
         *
         * sizeFromNotional() sizes a position so its EXPOSURE equals the account,
         * which has nothing to do with the 1% rule. On a wide daily stop that is
         * wildly oversized: the WTI crude setup this page offered showed
         * "risk $11,084" on a £99k account — 8.3% of the balance, 8x the rule,
         * on a page whose whole job is telling Qasim whether a trade is worth
         * taking. Sizing here now mirrors autotrade exactly: units such that the
         * stop distance costs RISK_PER_TRADE of NAV, so the displayed risk and
         * reward are the numbers the bot would really put on.
         */
        const navUsdForSizing = accountNotionalUsd();
        const perUnitCost = (inst.oanda ?? '').startsWith('USD_') ? 1 / entry : 1;
        const riskPerUnit = Math.abs(entry - stop) * perUnitCost;
        const units = riskPerUnit > 0 && navUsdForSizing > 0
          ? Math.max(1, Math.floor((navUsdForSizing * RISK_PER_TRADE) / riskPerUnit))
          : sizeFromNotional(inst.key, entry, inst.defaultUnits);
        // USD-BASE pairs, not just USDJPY (audit 21 Aug): USD_CAD and USD_CHF
        // are also quoted with the dollar as BASE, so one unit costs `entry` of
        // quote currency, not one dollar. Treating them like EUR/USD mis-stated
        // their displayed risk by ~1.35x and ~0.88x. broker.sizingFor already
        // got this right via instrument.startsWith('USD_'); match it.
        const perUnit = (inst.oanda ?? '').startsWith('USD_') ? 1 / entry : 1;
        const riskUsd = Math.abs(entry - stop) * units * perUnit;
        const rewardUsd = Math.abs(target - entry) * units * perUnit;

        const sampleWeight = n / (n + 20);
        // agreement across separate timeframes counts double
        const confBoost = 1 + Math.min(agreeing.length, 4) * 0.1 + Math.min(tfsAgreeing, 3) * 0.15;
        const score = avgR * sampleWeight * confBoost;

        let blockedBy = '';
        // ── RR FLOOR — Qasim's rule, 21 Aug 2026 ─────────────────────────────
        // "You shouldn't be risking 1% to make 1%. Risk 1% to make 1.5% at
        // least." Any setup whose own geometry can't pay ≥1.5x what it risks is
        // NEVER offered as a trade. This does NOT stretch the short-TP
        // strategies' targets to 1.5R (measured: their winners peak ~0.8R, a
        // far TP just converts wins into stop-outs) — it excludes them from
        // being the trade. They still count as confluence voters for others.
        const rrFloor = 1.98;   // a true 1:2 (MIN_RR in autotrade.ts), float tolerance
        const rrHere = riskUsd > 0 ? rewardUsd / riskUsd : 0;
        if (rrHere < rrFloor) blockedBy = `RR ${rrHere.toFixed(2)} below the 1:2 floor — risk 1% to make 2%`;
        else if (agreeing.length === 0) blockedBy = 'no confluence — no other strategy agrees';
        else if (!filt.allow) blockedBy = 'memory gate veto';
        else if (n < MIN_SAMPLE) blockedBy = `only ${n} historical trades (need ${MIN_SAMPLE})`;
        else if (avgR <= 0) blockedBy = `historical edge is ${avgR.toFixed(3)}R — not positive`;

        all.push({
          market: inst.label, symbol: inst.yahoo, key: inst.key, tf, strategy: name,
          side: sig.action as 'BUY' | 'SELL',
          price: last.close, entry, stop, target, atr: A,
          riskUsd, rewardUsd, rr: riskUsd > 0 ? rewardUsd / riskUsd : 0, units,
          histTrades: n, histWinPct: s.winRatePct ?? 0, histAvgR: avgR, histNetUsd: s.netPnl,
          confluence: agreeing.length, agreeing,
          memoryVerdict: filt.allow ? 'allowed' : filt.reason.slice(0, 90),
          eligible: blockedBy === '', blockedBy,
          score, reason: sig.reason,
          tradableAtBroker: inst.oanda !== null,
        });
      }
    }
  }

  const eligible = all.filter((s) => s.eligible).sort((a, b) => b.score - a.score);
  const perMarketBest: Record<string, Setup | null> = {};
  for (const inst of WATCHLIST) {
    perMarketBest[inst.label] = eligible.find((s) => s.key === inst.key)
      ?? all.filter((s) => s.key === inst.key).sort((a, b) => b.score - a.score)[0]
      ?? null;
  }
  const bestTrade = eligible.find((s) => s.tradableAtBroker) ?? null;

  const out: SetupScan = {
    ranAt: new Date().toISOString(),
    combinationsChecked: checked, signalling,
    perMarketBest, bestTrade, allSetups: all.sort((a, b) => b.score - a.score).slice(0, 60),
    errors,
    note: 'Score = historical avg R x sample weight n/(n+20) x confluence boost. Small samples are deliberately penalised. Nothing here is an order.',
  };
  const p = path.join(__dirname, '..', 'data', 'setups.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(out, null, 1));
  return out;
}

export function renderSetups(s: SetupScan): string {
  const L = '='.repeat(112);
  const o: string[] = [L, ' SETUP FINDER — 7 markets x 5 timeframes x 11 strategies', L,
    ` Checked ${s.combinationsChecked} combinations · ${s.signalling} signalling right now · ${s.allSetups.filter(x => x.eligible).length} pass every gate`, ''];

  o.push(' BEST SETUP PER MARKET');
  o.push('-'.repeat(112));
  o.push(` ${'MARKET'.padEnd(9)}${'TF'.padEnd(5)}${'STRATEGY'.padEnd(17)}${'SIDE'.padEnd(6)}${'HIST'.padEnd(20)}${'CONF'.padEnd(6)}${'SCORE'.padEnd(8)}STATUS`);
  for (const [mkt, st] of Object.entries(s.perMarketBest)) {
    if (!st) { o.push(` ${mkt.padEnd(9)}— nothing signalling on any timeframe`); continue; }
    const hist = `${st.histAvgR >= 0 ? '+' : ''}${st.histAvgR.toFixed(2)}R n=${st.histTrades} ${st.histWinPct.toFixed(0)}%`;
    o.push(` ${mkt.padEnd(9)}${st.tf.padEnd(5)}${st.strategy.padEnd(17)}${st.side.padEnd(6)}${hist.padEnd(20)}${String(st.confluence).padEnd(6)}${st.score.toFixed(3).padEnd(8)}${st.eligible ? 'ELIGIBLE' : 'blocked: ' + st.blockedBy}`);
  }

  o.push('', ' BEST TRADE ON THE BOARD');
  o.push('-'.repeat(112));
  if (!s.bestTrade) {
    o.push(' None. No setup passes all gates (signalling + confluence + memory + positive edge + n>=10) on a tradable instrument.');
    o.push(' That is the correct answer when the board is quiet — it is not a failure.');
  } else {
    const b = s.bestTrade;
    // Display precision derived from the price itself rather than a hand-kept
    // list of market keys — that list silently missed every market added on
    // 21 Aug (silver, oil, US30, NAS100, USD/CAD...) and printed indices to
    // 5 decimals. FX quotes near 1 need 5dp, JPY near 150 needs 3, an index
    // in the thousands needs 2.
    const dp = b.entry >= 100 ? 2 : b.entry >= 20 ? 3 : b.entry >= 5 ? 4 : 5;
    o.push(` ${b.side} ${b.market} on the ${b.tf} — ${b.strategy}`);
    o.push(`   entry ${b.entry.toFixed(dp)}   stop ${b.stop.toFixed(dp)} (${SL_ATR}xATR)   target ${b.target.toFixed(dp)} (${tpAtrFor(b.strategy)}xATR)`);
    o.push(`   ${b.units} units → risk $${b.riskUsd.toFixed(2)} to make $${b.rewardUsd.toFixed(2)}   (${b.rr.toFixed(1)}:1)`);
    o.push(`   history: ${b.histAvgR >= 0 ? '+' : ''}${b.histAvgR.toFixed(3)}R over ${b.histTrades} trades, ${b.histWinPct.toFixed(0)}% win, net $${b.histNetUsd.toFixed(2)}`);
    o.push(`   agreeing: ${b.agreeing.join(', ') || 'none'}   memory: ${b.memoryVerdict}`);
    o.push(`   why: ${b.reason.slice(0, 150)}`);
  }
  if (s.errors.length) { o.push('', ' FEED ISSUES'); s.errors.slice(0, 6).forEach(e => o.push('   ' + e)); }
  o.push('', L, ' Paper only. Ranked by evidence, not by biggest number — small samples are penalised.', L);
  return o.join('\n');
}
