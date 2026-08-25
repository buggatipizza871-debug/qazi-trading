/**
 * dollarbias.ts — THE DXY FILTER.
 *
 * Qasim's rule, 21 Aug 2026:
 *   "When the dollar's going up, I sell USD [pairs]. When the dollar's going
 *    down, I buy GBP/USD. When the dollar's going up, I would buy USD/JPY.
 *    When the dollar's going down, I would sell USD/JPY."
 *
 * The two halves look contradictory until you notice which side of the pair the
 * dollar sits on:
 *
 *   USD is the QUOTE (EUR/USD, GBP/USD, AUD/USD, NZD/USD, XAU/USD, WTI...)
 *       a stronger dollar pushes the PAIR DOWN  -> dollar up = SELL
 *   USD is the BASE  (USD/JPY, USD/CAD, USD/CHF)
 *       a stronger dollar pushes the PAIR UP    -> dollar up = BUY
 *
 * So it is a single rule with the sign flipped by the dollar's position. DXY is
 * not tradable at OANDA (re-confirmed 21 Aug across all 123 instruments), which
 * is exactly why it earns its place here: its only job is to say which side of
 * the dollar the rest of the board should be on.
 *
 * Bias is measured on DAILY candles — the dollar's trend is a slow variable and
 * reading it on 15-minute noise would veto good trades at random. NEUTRAL when
 * the trend is flat, and neutral never blocks anything.
 */
import { fetchCandles, closedOnly } from './market';

export type DollarTrend = 'UP' | 'DOWN' | 'NEUTRAL';

/** Which side of the pair the dollar sits on. */
const USD_QUOTE = new Set(['EURUSD', 'GBPUSD', 'AUDUSD', 'NZDUSD', 'GOLD', 'SILVER', 'WTI', 'BRENT']);
const USD_BASE = new Set(['USDJPY', 'USDCAD', 'USDCHF']);

/** DXY daily reading, cached — the trend cannot meaningfully change in an hour. */
let cache: { trend: DollarTrend; pct: number; at: number } | null = null;
const CACHE_MS = 60 * 60 * 1000;

/**
 * Is the dollar rising or falling?
 * Fast EMA(8) vs slow EMA(21) on DXY daily, with a dead band: the gap must
 * exceed 0.15% before it counts as a trend at all. Without the dead band a
 * 0.01% cross would start vetoing half the board.
 */
export async function dollarTrend(): Promise<{ trend: DollarTrend; pct: number; note: string }> {
  if (cache && Date.now() - cache.at < CACHE_MS) {
    return { trend: cache.trend, pct: cache.pct, note: 'cached' };
  }
  let cs;
  try { cs = closedOnly((await fetchCandles('DX-Y.NYB', '1d', 120)).candles); }
  catch (e) { return { trend: 'NEUTRAL', pct: 0, note: `DXY unavailable (${(e as Error).message.slice(0, 60)}) — filter stands down` }; }
  if (cs.length < 25) return { trend: 'NEUTRAL', pct: 0, note: 'not enough DXY history — filter stands down' };

  const ema = (n: number): number => {
    const k = 2 / (n + 1);
    let v = cs[0]!.close;
    for (let i = 1; i < cs.length; i++) v = cs[i]!.close * k + v * (1 - k);
    return v;
  };
  const fast = ema(8), slow = ema(21);
  const pct = ((fast - slow) / slow) * 100;
  const DEAD_BAND = 0.15;
  const trend: DollarTrend = pct > DEAD_BAND ? 'UP' : pct < -DEAD_BAND ? 'DOWN' : 'NEUTRAL';
  cache = { trend, pct, at: Date.now() };
  return { trend, pct, note: `DXY ${cs[cs.length - 1]!.close.toFixed(2)}, EMA8 vs EMA21 ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%` };
}

export interface DollarVerdict {
  allow: boolean;
  trend: DollarTrend;
  reason: string;
}

/**
 * Does this trade agree with the dollar?
 *
 * Returns allow:true for anything the rule does not cover — indices, and any
 * market where the dollar is not clearly one side of the quote. A filter that
 * blocks things it cannot reason about is worse than no filter.
 */
export async function dollarAgrees(marketKey: string, side: 'BUY' | 'SELL'): Promise<DollarVerdict> {
  const { trend, pct, note } = await dollarTrend();
  if (trend === 'NEUTRAL') return { allow: true, trend, reason: `dollar is flat (${note}) — no directional veto` };

  const isQuote = USD_QUOTE.has(marketKey);
  const isBase = USD_BASE.has(marketKey);
  if (!isQuote && !isBase) return { allow: true, trend, reason: `${marketKey} is not a dollar pair — filter does not apply` };

  // Dollar up: sell the pairs it sits under, buy the pairs it sits on top of.
  const wanted: 'BUY' | 'SELL' = trend === 'UP'
    ? (isQuote ? 'SELL' : 'BUY')
    : (isQuote ? 'BUY' : 'SELL');

  const role = isQuote ? 'USD is the quote' : 'USD is the base';
  if (side === wanted) {
    return { allow: true, trend, reason: `with the dollar: DXY ${trend}, ${role}, so ${wanted} is the dollar-aligned side (${note})` };
  }
  return { allow: false, trend, reason: `against the dollar: DXY is ${trend} and ${role}, so ${marketKey} should be a ${wanted}, not a ${side} (${note})` };
}
