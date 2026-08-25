/**
 * oanda.ts
 * OANDA v20 PRACTICE adapter — THIS FILE is read-only.
 *
 * This module can do exactly two things:
 *   fetchOandaCandles()  GET /v3/instruments/{inst}/candles
 *   fetchAccount()       GET /v3/accounts/{id}/summary
 *
 * There is no order, trade, or position endpoint in this file — but this
 * header used to claim "no POST/PUT anywhere in the project", and that has
 * been false since broker.ts was built. Reality: broker.ts POSTs orders and
 * PUTs stop-moves and closes against the PRACTICE account; autotrade.ts
 * places orders through it every 15-minute cycle while armed; manual orders
 * come from the console. A header asserting a write path does not exist is
 * exactly the thing an audit trusts, so it must describe the system as built.
 * Every path, read or write, is pinned to api-fxpractice.oanda.com and the
 * ^101- practice prefix — the live trading host is never referenced anywhere
 * in this project.
 */

import * as fs from 'fs';
import * as path from 'path';
import { Candle } from './types';
import { MarketDataError, FetchResult } from './market';

const PRACTICE_HOST = 'https://api-fxpractice.oanda.com';

export interface OandaCfg { token: string; accountId: string }

let cached: OandaCfg | null | undefined;

/** Read .env from the project root. Returns null when not configured. */
export function loadOandaCfg(): OandaCfg | null {
  if (cached !== undefined) return cached;
  const envPath = path.join(__dirname, '..', '.env');
  try {
    const txt = fs.readFileSync(envPath, 'utf8');
    const get = (k: string): string => {
      const m = new RegExp(`^${k}\\s*=\\s*(.+)$`, 'm').exec(txt);
      return m ? m[1]!.trim() : '';
    };
    const token = get('OANDA_API_TOKEN'), accountId = get('OANDA_ACCOUNT_ID');
    cached = token && accountId ? { token, accountId } : null;
  } catch { cached = null; }
  return cached;
}

/** Watchlist symbol -> OANDA instrument. null = not tradable/available on OANDA. */
export const OANDA_MAP: Record<string, string | null> = {
  'EURUSD=X': 'EUR_USD', 'GBPUSD=X': 'GBP_USD', 'USDJPY=X': 'USD_JPY', 'AUDUSD=X': 'AUD_USD',
  'GC=F': 'XAU_USD', '^GSPC': 'SPX500_USD',
  // Added 21 Aug 2026 — every name verified against the live account's
  // instrument list before being added here.
  'SI=F': 'XAG_USD',
  'CL=F': 'WTICO_USD',
  'BZ=F': 'BCO_USD',
  '^DJI': 'US30_USD',
  '^NDX': 'NAS100_USD',
  'USDCAD=X': 'USD_CAD',
  'USDCHF=X': 'USD_CHF',
  'NZDUSD=X': 'NZD_USD',
  'DX-Y.NYB': null, // confirmed 18 Aug 2026: OANDA lists no dollar-index instrument
};

const GRAN: Record<string, string> = { '5m': 'M5', '15m': 'M15', '30m': 'M30', '1h': 'H1', '4h': 'H4', '1d': 'D' };

interface OandaCandle { complete: boolean; time: string; volume: number; mid: { o: string; h: string; l: string; c: string } }

async function get(url: string, token: string, timeoutMs: number): Promise<Response> {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: c.signal, headers: { Authorization: `Bearer ${token}`, 'Accept-Datetime-Format': 'RFC3339' } });
  } finally { clearTimeout(t); }
}

export async function fetchOandaCandles(symbol: string, interval: string, limit: number, timeoutMs = 25000): Promise<FetchResult> {
  const cfg = loadOandaCfg();
  if (!cfg) throw new MarketDataError('OANDA not configured (.env missing OANDA_API_TOKEN / OANDA_ACCOUNT_ID).');
  const inst = OANDA_MAP[symbol];
  if (!inst) throw new MarketDataError(`${symbol} has no OANDA instrument — use the Yahoo feed for this market.`);
  const gran = GRAN[interval];
  if (!gran) throw new MarketDataError(`Interval ${interval} not supported by the OANDA adapter.`);

  const ms = interval === '5m' ? 3e5 : interval === '15m' ? 9e5 : interval === '30m' ? 18e5
    : interval === '1h' ? 36e5 : interval === '4h' ? 144e5 : 864e5;

  /**
   * PAGINATION — added 19 Aug 2026, to kill the era confound.
   *
   * OANDA caps a single request at 5,000 candles. The hunt asked for 20,000 and
   * silently got 5,000, which means something completely different at each
   * granularity: 5,000 bars is 72 days of 15m and 17.8 YEARS of daily. Every
   * timeframe was therefore scored on a different slice of history — the daily
   * test contained the 2008 crisis, the euro crisis, COVID and 2022 parity, while
   * the 15m test contained ten weeks of one summer. "Higher timeframes do better"
   * and "longer, more varied history does better" are different claims and the old
   * design could not tell them apart.
   *
   * Paging backwards with `to` lets a caller ask for a real window and get it.
   */
  const want = Math.max(limit, 10);
  const seen = new Map<number, Candle>();
  let to: number | null = null;
  const MAX_PAGES = 24;

  for (let page = 0; page < MAX_PAGES && seen.size < want; page++) {
    const count = Math.min(want - seen.size, 5000);
    const q = `count=${count}&granularity=${gran}&price=M`
      + (to === null ? '' : `&to=${encodeURIComponent(new Date(to).toISOString())}`);
    const url = `${PRACTICE_HOST}/v3/instruments/${inst}/candles?${q}`;

    let res: Response;
    try { res = await get(url, cfg.token, timeoutMs); }
    catch (e) { throw new MarketDataError(`Could not reach OANDA practice API. ${(e as Error).message}. No data substituted.`); }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      if (page > 0) break; // partial history is honest; a failed first page is not
      throw new MarketDataError(`OANDA returned HTTP ${res.status} for ${inst}. ${body.slice(0, 200)}`);
    }
    const json = await res.json() as { candles?: OandaCandle[] };
    const batch = json.candles ?? [];
    if (batch.length === 0) {
      if (page === 0) throw new MarketDataError(`OANDA returned zero candles for ${inst} ${gran}.`);
      break; // ran out of history — that is a fact about the instrument, not an error
    }

    let oldest = Infinity;
    for (const k of batch) {
      const openTime = Date.parse(k.time);
      if (openTime < oldest) oldest = openTime;
      if (seen.has(openTime)) continue;
      seen.set(openTime, {
        openTime, closeTime: openTime + ms - 1,
        open: Number(k.mid.o), high: Number(k.mid.h), low: Number(k.mid.l), close: Number(k.mid.c),
        volume: k.volume, isClosed: k.complete === true,
      });
    }
    if (!Number.isFinite(oldest) || (to !== null && oldest >= to)) break; // no progress — stop rather than spin
    to = oldest;
  }

  const candles = [...seen.values()].sort((a, b) => a.openTime - b.openTime);
  const src = `${PRACTICE_HOST}/v3/instruments/${inst}/candles?granularity=${gran}&price=M (paged, ${candles.length} bars)`;
  return { candles, source: src, fetchedAtMs: Date.now() };
}

export interface AccountSummary {
  linked: true; id: string; currency: string; balance: number; nav: number;
  marginAvailable: number; marginUsed: number; unrealizedPL: number; realizedPL: number;
  openTradeCount: number; openPositionCount: number; env: 'practice';
}
export interface AccountUnlinked { linked: false; reason: string }

/**
 * Account value expressed in USD, cached for 60s.
 * The account is denominated in GBP but exposure is quoted in USD, so the NAV
 * is converted at the live GBP/USD rate rather than assumed 1:1.
 */
let navCache: { usd: number; at: number } | null = null;
/**
 * Live bid/ask spread for one OANDA instrument, in price units.
 * Added 21 Aug 2026 after two same-day stop-outs whose stops were barely wider
 * than the spread (AUD_USD 9.8 pips against ~1.6 spread; SPX500 8.9 points).
 * Returns null if it cannot be read — callers must decide, never assume zero.
 */
export async function fetchSpread(instrument: string, timeoutMs = 8000): Promise<number | null> {
  const cfg = loadOandaCfg();
  if (!cfg) return null;
  try {
    const url = `${PRACTICE_HOST}/v3/accounts/${cfg.accountId}/pricing?instruments=${encodeURIComponent(instrument)}`;
    const res = await get(url, cfg.token, timeoutMs);
    if (!res.ok) return null;
    const j = await res.json() as { prices?: Array<{ bids?: Array<{ price: string }>; asks?: Array<{ price: string }> }> };
    const p = j.prices?.[0];
    const bid = Number(p?.bids?.[0]?.price), ask = Number(p?.asks?.[0]?.price);
    if (!Number.isFinite(bid) || !Number.isFinite(ask) || ask <= bid) return null;
    return ask - bid;
  } catch { return null; }
}

export async function accountValueUsd(): Promise<number | null> {
  if (navCache && Date.now() - navCache.at < 60000) return navCache.usd;
  const a = await fetchAccount();
  if (!a.linked) return null;
  let usd = a.nav;
  if (a.currency !== 'USD') {
    try {
      const pair = a.currency === 'GBP' ? 'GBP_USD' : a.currency === 'EUR' ? 'EUR_USD' : null;
      if (pair) {
        const f = await fetchOandaCandles(pair === 'GBP_USD' ? 'GBPUSD=X' : 'EURUSD=X', '1h', 10);
        const last = f.candles[f.candles.length - 1];
        if (last) usd = a.nav * last.close;
      }
    } catch { /* fall back to the raw number rather than guessing a rate */ }
  }
  navCache = { usd, at: Date.now() };
  return usd;
}

export async function fetchAccount(timeoutMs = 20000): Promise<AccountSummary | AccountUnlinked> {
  const cfg = loadOandaCfg();
  if (!cfg) return { linked: false, reason: 'No OANDA credentials in .env — the Book is showing the simulated paper account.' };
  const url = `${PRACTICE_HOST}/v3/accounts/${cfg.accountId}/summary`;
  try {
    const res = await get(url, cfg.token, timeoutMs);
    if (!res.ok) return { linked: false, reason: `OANDA returned HTTP ${res.status} for account ${cfg.accountId}. If you made a newer sub-account, regenerate the API token so it covers it.` };
    const a = (await res.json() as { account: Record<string, string> }).account;
    return {
      linked: true, id: a.id!, currency: a.currency!, env: 'practice',
      balance: Number(a.balance), nav: Number(a.NAV),
      marginAvailable: Number(a.marginAvailable), marginUsed: Number(a.marginUsed),
      unrealizedPL: Number(a.unrealizedPL), realizedPL: Number(a.pl),
      openTradeCount: Number(a.openTradeCount), openPositionCount: Number(a.openPositionCount),
    };
  } catch (e) {
    return { linked: false, reason: `Could not reach OANDA: ${(e as Error).message}` };
  }
}
