/**
 * report.ts
 * Terminal rendering only. No decisions are made here.
 */

import { BotConfig, Candle, Signal, RiskDecision, DecisionRecord } from './types';
import { FetchResult, MarketDataError } from './market';
import { ReplayResult, MIN_TRADES_FOR_PATTERNS } from './replay';

const LINE = '='.repeat(78);
const THIN = '-'.repeat(78);

function ts(ms: number): string {
  if (!ms) return '—';
  // Binance close times land on .999; drop milliseconds entirely so the
  // column never truncates mid-timestamp.
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

function num(x: number | null, dp = 2): string {
  if (x === null || !Number.isFinite(x)) return 'n/a';
  return x.toFixed(dp);
}

function pad(s: string, w: number): string {
  return s.length >= w ? s.slice(0, w) : s + ' '.repeat(w - s.length);
}
function padL(s: string, w: number): string {
  return s.length >= w ? s.slice(0, w) : ' '.repeat(w - s.length) + s;
}

function header(title: string, cfg: BotConfig, fetched: FetchResult, candles: Candle[]): string {
  const first = candles[0];
  const last = candles[candles.length - 1];
  return [
    LINE,
    ` ${title}`,
    LINE,
    ` Mode              PAPER ONLY — simulated fills, no broker, no API key, no real money`,
    ` Symbol/interval   ${cfg.symbol} ${cfg.interval}`,
    ` Strategy          ${cfg.strategy}` + (cfg.strategy === 'ma_crossover' ? ` (${cfg.fastPeriod}/${cfg.slowPeriod} SMA cross)` : ''),
    ` Risk              quantity ${cfg.quantity} per order, max absolute position ${cfg.maxPosition}`,
    ` Data source       ${fetched.source.includes('oanda') ? 'OANDA v20 PRACTICE feed' : fetched.source.includes('yahoo') ? 'Yahoo Finance chart API' : 'Binance public klines'} (real market candles, read-only)`,
    ` Candles requested ${cfg.limit}`,
    ` Closed candles    ${candles.length}` +
      (first && last ? `  (${ts(first.openTime)} -> ${ts(last.closeTime)})` : ''),
    ` Fetched at        ${ts(fetched.fetchedAtMs)}`,
    LINE,
  ].join('\n');
}

export function renderMarketError(err: MarketDataError, cfg: BotConfig): string {
  return [
    LINE,
    ' SCAN ABORTED — REAL MARKET DATA UNAVAILABLE',
    LINE,
    ` Symbol/interval   ${cfg.symbol} ${cfg.interval}`,
    ` Reason            ${err.message}`,
    '',
    ' No candles were invented and no result is being reported. Fix the connection',
    ' or the symbol and run again.',
    LINE,
  ].join('\n');
}

export function renderScan(
  cfg: BotConfig,
  fetched: FetchResult,
  candles: Candle[],
  signal: Signal,
  decision: RiskDecision,
  record: DecisionRecord,
): string {
  const d = signal.detail;
  const out: string[] = [];
  out.push(header('SCAN — one cycle on the latest closed candle', cfg, fetched, candles));
  out.push(' CANDLE UNDER TEST');
  out.push(`   Close time      ${ts(signal.candleCloseTime)}`);
  out.push(`   Close price     ${num(signal.price)}`);
  out.push('');
  out.push(' MOVING AVERAGES');
  out.push(`   ${pad(`MA${d.fastPeriod} now`, 16)}${num(signal.fastMa)}     ` +
           `${pad(`MA${d.fastPeriod} prev`, 16)}${num(d.prevFastMa)}`);
  out.push(`   ${pad(`MA${d.slowPeriod} now`, 16)}${num(signal.slowMa)}     ` +
           `${pad(`MA${d.slowPeriod} prev`, 16)}${num(d.prevSlowMa)}`);
  out.push('');
  out.push(' STRATEGY');
  out.push(`   Signal          ${signal.action}`);
  out.push(`   Why             ${wrap(signal.reason, 68, 19)}`);
  out.push('');
  out.push(' RISK');
  out.push(`   Verdict         ${decision.approved ? 'APPROVED' : 'REJECTED'}`);
  out.push(`   Quantity        ${decision.quantity}`);
  out.push(`   Position        ${decision.positionBefore} -> ${decision.positionAfter} ` +
           `(cap ${decision.maxPosition})`);
  out.push(`   Why             ${wrap(decision.reason, 68, 19)}`);
  out.push('');
  out.push(' EXECUTION');
  out.push(`   Outcome         ${record.outcome}` +
    (record.outcome === 'ORDER'
      ? ` — paper order simulated at ${num(record.price)}, position now ${record.positionAfter}`
      : ' — nothing was placed'));
  out.push(LINE);
  out.push(' Every run starts from a flat position because this version has no memory.');
  out.push(LINE);
  return out.join('\n');
}

export function renderReplay(
  cfg: BotConfig,
  fetched: FetchResult,
  candles: Candle[],
  r: ReplayResult,
): string {
  const s = r.summary;
  const out: string[] = [];
  const title = r.mode === 'memory'
    ? 'REPLAY:MEMORY — brain-gated replay (ledger + learnings consulted and written)'
    : 'REPLAY:RAW — honest baseline, memory IGNORED';
  out.push(header(title, cfg, fetched, candles));
  out.push(` Strategy file     ${cfg.strategy}${cfg.sparams ? ' ' + JSON.stringify(cfg.sparams) : ''}`);
  out.push(` Exit model        bracket: stop 1.5xATR14, target 3.0xATR14 (2:1), stop-first on ties`);
  out.push(` Costs             round-turn spread charged per trade (0.8p EURUSD, 1.0p GBPUSD, 0.9p USDJPY, 1.2p AUDUSD, $0.40 gold, 0.5pt S&P)`);
  out.push(r.mode === 'memory'
    ? ` Memory            ACTIVE — ${r.vetoes} veto(es) this run; every open/close/veto appended to data/ledger.csv; a lesson written to data/learnings.md per close`
    : ` Memory            IGNORED — this is the raw strategy with no filtering (baseline)`);
  out.push(` Window            ${ts(s.windowStart)} -> ${ts(s.windowEnd)}`);
  out.push(` Candles           ${s.candlesInWindow} closed, ${s.candlesEvaluated} evaluated ` +
           `(first ${cfg.slowPeriod} skipped, not enough history)`);
  out.push(LINE);
  out.push('');
  out.push(' TRADE-BY-TRADE');
  out.push(THIN);

  if (r.trades.length === 0) {
    out.push('   No completed round-trip trades in this window.');
    out.push(`   Signals seen: ${s.buySignals} BUY, ${s.sellSignals} SELL, ${s.holds} HOLD.`);
    out.push(`   Orders filled: ${s.ordersFilled}. Risk skips: ${s.skips}.`);
  } else {
    out.push(
      '   ' + pad('#', 4) + pad('DIR', 6) + pad('QTY', 9) +
      pad('ENTRY TIME', 21) + padL('ENTRY', 11) + padL('EXIT', 11) +
      padL('BARS', 6) + padL('PNL', 12) + padL('PNL%', 9),
    );
    out.push('   ' + THIN.slice(3));
    for (const t of r.trades) {
      out.push(
        '   ' + pad(String(t.n), 4) + pad(t.direction, 6) + pad(String(t.quantity), 9) +
        pad(ts(t.entryTime), 21) + padL(num(t.entryPrice), 11) + padL(num(t.exitPrice), 11) +
        padL(String(t.barsHeld), 6) + padL(num(t.pnl, 4), 12) + padL(num(t.pnlPct, 3), 9),
      );
    }
  }

  out.push('');
  out.push(THIN);
  out.push(' SUMMARY METRICS');
  out.push(THIN);
  const rows: Array<[string, string]> = [
    ['BUY signals', String(s.buySignals)],
    ['SELL signals', String(s.sellSignals)],
    ['HOLD candles', String(s.holds)],
    ['Paper orders filled', String(s.ordersFilled)],
    ['Risk skips', String(s.skips)],
    ['Completed round trips', String(s.completedTrades)],
    ['Wins / losses / flat', `${s.wins} / ${s.losses} / ${s.breakEven}`],
    ['Win rate', s.winRatePct === null ? 'n/a' : `${num(s.winRatePct)}%`],
    ['Net P&L (USD)', num(s.netPnl, 2)],
    ['Average R per trade', num(s.avgR, 3)],
    ['Gross profit', num(s.grossProfit, 4)],
    ['Gross loss', num(s.grossLoss, 4)],
    ['Profit factor', s.profitFactor === null ? 'n/a (no losing trades)' : num(s.profitFactor, 3)],
    ['Average win', num(s.avgWin, 4)],
    ['Average loss', num(s.avgLoss, 4)],
    ['Largest win', num(s.largestWin, 4)],
    ['Largest loss', num(s.largestLoss, 4)],
    ['Expectancy per trade', num(s.expectancy, 4)],
    ['Max consecutive losses', String(s.maxConsecutiveLosses)],
    ['Spread paid (USD)', num(r.costPaidUsd, 2)],
    ['Exits via stop-loss', String(r.stopLossHits)],
    ['Exits via take-profit', String(r.takeProfitHits)],
    ['Open position at end', String(s.openPositionAtEnd)],
  ];
  for (const [k, v] of rows) out.push('   ' + pad(k, 26) + v);

  out.push('');
  out.push(THIN);
  out.push(' REPEATED WEAK SETUPS');
  out.push(THIN);
  if (r.weakSetups.length === 0) {
    out.push('   ' + wrap(r.patternNote, 72, 3));
  } else {
    out.push('   ' + wrap(r.patternNote, 72, 3));
    out.push('');
    out.push('   ' + pad('BUCKET', 40) + padL('TRADES', 8) + padL('LOSSES', 8) + padL('NET P&L', 12));
    out.push('   ' + THIN.slice(3));
    for (const f of r.weakSetups) {
      out.push('   ' + pad(f.label, 40) + padL(String(f.occurrences), 8) +
        padL(String(f.losses), 8) + padL(num(f.netPnl, 4), 12));
    }
  }

  if (r.mode === 'memory' && r.vetoes > 0) {
    out.push('');
    out.push(THIN);
    out.push(' MEMORY VETOES');
    out.push(THIN);
    for (const v of r.vetoReasons.slice(0, 10)) out.push('   ' + wrap(v, 72, 3));
    if (r.vetoes > r.vetoReasons.length) out.push(`   ...and ${r.vetoes - r.vetoReasons.length} more (all in ledger.csv).`);
  }
  out.push('');
  out.push(LINE);
  out.push(' These are the actual results of replaying this strategy over these real candles.');
  out.push(' Nothing was filtered out, no parameters were searched, and no period was excluded.');
  out.push(` Pattern claims require at least ${MIN_TRADES_FOR_PATTERNS} completed trades.`);
  out.push(LINE);
  return out.join('\n');
}

/** Soft-wrap long reason strings so the terminal output stays readable. */
function wrap(text: string, width: number, indent: number): string {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > width) { lines.push(cur.trim()); cur = w; }
    else cur += ' ' + w;
  }
  if (cur.trim()) lines.push(cur.trim());
  return lines.join('\n' + ' '.repeat(indent));
}
