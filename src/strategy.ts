/**
 * strategy.ts
 * Pure signal generation. Reads candles, returns a Signal. Nothing else.
 *
 * Rule (v1, fixed — no adaptation, no filtering, no learning):
 *   fastMa = simple moving average of the last `fastPeriod` closes (default 9)
 *   slowMa = simple moving average of the last `slowPeriod` closes (default 21)
 *   BUY  when fast crossed ABOVE slow on the most recent closed candle
 *   SELL when fast crossed BELOW slow on the most recent closed candle
 *   HOLD otherwise (including when the MAs are simply stacked with no fresh cross)
 *
 * "Fresh cross" means the relationship flipped between the previous closed
 * candle and the most recent closed candle. A market that has been trending
 * for hours produces HOLD, not a stream of BUYs.
 */

import { Candle, Signal, BotConfig } from './types';

/** Simple moving average of the last `period` closes ending at index `endIdx`. */
export function sma(candles: Candle[], endIdx: number, period: number): number | null {
  if (period <= 0) return null;
  const start = endIdx - period + 1;
  if (start < 0 || endIdx >= candles.length) return null;
  let sum = 0;
  for (let i = start; i <= endIdx; i++) {
    const c = candles[i];
    if (!c) return null;
    sum += c.close;
  }
  return sum / period;
}

export function generateSignal(candles: Candle[], cfg: BotConfig): Signal {
  const { symbol, interval, fastPeriod, slowPeriod } = cfg;
  // Need slowPeriod candles for the current MA plus one more for the previous MA.
  const required = slowPeriod + 1;
  const n = candles.length;
  const last = candles[n - 1];

  const base = {
    symbol,
    interval,
    price: last ? last.close : NaN,
    candleCloseTime: last ? last.closeTime : 0,
    detail: {
      prevFastMa: null as number | null,
      prevSlowMa: null as number | null,
      fastPeriod,
      slowPeriod,
      candlesAvailable: n,
      candlesRequired: required,
    },
  };

  if (n < required) {
    return {
      ...base,
      action: 'HOLD',
      reason:
        `HOLD — not enough history. Need ${required} closed candles to compare ` +
        `a ${fastPeriod}/${slowPeriod} moving-average crossover against the previous candle, ` +
        `but only ${n} are available.`,
      fastMa: null,
      slowMa: null,
    };
  }

  const i = n - 1;
  const fastMa = sma(candles, i, fastPeriod);
  const slowMa = sma(candles, i, slowPeriod);
  const prevFastMa = sma(candles, i - 1, fastPeriod);
  const prevSlowMa = sma(candles, i - 1, slowPeriod);

  base.detail.prevFastMa = prevFastMa;
  base.detail.prevSlowMa = prevSlowMa;

  if (fastMa === null || slowMa === null || prevFastMa === null || prevSlowMa === null) {
    return {
      ...base,
      action: 'HOLD',
      reason: 'HOLD — moving averages could not be computed from the available candles.',
      fastMa,
      slowMa,
    };
  }

  const wasBelowOrEqual = prevFastMa <= prevSlowMa;
  const wasAboveOrEqual = prevFastMa >= prevSlowMa;
  const isAbove = fastMa > slowMa;
  const isBelow = fastMa < slowMa;

  const f = (x: number) => x.toFixed(2);

  if (wasBelowOrEqual && isAbove) {
    return {
      ...base,
      action: 'BUY',
      reason:
        `BUY — the ${fastPeriod}-period average crossed above the ${slowPeriod}-period average ` +
        `on this candle (previous ${f(prevFastMa)} vs ${f(prevSlowMa)}, now ${f(fastMa)} vs ${f(slowMa)}). ` +
        `That is a fresh upward crossover.`,
      fastMa,
      slowMa,
    };
  }

  if (wasAboveOrEqual && isBelow) {
    return {
      ...base,
      action: 'SELL',
      reason:
        `SELL — the ${fastPeriod}-period average crossed below the ${slowPeriod}-period average ` +
        `on this candle (previous ${f(prevFastMa)} vs ${f(prevSlowMa)}, now ${f(fastMa)} vs ${f(slowMa)}). ` +
        `That is a fresh downward crossover.`,
      fastMa,
      slowMa,
    };
  }

  const stance = isAbove ? 'above' : isBelow ? 'below' : 'exactly level with';
  return {
    ...base,
    action: 'HOLD',
    reason:
      `HOLD — no fresh crossover on this candle. The ${fastPeriod}-period average (${f(fastMa)}) ` +
      `is ${stance} the ${slowPeriod}-period average (${f(slowMa)}), and it was already on that ` +
      `side of it on the previous candle.`,
    fastMa,
    slowMa,
  };
}
