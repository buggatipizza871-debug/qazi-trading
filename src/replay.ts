/**
 * replay.ts
 * Raw replay over a lookback window of REAL candles.
 *
 * "raw" means exactly that: every candle in the window is fed to the same
 * strategy -> risk -> paper-execution chain the live scan uses, with no
 * filtering, no parameter search, no exclusion of bad periods, and no
 * adjustment based on what the results turn out to be.
 *
 * Losing results are reported as losing results.
 */

import { Candle, BotConfig, DecisionRecord, PaperOrder } from './types';
import { runStrategy, StrategyName } from './strategies';
import { assess } from './risk';
import { PaperBroker } from './execution';
import { consult } from './adaptiveFilter';
import { LedgerRow, appendLedger, appendLearning, composeLesson, readLedger } from './memory';

export type ReplayMode = 'raw' | 'memory';

export interface RoundTrip {
  n: number;
  direction: 'LONG' | 'SHORT';
  quantity: number;
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  exitPrice: number;
  /** Quote-currency profit/loss for this round trip. */
  pnl: number;
  /** Percentage move captured, signed by direction. */
  pnlPct: number;
  barsHeld: number;
  /** P&L expressed in risk units (R) — currency-free, matches how hydra was validated. */
  r: number;
}

export interface ReplaySummary {
  candlesInWindow: number;
  candlesEvaluated: number;
  windowStart: number;
  windowEnd: number;
  buySignals: number;
  sellSignals: number;
  holds: number;
  ordersFilled: number;
  skips: number;
  completedTrades: number;
  wins: number;
  losses: number;
  breakEven: number;
  winRatePct: number | null;
  netPnl: number;
  grossProfit: number;
  grossLoss: number;
  profitFactor: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  largestWin: number | null;
  largestLoss: number | null;
  expectancy: number | null;
  avgR: number | null;
  maxConsecutiveLosses: number;
  openPositionAtEnd: number;
}

export interface WeakSetupFlag {
  label: string;
  occurrences: number;
  losses: number;
  netPnl: number;
}

export interface ReplayResult {
  trades: RoundTrip[];
  summary: ReplaySummary;
  decisions: DecisionRecord[];
  weakSetups: WeakSetupFlag[];
  /** Plain-English statement about pattern detection, always populated. */
  patternNote: string;
  mode: ReplayMode;
  stopLossHits: number; takeProfitHits: number;
  /** Total spread paid across the run, in USD. */
  costPaidUsd: number;
  vetoes: number;
  vetoReasons: string[];
}

/** Minimum completed trades before any repeated-pattern claim is worth making. */
export const MIN_TRADES_FOR_PATTERNS = 10;
/** Exit model — MUST match the engine that validated hydra.json:
 *  stop = entry -/+ 1.5 x ATR14, target = entry +/- 3.0 x ATR14 (2:1 R:R).
 *  Same-candle ambiguity resolves stop-first (pessimistic). */
// 20 Aug 2026: geometry matched to LIVE (autoscan/autotrade). Exit-model
// mismatch between backtest and live was a real past bug and must not recur.
// SL 2.0 measured better at every TP level (+0.025R vs 1.5 over 27k trades);
// TP 1.2xATR (~0.6R) is hit by ~59% of trades with flat expectancy cost.
export const SL_ATR = 2.0, TP_ATR = 1.5;   // TP_ATR is the FALLBACK; see tpAtrFor()
/** Per-strategy TP (mirrors autoscan's measured table — engines must match live). */
const TP_BY_STRATEGY: Record<string, number> = {
  // fvg moved to 1.5R on 21 Aug 2026: measured on 2y 4h zones (fvg_gradient,
  // single exit) 0.75R = -0.042R but 1.5R = -0.014R and 3R = +0.027R — fvg's
  // winners RUN, unlike the momentum family. Also the only way the bot's
  // primary strategy survives the 1.5R RR floor.
  // 21 Aug 2026: 3.0 -> 4.0 xATR = a true 1:2 risk-to-reward, Mo's spec, and
  // backed by the 2y fvg gradient (0.75R -0.042 / 1.5R -0.014 / 3R +0.027 —
  // expectancy improves the further the target runs) and by the live winners,
  // which peaked at 1.11R, 1.58R, 1.59R and 2.47R.
  bollinger: 4.0, ema_cross: 4.0, ma_crossover: 4.0, keltner_breakout: 4.0, fvg: 4.0,
  rsi: 1.5, macd: 1.5, rsi_pullback: 1.5, ict: 1.5,
  supertrend: 1.2, donchian: 1.2, triple_ema: 1.2, fvg_cont: 1.2,
  // asia_sweep prices its own stop (beyond the sweep extreme) and its own target
  // (the opposite New York level), so the ATR table is only a fallback for it.
  // 4.0 keeps it at the 2:1 house floor if the level-based target is unusable.
  asia_sweep: 4.0,
};
export function tpAtrFor(strategy: string): number { return TP_BY_STRATEGY[strategy] ?? TP_ATR; }

/**
 * P&L currency normalisation.
 * (exit-entry)*units is denominated in the QUOTE currency. For USD/JPY that is
 * JPY, for EUR/USD it is USD. Summing them without conversion is meaningless —
 * that bug made the dashboard's "net P&L" nonsense. Everything is converted to
 * USD here so totals across markets are comparable.
 */
function toUsd(symbol: string, pnlQuote: number, px: number): number {
  if (symbol === 'USDJPY=X') return pnlQuote / px;   // JPY -> USD at the exit rate
  return pnlQuote;                                   // all other watchlist quotes are USD
}

/**
 * TRANSACTION COSTS — round-turn spread, in quote-currency price units.
 *
 * These were missing entirely until 19 Aug 2026, which made every backtest in
 * this bot optimistic. On EUR/USD a 0.8-pip spread against a typical 1.5xATR
 * stop of ~11 pips is 7% of 1R surrendered on every single trade — roughly
 * -0.07R of drag that simply was not being charged.
 *
 * Charged once per completed round trip: you cross the spread getting in and
 * the exit price is already the far side of the book.
 */
const SPREAD: Record<string, number> = {
  // MEASURED 19 Aug 2026 from the account's own M1/M5 bid-ask feed, median,
  // excluding the 21:00 UTC rollover hour where EUR/USD widens to 3.8-10 pips.
  // The earlier 0.8-pip figure came from a broker marketing table and was half
  // the real cost — a second, smaller version of the same mistake.
  'EURUSD=X': 0.000160,
  'GBPUSD=X': 0.000180,
  'USDJPY=X': 0.015000,
  'AUDUSD=X': 0.000130,
  // 24 Aug 2026 audit: these were MISSING — cost 0, half the universe friction-free.
  'USDCAD=X': 0.000160,
  'USDCHF=X': 0.000150,
  'NZDUSD=X': 0.000190,
  'SI=F': 0.028000,
  'CL=F': 0.030000,
  'BZ=F': 0.035000,
  '^DJI': 2.400000,
  '^NDX': 1.800000,
  'GC=F': 0.570000,
  '^GSPC': 0.500000,
  'DX-Y.NYB': 0.02,
  'BTCUSDT': 1.0,
};
function roundTurnCostUsd(symbol: string, qty: number, px: number): number {
  const s = SPREAD[symbol];
  if (s === undefined) {
    // 24 Aug audit: unknown symbol used to cost 0 — frictionless fantasy.
    // Charge a conservative 2.5bp of notional instead, and say so once.
    if (!(roundTurnCostUsd as any)._warned?.has(symbol)) {
      ((roundTurnCostUsd as any)._warned ??= new Set()).add(symbol);
      console.error(`[replay] no measured spread for ${symbol} — charging 2.5bp default`);
    }
    return toUsd(symbol, 0.00025 * px * qty, px);
  }
  return toUsd(symbol, s * qty, px);
}

function atr14(cs: Candle[]): (number | null)[] {
  const p = 14, out: (number | null)[] = new Array(cs.length).fill(null);
  let a: number | null = null, sum = 0;
  for (let i = 1; i < cs.length; i++) {
    const tr = Math.max(cs[i]!.high - cs[i]!.low, Math.abs(cs[i]!.high - cs[i - 1]!.close), Math.abs(cs[i]!.low - cs[i - 1]!.close));
    if (a === null) { sum += tr; if (i === p) a = sum / p; } else a = (a * (p - 1) + tr) / p;
    out[i] = a;
  }
  return out;
}
/** A bucket must lose at least this many times before it is flagged. */
export const MIN_LOSSES_TO_FLAG = 3;

export function replay(allCandles: Candle[], cfg: BotConfig, mode: ReplayMode = 'raw'): ReplayResult {
  const broker = new PaperBroker();
  // memory mode: start from whatever the ledger already knows, and keep
  // feeding it as trades close DURING this replay (the brain learns live).
  const ledger: LedgerRow[] = mode === 'memory' ? readLedger() : [];
  let vetoes = 0;
  const vetoReasons: string[] = [];
  const decisions: DecisionRecord[] = [];
  const trades: RoundTrip[] = [];

  // Open long/short lots, FIFO. Each entry lot is closed by an opposing fill.
  interface Lot { side: 'LONG' | 'SHORT'; qty: number; price: number; time: number; idx: number; stop: number; target: number }
  const strategyName = cfg.strategy as StrategyName;
  const lots: Lot[] = [];

  let buySignals = 0;
  let sellSignals = 0;
  let holds = 0;
  let ordersFilled = 0;
  let skips = 0;
  let evaluated = 0;

  const required = cfg.slowPeriod + 1;
  const ATR = atr14(allCandles);
  let slHits = 0, tpHits = 0, costPaid = 0;

  for (let i = 0; i < allCandles.length; i++) {
    // ---- BRACKET EXITS: check open lots against stop / target on THIS candle
    // before evaluating any new signal. Stop checked first (pessimistic).
    if (lots.length > 0) {
      const c = allCandles[i]!;
      for (let li = lots.length - 1; li >= 0; li--) {
        const lot = lots[li]!;
        if (i <= lot.idx) continue;
        // GAP-THROUGH FILLS — fixed 19 Aug 2026.
        //
        // The old code set `exitPx = lot.stop` unconditionally and never looked at
        // the bar's open. A long stopped at 1.08929 whose next bar OPENED at 1.06250
        // — 268 pips through — was recorded as −1.05R. The true outcome was ≈ −10R.
        // Every weekend gap and every news spike was free, so the whole left tail of
        // the loss distribution was a spike at exactly −1.05R and max-drawdown and
        // max-consecutive-loss were fiction.
        //
        // A market that opens beyond your stop fills you at the open, not at your
        // price. Applied to targets too, symmetrically — a gap in your favour is a
        // real gain and pretending otherwise would just swap one lie for another.
        let exitPx: number | null = null, why = '';
        if (lot.side === 'LONG') {
          if (c.low <= lot.stop) { exitPx = Math.min(c.open, lot.stop); why = 'stop-loss'; slHits++; }
          else if (c.high >= lot.target) { exitPx = Math.max(c.open, lot.target); why = 'take-profit'; tpHits++; }
        } else {
          if (c.high >= lot.stop) { exitPx = Math.max(c.open, lot.stop); why = 'stop-loss'; slHits++; }
          else if (c.low <= lot.target) { exitPx = Math.min(c.open, lot.target); why = 'take-profit'; tpHits++; }
        }
        if (exitPx === null) continue;
        const dir = lot.side === 'LONG' ? 1 : -1;
        const gross = toUsd(cfg.symbol, (exitPx - lot.price) * dir * lot.qty, exitPx);
        const cost = roundTurnCostUsd(cfg.symbol, lot.qty, exitPx);
        costPaid += cost;
        const pnl = gross - cost;
        const pnlPct = ((exitPx - lot.price) / lot.price) * dir * 100;
        const riskUsd = Math.abs(toUsd(cfg.symbol, (lot.price - lot.stop) * lot.qty, exitPx)) || 1;
        const rMult = pnl / riskUsd;
        const rt: RoundTrip = {
          n: trades.length + 1, direction: lot.side, quantity: round8(lot.qty),
          entryTime: lot.time, entryPrice: lot.price, exitTime: c.closeTime, exitPrice: exitPx,
          pnl, pnlPct, barsHeld: i - lot.idx, r: rMult,
        };
        trades.push(rt);
        broker.forceClose(lot.side === 'LONG' ? -lot.qty : lot.qty);
        decisions.push({
          timestamp: c.closeTime, symbol: cfg.symbol, action: lot.side === 'LONG' ? 'SELL' : 'BUY',
          outcome: 'ORDER', reason: `Bracket ${why} hit at ${exitPx.toFixed(5)} (${SL_ATR}xATR stop / ${TP_ATR}xATR target set at entry).`,
          price: exitPx, quantity: lot.qty, positionAfter: broker.getPosition(),
        });
        if (mode === 'memory') {
          const closeRow: LedgerRow = {
            timestamp: new Date(c.closeTime).toISOString(), symbol: cfg.symbol,
            action: lot.side === 'LONG' ? 'SELL' : 'BUY', price: exitPx, quantity: rt.quantity,
            reason: `Closed ${lot.side} from ${lot.price.toFixed(6)} on ${why} after ${rt.barsHeld} bars · ${rMult >= 0 ? '+' : ''}${rMult.toFixed(2)}R · P&L in USD`,
            mode: 'memory', outcome: pnl > 0 ? 'WIN' : pnl < 0 ? 'LOSS' : 'FLAT', pnl, strategy: strategyName,
          };
          appendLedger(closeRow); ledger.push(closeRow);
          appendLearning(composeLesson({
            symbol: cfg.symbol, strategy: strategyName, direction: lot.side, pnl, pnlPct,
            barsHeld: rt.barsHeld, entryHourUtc: new Date(rt.entryTime).getUTCHours(), ledger,
          }));
        }
        lots.splice(li, 1);
      }
    }

    // Feed the strategy only candles it could have seen at that point in time.
    /**
     * TRAILING VISIBILITY WINDOW — added 19 Aug 2026.
     *
     * This was `allCandles.slice(0, i + 1)`, which copies the entire history on
     * EVERY bar: O(n²). At the old 5,000-bar limit that was ~12M operations and
     * invisible. The common-window fix raised 15m to ~50,000 bars, making it
     * ~1.25 BILLION — which is why the first clean hunt appeared to hang. It was
     * not stalled on the network; it was stalled here.
     *
     * Strategies only ever read a bounded tail. The deepest lookback in the whole
     * ladder is 210 bars (rsi_pullback ts=200, triple_ema filt=200, ma_crossover
     * slow=200); ICT scans 60; FVG walks the array for unfilled gaps. 1,500 bars
     * is more than 7x the deepest indicator and, on 15m, about two weeks of gap
     * history — a 15m gap older than that is not a live zone by anyone's rules.
     *
     * This IS an approximation and it is worth naming: with the old whole-history
     * slice, FVG could in principle tap a gap from 500 days ago. It no longer can.
     * That is a behaviour change, not a pure optimisation — but it makes the
     * engine match how the method is actually traded, and it is the difference
     * between a hunt that runs and one that does not.
     */
    const VISIBLE_BARS = 1500;
    const from = Math.max(0, i + 1 - VISIBLE_BARS);
    const visible = allCandles.slice(from, i + 1);
    if (visible.length < required) continue;
    evaluated++;

    const signal = runStrategy(strategyName, visible, cfg);
    if (signal.action === 'BUY') buySignals++;
    else if (signal.action === 'SELL') sellSignals++;
    else holds++;

    // ---- MEMORY GATE (memory mode only; raw mode never consults it) ----
    // Only gate orders that OPEN or INCREASE exposure. An order that reduces
    // or closes an existing position is an exit — vetoing exits would trap
    // open positions, which is a risk bug, not intelligence.
    const pos = broker.getPosition();
    const delta = signal.action === 'BUY' ? cfg.quantity : signal.action === 'SELL' ? -cfg.quantity : 0;
    const increasesExposure = pos === 0 || Math.sign(pos) === Math.sign(delta);
    if (mode === 'memory' && signal.action !== 'HOLD' && increasesExposure) {
      const filt = consult(signal, ledger);
      if (!filt.allow) {
        vetoes++;
        if (vetoReasons.length < 20) vetoReasons.push(filt.reason);
        const vetoRow: LedgerRow = {
          timestamp: new Date(signal.candleCloseTime).toISOString(), symbol: signal.symbol,
          action: 'VETO', price: signal.price, quantity: 0,
          reason: `${signal.action} vetoed: ${filt.reason}`, mode: 'memory', outcome: 'VETO', pnl: 0,
          strategy: signal.strategy,
        };
        appendLedger(vetoRow); ledger.push(vetoRow);
        decisions.push({
          timestamp: signal.candleCloseTime, symbol: signal.symbol, action: signal.action,
          outcome: 'SKIP', reason: filt.reason, price: signal.price, quantity: 0,
          positionAfter: broker.getPosition(),
        });
        continue;
      }
    }

    const decision = assess(signal, broker.getPosition(), cfg);

    if (!decision.approved) {
      decisions.push({
        timestamp: signal.candleCloseTime,
        symbol: signal.symbol,
        action: signal.action,
        outcome: signal.action === 'HOLD' ? 'HOLD' : 'SKIP',
        reason: signal.action === 'HOLD' ? signal.reason : `${signal.reason} ${decision.reason}`,
        price: signal.price,
        quantity: 0,
        positionAfter: broker.getPosition(),
      });
      if (signal.action !== 'HOLD') skips++;
      continue;
    }

    const order: PaperOrder = broker.simulate(signal, decision);
    ordersFilled++;
    decisions.push({
      timestamp: order.timestamp,
      symbol: order.symbol,
      action: order.side,
      outcome: 'ORDER',
      reason: order.reason,
      price: order.price,
      quantity: order.quantity,
      positionAfter: order.positionAfter,
    });

    // Match the fill against open lots to build round trips.
    let remaining = order.quantity;
    const incomingSide: 'LONG' | 'SHORT' = order.side === 'BUY' ? 'LONG' : 'SHORT';

    while (remaining > 1e-12 && lots.length > 0 && lots[0]!.side !== incomingSide) {
      const lot = lots[0]!;
      const closeQty = Math.min(lot.qty, remaining);
      const dir = lot.side === 'LONG' ? 1 : -1;
      const grossS = toUsd(cfg.symbol, (order.price - lot.price) * dir * closeQty, order.price);
      const costS = roundTurnCostUsd(cfg.symbol, closeQty, order.price);
      costPaid += costS;
      const pnl = grossS - costS;
      const pnlPct = ((order.price - lot.price) / lot.price) * dir * 100;
      const riskUsd2 = Math.abs(toUsd(cfg.symbol, (lot.price - lot.stop) * closeQty, order.price)) || 1;

      const rt: RoundTrip = {
        n: trades.length + 1,
        direction: lot.side,
        quantity: round8(closeQty),
        entryTime: lot.time,
        entryPrice: lot.price,
        exitTime: order.timestamp,
        exitPrice: order.price,
        pnl,
        pnlPct,
        barsHeld: i - lot.idx,
        r: pnl / riskUsd2,
      };
      trades.push(rt);

      if (mode === 'memory') {
        const closeRow: LedgerRow = {
          timestamp: new Date(order.timestamp).toISOString(), symbol: order.symbol,
          action: order.side, price: order.price, quantity: rt.quantity,
          reason: `Closed ${rt.direction} from ${rt.entryPrice.toFixed(6)} after ${rt.barsHeld} bars: ${order.reason.slice(0, 160)}`,
          mode: 'memory', outcome: pnl > 0 ? 'WIN' : pnl < 0 ? 'LOSS' : 'FLAT', pnl,
          strategy: strategyName,
        };
        appendLedger(closeRow); ledger.push(closeRow);
        appendLearning(composeLesson({
          symbol: order.symbol, strategy: strategyName, direction: rt.direction,
          pnl, pnlPct, barsHeld: rt.barsHeld,
          entryHourUtc: new Date(rt.entryTime).getUTCHours(), ledger,
        }));
      }

      lot.qty = round8(lot.qty - closeQty);
      remaining = round8(remaining - closeQty);
      if (lot.qty <= 1e-12) lots.shift();
    }

    if (remaining > 1e-12) {
      const a = ATR[i] ?? null;
      const d = incomingSide === 'LONG' ? 1 : -1;
      const stop = a ? order.price - d * SL_ATR * a : order.price - d * order.price * 0.005;
      const target = a ? order.price + d * tpAtrFor(cfg.strategy) * a : order.price + d * order.price * 0.01;
      lots.push({ side: incomingSide, qty: remaining, price: order.price, time: order.timestamp, idx: i, stop, target });
      if (mode === 'memory') {
        const openRow: LedgerRow = {
          timestamp: new Date(order.timestamp).toISOString(), symbol: order.symbol,
          action: order.side, price: order.price, quantity: remaining,
          reason: `Opened ${incomingSide}: ${order.reason.slice(0, 160)}`,
          mode: 'memory', outcome: 'OPEN', pnl: 0, strategy: strategyName,
        };
        appendLedger(openRow); ledger.push(openRow);
      }
    }
  }

  const summary = summarise(
    allCandles, evaluated, trades,
    { buySignals, sellSignals, holds, ordersFilled, skips },
    broker.getPosition(),
  );

  const { weakSetups, patternNote } = findWeakSetups(trades);

  return { trades, summary, decisions, weakSetups, patternNote, mode, vetoes, vetoReasons, stopLossHits: slHits, takeProfitHits: tpHits, costPaidUsd: costPaid };
}

function summarise(
  candles: Candle[],
  evaluated: number,
  trades: RoundTrip[],
  counts: { buySignals: number; sellSignals: number; holds: number; ordersFilled: number; skips: number },
  openPosition: number,
): ReplaySummary {
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl < 0);
  const breakEven = trades.filter((t) => t.pnl === 0);

  const grossProfit = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const netPnl = trades.reduce((s, t) => s + t.pnl, 0);

  let maxConsecLosses = 0;
  let run = 0;
  for (const t of trades) {
    if (t.pnl < 0) { run++; maxConsecLosses = Math.max(maxConsecLosses, run); }
    else run = 0;
  }

  const first = candles[0];
  const last = candles[candles.length - 1];

  return {
    candlesInWindow: candles.length,
    candlesEvaluated: evaluated,
    windowStart: first ? first.openTime : 0,
    windowEnd: last ? last.closeTime : 0,
    buySignals: counts.buySignals,
    sellSignals: counts.sellSignals,
    holds: counts.holds,
    ordersFilled: counts.ordersFilled,
    skips: counts.skips,
    completedTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    breakEven: breakEven.length,
    winRatePct: trades.length ? (wins.length / trades.length) * 100 : null,
    netPnl,
    grossProfit,
    grossLoss,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    avgWin: wins.length ? grossProfit / wins.length : null,
    avgLoss: losses.length ? -grossLoss / losses.length : null,
    largestWin: wins.length ? Math.max(...wins.map((t) => t.pnl)) : null,
    largestLoss: losses.length ? Math.min(...losses.map((t) => t.pnl)) : null,
    expectancy: trades.length ? netPnl / trades.length : null,
    avgR: trades.length ? trades.reduce((s, t) => s + t.r, 0) / trades.length : null,
    maxConsecutiveLosses: maxConsecLosses,
    openPositionAtEnd: openPosition,
  };
}

/**
 * Look for repeated weak setups. Buckets by trade direction and by UTC hour
 * of entry. A bucket is only flagged when it actually repeats and actually
 * loses. If nothing qualifies, the caller is told so explicitly rather than
 * being shown an empty section that looks like an omission.
 */
function findWeakSetups(trades: RoundTrip[]): { weakSetups: WeakSetupFlag[]; patternNote: string } {
  if (trades.length < MIN_TRADES_FOR_PATTERNS) {
    return {
      weakSetups: [],
      patternNote:
        `Not enough setups in this lookback window to say anything about repeated patterns. ` +
        `${trades.length} completed trade(s) recorded; at least ${MIN_TRADES_FOR_PATTERNS} are ` +
        `needed before any "this keeps failing" claim would mean anything. No pattern is being claimed.`,
    };
  }

  const buckets = new Map<string, RoundTrip[]>();
  const push = (key: string, t: RoundTrip) => {
    const arr = buckets.get(key) ?? [];
    arr.push(t);
    buckets.set(key, arr);
  };

  for (const t of trades) {
    push(`${t.direction} trades`, t);
    const hour = new Date(t.entryTime).getUTCHours();
    push(`entries in the ${String(hour).padStart(2, '0')}:00 UTC hour`, t);
  }

  const flags: WeakSetupFlag[] = [];
  for (const [label, group] of buckets) {
    const lossCount = group.filter((t) => t.pnl < 0).length;
    const net = group.reduce((s, t) => s + t.pnl, 0);
    if (lossCount >= MIN_LOSSES_TO_FLAG && net < 0 && lossCount / group.length >= 0.6) {
      flags.push({ label, occurrences: group.length, losses: lossCount, netPnl: net });
    }
  }

  flags.sort((a, b) => a.netPnl - b.netPnl);

  if (flags.length === 0) {
    return {
      weakSetups: [],
      patternNote:
        `No repeated weak setup found. Across ${trades.length} completed trades, no direction or ` +
        `entry-hour bucket lost at least ${MIN_LOSSES_TO_FLAG} times while also losing money overall ` +
        `and losing more often than it won. Losses in this window are scattered, not clustered.`,
    };
  }

  return {
    weakSetups: flags,
    patternNote:
      `${flags.length} repeated weak setup(s) found — each lost at least ${MIN_LOSSES_TO_FLAG} times, ` +
      `lost money overall, and lost more often than it won.`,
  };
}

function round8(x: number): number {
  return Math.round(x * 1e8) / 1e8;
}
