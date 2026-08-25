/**
 * shadowresolver.ts — scores the gates against reality. Added 20 Aug 2026.
 *
 * The setup journal records every BLOCKED setup with the exact levels it would
 * have traded (the "shadow"). Until tonight NOTHING resolved them — 49 shadow
 * rows sat at resolved:false while the one manually-checked case showed the
 * memory gate had saved a full 1R. Evidence was being thrown away.
 *
 * This walks unresolved shadows, replays them against the candles that came
 * after (same bracket logic as everywhere: stop-first, gap-through at open),
 * writes realisedR back into the journal, and maintains data/gate-scorecard.json:
 * per gate (memory / confluence), how many setups it blocked and what those
 * setups WOULD have returned. A gate whose blocked trades were net winners is
 * costing money and the scorecard will say so in plain numbers.
 *
 * Runs from the autoscan tick. Read-only against the broker (candles only).
 */
import * as fs from 'fs';
import * as path from 'path';
import { fetchCandles, closedOnly } from './market';

const DATA = path.join(__dirname, '..', 'data');
const JOURNAL = path.join(DATA, 'setup-journal.jsonl');
const SCORECARD = path.join(DATA, 'gate-scorecard.json');
const SL_ATR_TP = 3.0 / 1.5;   // target is 2R when stop is 1R of ATR-risk (3xATR vs 1.5xATR)
const MAX_AGE_MS = 7 * 86_400_000;   // stop chasing shadows older than a week

interface Shadow {
  blockedBy: string; side: string; entry: number; stop: number; target: number;
  oanda: string | null; resolved: boolean; realisedR: number | null;
}
interface JRow { at: string; market: string; tf: string; shadow?: Shadow | null; [k: string]: unknown }

const TF_MS: Record<string, number> = { '15m': 9e5, '30m': 18e5, '1h': 36e5, '4h': 144e5, '1d': 864e5 };

export async function resolveShadows(maxToResolve = 20): Promise<{ resolved: number; scorecard: Record<string, unknown> }> {
  let lines: string[];
  try { lines = fs.readFileSync(JOURNAL, 'utf8').split('\n'); } catch { return { resolved: 0, scorecard: {} }; }

  const rows: (JRow | string)[] = lines.map((l) => {
    if (!l.trim()) return l;
    try { return JSON.parse(l) as JRow; } catch { return l; }
  });

  let resolved = 0;
  const candleCache = new Map<string, Awaited<ReturnType<typeof fetchCandles>>['candles']>();

  for (const row of rows) {
    if (resolved >= maxToResolve) break;
    if (typeof row === 'string') continue;
    const sh = row.shadow;
    if (!sh || sh.resolved || sh.entry == null || sh.stop == null || sh.target == null) continue;
    const born = Date.parse(row.at);
    if (!Number.isFinite(born)) continue;
    if (Date.now() - born > MAX_AGE_MS) { sh.resolved = true; sh.realisedR = null; continue; }
    // need at least a few bars after the setup to judge
    const tfMs = TF_MS[row.tf] ?? 36e5;
    if (Date.now() - born < tfMs * 2) continue;

    // journal rows store the market KEY (e.g. 'SPX'); map to the fetchable symbol
    const KEY2Y: Record<string, string> = {
      EURUSD: 'EURUSD=X', GBPUSD: 'GBPUSD=X', USDJPY: 'USDJPY=X', AUDUSD: 'AUDUSD=X',
      DXY: 'DX-Y.NYB', GOLD: 'GC=F', SPX: '^GSPC',
      SILVER: 'SI=F', WTI: 'CL=F', BRENT: 'BZ=F', US30: '^DJI', NAS100: '^NDX', USDCAD: 'USDCAD=X', USDCHF: 'USDCHF=X', NZDUSD: 'NZDUSD=X',
    };
    const symbol = String(row['symbol'] ?? KEY2Y[row.market] ?? row.market);
    const key = `${symbol}|${row.tf}`;
    let cs = candleCache.get(key);
    if (!cs) {
      try { cs = closedOnly((await fetchCandles(symbol, row.tf, 400)).candles); candleCache.set(key, cs); }
      catch { continue; }
    }
    const after = cs.filter((c) => c.openTime > born);
    if (!after.length) continue;

    const dir = sh.side === 'BUY' ? 1 : -1;
    const risk = Math.abs(sh.entry - sh.stop);
    if (!(risk > 0)) { sh.resolved = true; sh.realisedR = null; continue; }
    let r: number | null = null;
    for (const c of after) {
      const hitStop = dir === 1 ? c.low <= sh.stop : c.high >= sh.stop;
      const hitTgt = dir === 1 ? c.high >= sh.target : c.low <= sh.target;
      if (hitStop) { const px = dir === 1 ? Math.min(c.open, sh.stop) : Math.max(c.open, sh.stop); r = ((px - sh.entry) * dir) / risk; break; }
      if (hitTgt) { const px = dir === 1 ? Math.max(c.open, sh.target) : Math.min(c.open, sh.target); r = ((px - sh.entry) * dir) / risk; break; }
    }
    if (r === null) {
      const last = after[after.length - 1]!;
      // unresolved after 40+ bars: mark-to-market and close the book on it
      if (after.length < 40) continue;
      r = ((last.close - sh.entry) * dir) / risk;
    }
    sh.resolved = true; sh.realisedR = Math.round(r * 1000) / 1000;
    resolved++;
  }

  if (resolved > 0) {
    const out = rows.map((r2) => typeof r2 === 'string' ? r2 : JSON.stringify(r2)).join('\n');
    const tmp = JOURNAL + '.tmp';
    fs.writeFileSync(tmp, out); fs.renameSync(tmp, JOURNAL);
  }

  // scorecard: per gate family, what did blocking cost or save?
  //
  // ── DEDUPE — critical, added 21 Aug 2026 ────────────────────────────────
  // Autoscan runs every 15 minutes and re-journals the SAME blocked setup on
  // every cycle until it expires. Counting rows therefore counted one market
  // move dozens of times: 73 "resolved" rows were really 14 distinct setups,
  // and three SPX 4h shorts contributed 52 of them at +2R each — +104R of a
  // headline "+110R the gate cost you". The scorecard read "gate is COSTING
  // money — review it" and nearly got the memory gate switched off on the
  // strength of one afternoon's SPX drop counted 52 times.
  // A setup is now identified by market + timeframe + side + entry (4dp) and
  // scores ONCE, using its first resolution. Correlated evidence is not
  // evidence; this is the same independence trap as the overfitting work.
  const seen = new Set<string>();
  const per: Record<string, { blocked: number; resolvedN: number; sumR: number; saved: number; cost: number }> = {};
  for (const row of rows) {
    if (typeof row === 'string') continue;
    const sh = row.shadow;
    if (!sh) continue;
    const ident = `${row.market}|${row.tf}|${sh.side}|${Number(sh.entry).toFixed(4)}`;
    if (seen.has(ident)) continue;
    seen.add(ident);
    const fam = String(sh.blockedBy).split(':')[0] ?? 'unknown';
    const p = per[fam] ?? (per[fam] = { blocked: 0, resolvedN: 0, sumR: 0, saved: 0, cost: 0 });
    p.blocked++;
    if (sh.resolved && sh.realisedR !== null) {
      p.resolvedN++; p.sumR += sh.realisedR;
      if (sh.realisedR < 0) p.saved += -sh.realisedR; else p.cost += sh.realisedR;
    }
  }
  const scorecard = {
    updatedAt: new Date().toISOString(),
    note: 'What each gate BLOCKED and what those setups would have returned. sumR < 0 means the gate is saving money; sumR > 0 means it is costing money. Judge nothing under 20 resolved.',
    gates: Object.fromEntries(Object.entries(per).map(([k, v]) => [k, {
      blocked: v.blocked, resolved: v.resolvedN,
      wouldHaveReturnedR: Math.round(v.sumR * 1000) / 1000,
      savedR: Math.round(v.saved * 1000) / 1000, costR: Math.round(v.cost * 1000) / 1000,
      verdict: v.resolvedN < 20 ? 'insufficient data' : v.sumR < 0 ? 'gate is EARNING its keep' : 'gate is COSTING money — review it',
    }])),
  };
  try {
    const tmp = SCORECARD + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(scorecard, null, 1)); fs.renameSync(tmp, SCORECARD);
  } catch { /* best effort */ }
  return { resolved, scorecard };
}
