/**
 * market.ts
 * Real market data only.
 *
 * Source: Binance public REST klines endpoint (GET /api/v3/klines).
 * This is a public, unauthenticated, read-only market-data endpoint.
 * No API key is sent, and no account, order, or wallet endpoint is called
 * from THIS file. The old claim that none existed anywhere in the project
 * stopped being true when broker.ts was built: the project places orders on
 * the OANDA PRACTICE account — auto-execute on its own every 15-minute cycle
 * while armed, manual orders from the console — all of it pinned to
 * api-fxpractice.oanda.com and the ^101- practice account prefix.
 *
 * There is no candle generator, no synthetic series, and no fixture file
 * in this project. If the network call fails, the bot reports the failure
 * and stops. It does not fall back to invented data.
 */

import { Candle } from './types';

const BINANCE_KLINES_URL = 'https://api.binance.com/api/v3/klines';

/** Raw kline tuple as documented by Binance. */
type RawKline = [
  number, // 0 open time
  string, // 1 open
  string, // 2 high
  string, // 3 low
  string, // 4 close
  string, // 5 volume
  number, // 6 close time
  string, // 7 quote asset volume
  number, // 8 number of trades
  string, // 9 taker buy base volume
  string, // 10 taker buy quote volume
  string, // 11 ignore
];

export class MarketDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarketDataError';
  }
}

function parseKline(raw: RawKline, nowMs: number): Candle {
  const closeTime = raw[6];
  return {
    openTime: raw[0],
    closeTime,
    open: Number(raw[1]),
    high: Number(raw[2]),
    low: Number(raw[3]),
    close: Number(raw[4]),
    volume: Number(raw[5]),
    // Binance includes the in-progress candle as the last element.
    // Anything whose close time is still in the future is not final.
    isClosed: closeTime < nowMs,
  };
}

/** Yahoo Finance chart API — used for FX pairs (EURUSD=X), indices (^GSPC), futures (GC=F). */
const YAHOO_URL = 'https://query1.finance.yahoo.com/v8/finance/chart/';

function isYahooSymbol(symbol: string): boolean {
  return /=X$|^\^|=F$/.test(symbol) || /^DX-Y/.test(symbol);
}

interface YahooChart {
  chart: {
    result?: Array<{
      timestamp?: number[];
      indicators: { quote: Array<{ open: (number|null)[]; high: (number|null)[]; low: (number|null)[]; close: (number|null)[]; volume: (number|null)[] }> };
    }>;
    error?: { code: string; description: string } | null;
  };
}


/** 24 Aug 2026 audit: drop corrupt Yahoo bars before anything trades or hunts on
 *  them — non-finite/incoherent OHLC, dead weekend bars, duplicate timestamps,
 *  and one-bar spikes >6% that revert within 3% (the research side found 94 such
 *  bars incl. 2008-12-08 with 26% cross-rate error; one fakes a range breakout). */
function sanitizeBars(candles: Candle[], symbol: string, interval: string): Candle[] {
  candles.sort((a, b) => a.openTime - b.openTime);
  const seenTs = new Set<number>();
  const cleaned: Candle[] = [];
  for (const b of candles) {
    if (!(Number.isFinite(b.open) && Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.close))) continue;
    if (b.close <= 0 || b.high < b.low || b.high < Math.max(b.open, b.close) || b.low > Math.min(b.open, b.close)) continue;
    if (b.open === b.high && b.high === b.low && b.low === b.close && !b.volume) continue;
    if (seenTs.has(b.openTime)) continue;
    seenTs.add(b.openTime); cleaned.push(b);
  }
  const spikeFree = cleaned.filter((b, i) => {
    if (i === 0 || i === cleaned.length - 1) return true;
    const prev = cleaned[i - 1]!.close, next = cleaned[i + 1]!.close;
    if (!prev || !next) return true;
    const jump = Math.abs(b.close / prev - 1), settle = Math.abs(next / prev - 1);
    return !(jump > 0.06 && settle < 0.03);
  });
  if (spikeFree.length < candles.length)
    console.error(`[market] ${symbol} ${interval}: dropped ${candles.length - spikeFree.length} corrupt bars`);
  return spikeFree;
}

async function fetchYahoo(symbol: string, interval: string, limit: number, timeoutMs: number): Promise<FetchResult> {
  const range = interval === '1d' ? '2y' : interval === '4h' ? '2y' : interval === '1h' ? '6mo' : '60d';
  // Yahoo has no native 4h bar; request 1h and resample below.
  const reqInterval = interval === '4h' ? '1h' : interval;
  const url = `${YAHOO_URL}${encodeURIComponent(symbol)}?interval=${encodeURIComponent(reqInterval)}&range=${range}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
  } catch (err) {
    throw new MarketDataError(`Could not reach Yahoo Finance (${url}). ${(err as Error).message}. No data was substituted.`);
  } finally { clearTimeout(timer); }
  if (!res.ok) throw new MarketDataError(`Yahoo Finance returned HTTP ${res.status} for ${symbol}.`);
  const json = (await res.json()) as YahooChart;
  const r = json.chart.result?.[0];
  if (!r || !r.timestamp || !r.indicators.quote[0]) {
    throw new MarketDataError(`Yahoo Finance returned no candles for ${symbol} ${interval}. ${json.chart.error ? json.chart.error.description : ''}`);
  }
  const q = r.indicators.quote[0];
  const nowMs = Date.now();
  const intervalMs = interval === '1d' ? 86400000 : interval === '4h' ? 14400000 : interval === '1h' ? 3600000
    : interval === '30m' ? 1800000 : interval === '15m' ? 900000 : 300000;
  const srcMs = reqInterval === '1d' ? 86400000 : reqInterval === '1h' ? 3600000
    : reqInterval === '30m' ? 1800000 : reqInterval === '15m' ? 900000 : 300000;
  const candles: Candle[] = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
    if (o == null || h == null || l == null || c == null) continue; // yahoo pads gaps with nulls
    const openTime = r.timestamp[i]! * 1000;
    candles.push({ openTime, closeTime: openTime + srcMs - 1, open: o, high: h, low: l, close: c,
      volume: q.volume[i] ?? 0, isClosed: openTime + srcMs - 1 < nowMs });
  }
  // resample up when the requested bar is larger than the source bar (4h from 1h)
  let out = sanitizeBars(candles, symbol, interval);
  if (intervalMs > srcMs) {
    const buckets = new Map<number, Candle>();
    for (const c of candles) {
      const k = Math.floor(c.openTime / intervalMs) * intervalMs;
      const b = buckets.get(k);
      if (!b) buckets.set(k, { ...c, openTime: k, closeTime: k + intervalMs - 1, isClosed: k + intervalMs - 1 < nowMs });
      else { b.high = Math.max(b.high, c.high); b.low = Math.min(b.low, c.low); b.close = c.close; b.volume += c.volume; }
    }
    out = [...buckets.values()].sort((a, b) => a.openTime - b.openTime);
  }
  const sliced = out.slice(-limit);
  if (sliced.length === 0) throw new MarketDataError(`Yahoo Finance returned zero usable candles for ${symbol}.`);
  return { candles: sliced, source: url, fetchedAtMs: nowMs };
}

export interface FetchResult {
  candles: Candle[];
  /** Exactly what was requested, for the run header. */
  source: string;
  fetchedAtMs: number;
}

/**
 * Fetch real candles. Throws MarketDataError on any failure —
 * the caller must not substitute made-up data.
 */
export async function fetchCandles(
  symbol: string,
  interval: string,
  limit: number,
  timeoutMs = 20000,
): Promise<FetchResult> {
  // Prefer the OANDA practice feed when the instrument exists there and the
  // account is configured — it is the same broker feed the charts use.
  // Falls back to Yahoo (never to invented data).
  try {
    const { loadOandaCfg, OANDA_MAP, fetchOandaCandles } = await import('./oanda');
    if (loadOandaCfg() && OANDA_MAP[symbol]) return await fetchOandaCandles(symbol, interval, limit, timeoutMs);
  } catch { /* fall through to Yahoo */ }
  if (isYahooSymbol(symbol)) return fetchYahoo(symbol, interval, limit, timeoutMs);
  const url = `${BINANCE_KLINES_URL}?symbol=${encodeURIComponent(symbol)}` +
    `&interval=${encodeURIComponent(interval)}&limit=${limit}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetch(url, { signal: controller.signal });
  } catch (err) {
    throw new MarketDataError(
      `Could not reach the market data endpoint (${url}). ` +
      `Underlying error: ${(err as Error).message}. No data was substituted.`,
    );
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '<unreadable>');
    throw new MarketDataError(
      `Market data endpoint returned HTTP ${res.status}. Body: ${body.slice(0, 300)}`,
    );
  }

  const json = (await res.json()) as unknown;
  if (!Array.isArray(json)) {
    throw new MarketDataError('Market data endpoint returned an unexpected shape (not an array).');
  }
  if (json.length === 0) {
    throw new MarketDataError(
      `Market data endpoint returned zero candles for ${symbol} ${interval}. ` +
      `Check the symbol and interval are valid.`,
    );
  }

  const nowMs = Date.now();
  const candles = (json as RawKline[]).map((k) => parseKline(k, nowMs));

  for (const c of candles) {
    if (!Number.isFinite(c.close) || !Number.isFinite(c.open)) {
      throw new MarketDataError('Market data contained a non-numeric price. Aborting.');
    }
  }

  return { candles, source: url, fetchedAtMs: nowMs };
}

/** Drop the in-progress candle. The bot only ever decides on closed candles. */
export function closedOnly(candles: Candle[]): Candle[] {
  return candles.filter((c) => c.isClosed);
}
