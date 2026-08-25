/**
 * stratreport.ts
 * Performance of every strategy across every market — the data behind the
 * strategy graph. Each of the 11 strategies is replayed on all 7 markets on
 * its natural timeframe, and the results are pooled.
 * Pure measurement: no orders, no memory writes.
 */
import * as fs from 'fs'; import * as path from 'path';
import { BotConfig } from './types';
import { fetchCandles, closedOnly } from './market';
import { STRATEGY_NAMES, StrategyName } from './strategies';
import { replay } from './replay';
import { WATCHLIST } from './autoscan';

export interface StratRow {
  strategy: string; trades: number; wins: number; winPct: number;
  netUsd: number; avgR: number; profitFactor: number | null;
  bestMarket: string; bestNet: number; worstMarket: string; worstNet: number;
  perMarket: Array<{ market: string; trades: number; netUsd: number; avgR: number }>;
}
export interface StratReport {
  ranAt: string; timeframe: string; rows: StratRow[]; note: string;
  /** Real demo-broker fills only, from the 19 Aug 2026 reset onward. The number that matters. */
  live: LiveStratRow[];
  liveNote: string;
}

/**
 * LIVE scorecard — added 19 Aug 2026 at Qasim's request ("strat profitability
 * should work if the strat has been tested in live trades... nothing on past
 * data"). Reads ONLY broker fills from the ledger, which was reset the same
 * day, so every number here is a real demo-broker execution from the fresh
 * record onward. Backtest numbers stay in `rows` below and are labelled as
 * such; these two must never be pooled.
 */
export interface LiveStratRow {
  strategy: string; trades: number; wins: number; losses: number;
  netPnl: number; winPct: number;
  firstTrade: string | null; lastTrade: string | null;
}
export function liveStratReport(): LiveStratRow[] {
  const p = path.join(__dirname, '..', 'data', 'ledger.csv');
  let txt = '';
  try { txt = fs.readFileSync(p, 'utf8'); } catch { return []; }
  /**
   * LEGS ARE NOT TRADES — 19 Aug 2026 (Qasim: "no it counts as one trade").
   * The TP1/TP2/TP3 ladder opens three broker tickets for ONE decision, so
   * counting rows tripled the trade count and made one −$528 loss read as
   * three losses. Ledger rows are first grouped into POSITIONS — same symbol,
   * same strategy, closes within the same 30-minute bucket — and each group
   * scores as a single trade whose P&L is the sum of its legs. A position that
   * scratches one leg and wins the runner nets out correctly instead of
   * counting as one loss and one win.
   */
  interface Leg { t: string; strat: string; sym: string; pnl: number; reason: string }
  const legs: Leg[] = [];
  for (const line of txt.split('\n').slice(1)) {
    if (!line.trim()) continue;
    const cols = line.split(',');
    const mode = cols[6] ?? '', outcome = cols[7] ?? '';
    if (mode !== 'demo-broker' || (outcome !== 'WIN' && outcome !== 'LOSS' && outcome !== 'FLAT')) continue;
    const reason = cols.slice(5).join(',');
    const m = /\[(\w+)\]/.exec(reason) ?? /·\s*(\w+)\s+(?:15m|30m|1h|4h|1d)/.exec(reason);
    legs.push({ t: cols[0]!, strat: m?.[1] ?? 'unknown', sym: cols[1]!, pnl: Number(cols[cols.length - 1] ?? 0), reason });
  }
  // group legs into positions
  const groups = new Map<string, { t: string; strat: string; pnl: number }>();
  for (const l of legs) {
    // Group by the ladder's shared group id when present (`grp XYZ` in the
    // reason). Legs of one position keep that tag no matter how far apart they
    // close, which fixes the runner-vs-TP1 split the 30-min bucket caused.
    // Legacy rows with no tag fall back to the old symbol+bucket key.
    const gm = /grp\s+(\S+)/.exec(l.reason ?? '');
    // Legacy rows (pre-grp era, 19-20 Aug) fall back to symbol+strategy+UTC-DAY.
    // The old 30-min bucket split one GBP ladder into 2-3 "trades" because its
    // TP legs closed at 08:17, 09:21 and 17:46 (found 21 Aug — "our recent
    // trades are quite confusing"). In the legacy era there was never more than
    // one position per symbol+strategy per day, so day-bucketing is exact for
    // that data; every row written since carries a grp tag and never falls here.
    const bucket = l.t.slice(0, 10);
    const key = gm ? `grp:${gm[1]}` : `${l.sym}|${l.strat}|${bucket}`;
    const g = groups.get(key);
    if (g) { g.pnl += l.pnl; if (l.t > g.t) g.t = l.t; }
    else groups.set(key, { t: l.t, strat: l.strat, pnl: l.pnl });
  }
  const by = new Map<string, LiveStratRow>();
  for (const g of groups.values()) {
    const row = by.get(g.strat) ?? { strategy: g.strat, trades: 0, wins: 0, losses: 0, netPnl: 0, winPct: 0, firstTrade: null, lastTrade: null };
    row.trades++; row.netPnl += g.pnl;
    if (g.pnl > 0) row.wins++; else if (g.pnl < 0) row.losses++;
    row.firstTrade ??= g.t; row.lastTrade = g.t;
    by.set(g.strat, row);
  }
  return [...by.values()].map((r) => ({ ...r, winPct: r.trades ? (100 * r.wins) / r.trades : 0, netPnl: Math.round(r.netPnl * 100) / 100 }))
    .sort((a, b) => b.netPnl - a.netPnl);
}

export async function strategyReport(baseCfg: BotConfig, tf = '1h'): Promise<StratReport> {
  // fetch each market once, reuse for all 11 strategies
  const data = await Promise.all(WATCHLIST.map(async (inst) => {
    try { return { inst, candles: closedOnly((await fetchCandles(inst.yahoo, tf, 1500)).candles) }; }
    catch { return { inst, candles: [] }; }
  }));

  const rows: StratRow[] = [];
  for (const name of STRATEGY_NAMES) {
    let trades = 0, wins = 0, netUsd = 0, rSum = 0, gp = 0, gl = 0;
    const perMarket: StratRow['perMarket'] = [];
    for (const { inst, candles } of data) {
      if (candles.length < 250) continue;
      const cfg: BotConfig = { ...baseCfg, symbol: inst.yahoo, interval: tf, strategy: name,
        quantity: inst.defaultUnits, maxPosition: inst.defaultUnits * 3 };
      const r = replay(candles, cfg, 'raw');
      const s = r.summary;
      trades += s.completedTrades; wins += s.wins; netUsd += s.netPnl;
      gp += s.grossProfit; gl += s.grossLoss;
      rSum += r.trades.reduce((a, t) => a + t.r, 0);
      perMarket.push({ market: inst.label, trades: s.completedTrades, netUsd: Number(s.netPnl.toFixed(2)), avgR: Number((s.avgR ?? 0).toFixed(3)) });
    }
    const sorted = [...perMarket].sort((a, b) => b.netUsd - a.netUsd);
    rows.push({
      strategy: name, trades, wins,
      winPct: trades ? Number((100 * wins / trades).toFixed(1)) : 0,
      netUsd: Number(netUsd.toFixed(2)),
      avgR: trades ? Number((rSum / trades).toFixed(3)) : 0,
      profitFactor: gl > 0 ? Number((gp / gl).toFixed(2)) : null,
      bestMarket: sorted[0]?.market ?? '—', bestNet: sorted[0]?.netUsd ?? 0,
      worstMarket: sorted[sorted.length - 1]?.market ?? '—', worstNet: sorted[sorted.length - 1]?.netUsd ?? 0,
      perMarket,
    });
  }
  rows.sort((a, b) => b.avgR - a.avgR);
  const out: StratReport = { ranAt: new Date().toISOString(), timeframe: tf, rows,
    note: 'BACKTEST section: each strategy replayed on all 7 markets, real candles. Context only — never pool with live.',
    live: liveStratReport(),
    liveNote: 'LIVE section: real broker fills since the 19 Aug 2026 reset. This is the record that decides anything.' };
  const p = path.join(__dirname, '..', 'data', 'strategy-report.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(out, null, 1));
  return out;
}
