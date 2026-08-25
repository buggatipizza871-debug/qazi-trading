/**
 * types.ts
 * Shared type definitions. No logic, no state, no persistence.
 */

/** A single OHLCV candle from a real market data source. */
export interface Candle {
  /** Candle open time, epoch milliseconds (UTC). */
  openTime: number;
  /** Candle close time, epoch milliseconds (UTC). */
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /**
   * True only when the exchange reports the candle as finished.
   * The bot never acts on an unfinished candle.
   */
  isClosed: boolean;
}

export type Side = 'BUY' | 'SELL';
export type Action = Side | 'HOLD';

/** Output of the strategy layer. The strategy never places orders. */
export interface Signal {
  symbol: string;
  interval: string;
  action: Action;
  /** Plain-English explanation of why this action was produced. */
  reason: string;
  /** Close price of the candle the decision was made on. */
  price: number;
  /** Close time of the candle the decision was made on (epoch ms). */
  candleCloseTime: number;
  fastMa: number | null;
  slowMa: number | null;
  /** Which strategy produced this signal. */
  strategy?: string;
  /** Diagnostic detail so a human can audit the crossover by hand. */
  detail: {
    prevFastMa: number | null;
    prevSlowMa: number | null;
    fastPeriod: number;
    slowPeriod: number;
    candlesAvailable: number;
    candlesRequired: number;
  };
}

/** Output of the risk layer. Risk approves or rejects; it never places orders. */
export interface RiskDecision {
  approved: boolean;
  /** Quantity risk is willing to let through. 0 when rejected. */
  quantity: number;
  /** Plain-English explanation of the approval or rejection. */
  reason: string;
  /** Position size before this decision. */
  positionBefore: number;
  /** Position size that would result if the order filled. */
  positionAfter: number;
  maxPosition: number;
}

/** A simulated fill. Nothing here ever reaches a broker. */
export interface PaperOrder {
  id: string;
  symbol: string;
  side: Side;
  quantity: number;
  /** Fill price used by the simulator (the close of the signalling candle). */
  price: number;
  /** Epoch ms of the candle close that triggered the order. */
  timestamp: number;
  /** Position after the simulated fill. */
  positionAfter: number;
  reason: string;
}

/** Every decision the bot makes, whether or not it results in an order. */
export interface DecisionRecord {
  timestamp: number;
  symbol: string;
  action: Action;
  /** 'ORDER' = paper order simulated, 'SKIP' = risk rejected, 'HOLD' = no signal. */
  outcome: 'ORDER' | 'SKIP' | 'HOLD';
  reason: string;
  price: number;
  quantity: number;
  positionAfter: number;
}

export interface BotConfig {
  symbol: string;
  /** Strategy name (see strategies.ts). */
  strategy: string;
  /** Optional per-strategy parameter overrides (from data/hydra.json). */
  sparams?: Record<string, number | boolean>;
  interval: string;
  fastPeriod: number;
  slowPeriod: number;
  /** Base quantity the bot attempts per order. */
  quantity: number;
  /** Absolute cap on |position|. An order that would breach this is SKIPped. */
  maxPosition: number;
  /** How many candles to pull. */
  limit: number;
}

/**
 * ── THE FIVE TIMEFRAMES — the single definition ───────────────────────────
 * 22 Aug 2026, Qasim: "whenever we run scans, whenever the auto execute runs,
 * and whenever it tries to find setups, the bot scans the 1-day, 4-hour,
 * 1-hour, 30-minute and 15-minute time frames for all of these strategies."
 *
 * This lives in types.ts — which imports nothing — because the three consumers
 * (autoscan, setupfinder, hunt) already import each other in a cycle, and a
 * constant read through a circular require can arrive `undefined` at module
 * init. Every scanning path floors to this list. Ordering may vary per market
 * (hydra's preferred timeframe first, so the better-evidenced signal wins ties
 * under the one-position-per-instrument rule) but membership may NOT: nothing
 * downstream is allowed to remove a timeframe from coverage.
 *
 * 1d first is deliberate — it is the only timeframe where anything in this bot
 * has ever measured positive (fvg +0.008R daily vs -0.294R hourly).
 */
export const TIMEFRAMES = ['1d', '4h', '1h', '30m', '15m'] as const;
export type Tf = typeof TIMEFRAMES[number];

/** Config knobs, all overridable from the CLI. Defaults per spec. */
export const DEFAULT_CONFIG: BotConfig = {
  symbol: 'BTCUSDT',
  strategy: 'ma_crossover',
  interval: '5m',
  fastPeriod: 9,
  slowPeriod: 21,
  quantity: 0.01,
  maxPosition: 0.03,
  limit: 500,
};
