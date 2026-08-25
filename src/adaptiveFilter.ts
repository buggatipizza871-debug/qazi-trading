/**
 * adaptiveFilter.ts
 * The "brain" gate. Consulted ONLY in memory mode, AFTER the strategy fires
 * and BEFORE risk sizing. It reads ledger history and answers one question:
 * has this signal repeated a known bad pattern?
 *
 * Rules are deliberately simple, transparent, and derived only from recorded
 * closed trades — no curve fitting, no hidden weights:
 *
 *   V1  Direction rule: the last 3 closed trades for this symbol+strategy in
 *       this direction were ALL losses  -> veto.
 *   V2  Bucket rule: this symbol+strategy+direction bucket has >=3 losses,
 *       negative net P&L, and a win rate under 40%                 -> veto.
 *   V3  Hour rule: entries in this UTC hour for this symbol have >=3 losses,
 *       negative net P&L, and a win rate under 40%                 -> veto.
 *
 * Anything else is allowed. Every answer carries a plain-English reason.
 * replay:raw never calls this module.
 */

import { Signal } from './types';
import { LedgerRow } from './memory';

export interface FilterDecision {
  allow: boolean;
  rule: 'NONE' | 'V1_LOSS_STREAK' | 'V2_BAD_BUCKET' | 'V3_BAD_HOUR' | 'PROBE';
  reason: string;
}

/** After this many consecutive vetoes of one bucket, allow a probe trade so the
 *  brain can gather fresh evidence instead of blacklisting a setup forever. */
export const PROBE_AFTER_VETOES = 5;

export function consult(signal: Signal, ledger: LedgerRow[]): FilterDecision {
  if (signal.action === 'HOLD') return { allow: false, rule: 'NONE', reason: 'HOLD — nothing to filter.' };

  const dir = signal.action === 'BUY' ? 'LONG' : 'SHORT';
  const strategy = signal.strategy ?? 'unknown';

  // Probe logic: count consecutive VETO rows for this bucket since its last
  // non-veto ledger event. A permanent blacklist can never re-learn; a probe
  // every PROBE_AFTER_VETOES vetoes keeps the evidence flowing.
  let consecVetoes = 0;
  for (let i = ledger.length - 1; i >= 0; i--) {
    const r = ledger[i]!;
    if (r.symbol !== signal.symbol || r.strategy !== strategy) continue;
    /**
     * DIRECTION ATTRIBUTION — fixed 19 Aug 2026 (stress test round 2, HIGH).
     * A CLOSE row's `action` is the EXIT side: a LONG closes with SELL. The old
     * code read close rows as `action==='BUY' → LONG`, i.e. backwards — so a
     * LONG probe's close (a SELL row) was misread as SHORT and skipped, the
     * veto counter never reset, and after 5 vetoes the bucket became a
     * PERMANENT probe: every subsequent signal was allowed forever. Observed
     * live (GBP/USD fired as "ALLOWED (PROBE)" indefinitely). VETO rows store
     * the SIGNAL side in the reason, so those were already right.
     */
    const rowDir = r.outcome === 'VETO'
      ? (r.reason.startsWith('BUY') ? 'LONG' : 'SHORT')
      : r.outcome === 'OPEN'
        ? (r.action === 'BUY' ? 'LONG' : 'SHORT')          // open rows store the entry side
        : (r.action === 'SELL' ? 'LONG' : 'SHORT');        // close rows store the exit side
    if (rowDir !== dir) continue;
    if (r.outcome === 'VETO') consecVetoes++;
    else break;
  }
  const probeDue = consecVetoes >= PROBE_AFTER_VETOES;
  // close rows for this symbol+strategy; a LONG closes with SELL and vice versa
  const closes = ledger.filter(r =>
    r.symbol === signal.symbol && r.strategy === strategy &&
    (r.outcome === 'WIN' || r.outcome === 'LOSS' || r.outcome === 'FLAT'));
  const sameDir = closes.filter(r => (r.action === 'SELL' ? 'LONG' : 'SHORT') === dir);

  // V1: last 3 same-direction closes all losses
  const last3 = sameDir.slice(-3);
  if (last3.length === 3 && last3.every(r => r.pnl < 0)) {
    if (probeDue) return {
      allow: true, rule: 'PROBE',
      reason: `PROBE — this ${dir} on ${signal.symbol} via ${strategy} matches a recorded weak pattern, but it has been vetoed ${consecVetoes} times in a row. Allowing one probe trade to refresh the evidence.`,
    };
    return {
      allow: false, rule: 'V1_LOSS_STREAK',
      reason: `VETO — the last 3 ${dir} trades on ${signal.symbol} via ${strategy} all lost ` +
        `(${last3.map(r => r.pnl.toFixed(4)).join(', ')}). learnings.md warned about this setup; not repeating it.`,
    };
  }

  // V2: bucket stats
  if (sameDir.length >= 3) {
    const losses = sameDir.filter(r => r.pnl < 0).length;
    const net = sameDir.reduce((s, r) => s + r.pnl, 0);
    const winRate = (sameDir.length - losses) / sameDir.length;
    if (losses >= 3 && net < 0 && winRate < 0.4) {
      if (probeDue) return {
        allow: true, rule: 'PROBE',
        reason: `PROBE — ${dir}s on ${signal.symbol} via ${strategy} are a recorded weak bucket, but after ${consecVetoes} consecutive vetoes one probe trade is allowed to refresh the evidence.`,
      };
      return {
        allow: false, rule: 'V2_BAD_BUCKET',
        reason: `VETO — ${dir}s on ${signal.symbol} via ${strategy} are ${losses}/${sameDir.length} losers, ` +
          `net ${net.toFixed(4)}, win rate ${(winRate * 100).toFixed(0)}%. This is a recorded weak setup.`,
      };
    }
  }

  // V3: bad-hour rule. DIRECTION-AWARE since 20 Aug 2026 — the SPX short losses
  // at 14:00 UTC were poisoning hour 14 for LONGS too, and the AUD close-time
  // losses taught "01:00 is bad" for everything. A close row's action is the
  // EXIT side, so same-direction closes are action === opposite of this signal.
  const hour = new Date(signal.candleCloseTime).getUTCHours();
  const exitSide = signal.action === 'BUY' ? 'SELL' : 'BUY';
  const hourRows = ledger.filter(r => r.symbol === signal.symbol &&
    (r.outcome === 'WIN' || r.outcome === 'LOSS') && r.action === exitSide &&
    new Date(r.timestamp).getUTCHours() === hour);
  if (hourRows.length >= 3) {
    const losses = hourRows.filter(r => r.pnl < 0).length;
    const net = hourRows.reduce((s, r) => s + r.pnl, 0);
    const winRate = (hourRows.length - losses) / hourRows.length;
    if (losses >= 3 && net < 0 && winRate < 0.4) {
      if (probeDue) return {
        allow: true, rule: 'PROBE',
        reason: `PROBE — the ${String(hour).padStart(2, '0')}:00 UTC hour on ${signal.symbol} is a recorded bad hour, but after ${consecVetoes} consecutive vetoes one probe trade is allowed to refresh the evidence.`,
      };
      return {
        allow: false, rule: 'V3_BAD_HOUR',
        reason: `VETO — the ${String(hour).padStart(2, '0')}:00 UTC hour on ${signal.symbol} is ` +
          `${losses}/${hourRows.length} losers, net ${net.toFixed(4)}. Recorded bad hour; skipping.`,
      };
    }
  }

  return {
    allow: true, rule: 'NONE',
    reason: `ALLOWED — no recorded losing pattern matches this ${dir} on ${signal.symbol} via ${strategy} ` +
      `(${closes.length} prior closes consulted).`,
  };
}
