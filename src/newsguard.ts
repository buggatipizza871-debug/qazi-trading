/**
 * newsguard.ts — economic-calendar blackout for auto entries. Added 20 Aug 2026.
 *
 * WHY THIS EXISTS, with the receipt: on 20 Aug at exactly 01:30:06 UTC the
 * AUD/USD position died in a single 15-minute candle (−$470, all three legs).
 * 01:30 UTC was the scheduled, HIGH-impact Australian Employment Change +
 * Unemployment Rate release — published days in advance in ForexFactory's free
 * machine-readable feed. The killer candle was on a public calendar and the bot
 * wasn't reading it.
 *
 * Standard retail-algo practice (and prop-firm compliance): block NEW entries
 * in a window around high-impact events for the currencies involved. We use
 * 15 minutes BEFORE to 30 minutes AFTER, the common baseline.
 *
 * Feed: https://nfs.faireconomy.media/ff_calendar_thisweek.json (ForexFactory's
 * own weekly JSON — no auth). Cached to disk for 6h; if BOTH the fetch and the
 * cache fail, the guard FAILS OPEN with a logged warning: missing calendar data
 * should not silently halt a paper data-collection bot, but it must say so.
 *
 * This guards ENTRIES only. Open positions ride the news with their stops —
 * flattening on every red event is a strategy decision nobody has measured yet.
 */
import * as fs from 'fs';
import * as path from 'path';

const CACHE = path.join(__dirname, '..', 'data', 'news-calendar.json');
const FEED = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
const CACHE_TTL_MS = 6 * 3600_000;
const BEFORE_MS = 15 * 60_000;
const AFTER_MS = 30 * 60_000;

interface FFEvent { title: string; country: string; date: string; impact: string }

/** The currencies whose red news should block an instrument's entries. */
const CCYS: Record<string, string[]> = {
  EUR_USD: ['EUR', 'USD'], GBP_USD: ['GBP', 'USD'], USD_JPY: ['USD', 'JPY'],
  AUD_USD: ['AUD', 'USD'], XAU_USD: ['USD'], SPX500_USD: ['USD'],
  // Added 21 Aug 2026 (audit): all eight new markets were UNMAPPED, so
  // newsBlackout returned "not news-mapped" and let entries straight through —
  // silently, because only a WARNING prefix is logged. NZD/USD into an RBNZ
  // decision, or NAS100 into CPI, is the 01:30 AUD employment candle again.
  USD_CAD: ['USD', 'CAD'], USD_CHF: ['USD', 'CHF'], NZD_USD: ['NZD', 'USD'],
  XAG_USD: ['USD'], WTICO_USD: ['USD'], BCO_USD: ['USD'],
  US30_USD: ['USD'], NAS100_USD: ['USD'],
};

async function fetchFeed(timeoutMs = 15000): Promise<FFEvent[] | null> {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const res = await fetch(FEED, { signal: c.signal });
    if (!res.ok) return null;
    const j = await res.json() as FFEvent[];
    return Array.isArray(j) ? j : null;
  } catch { return null; } finally { clearTimeout(t); }
}

async function getCalendar(): Promise<{ events: FFEvent[]; source: string } | null> {
  try {
    const st = fs.statSync(CACHE);
    if (Date.now() - st.mtimeMs < CACHE_TTL_MS) {
      return { events: JSON.parse(fs.readFileSync(CACHE, 'utf8')), source: 'cache' };
    }
  } catch { /* no cache yet */ }
  const fresh = await fetchFeed();
  if (fresh) {
    try {
      const tmp = CACHE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(fresh)); fs.renameSync(tmp, CACHE);
    } catch { /* cache write is best-effort */ }
    return { events: fresh, source: 'feed' };
  }
  // stale cache beats nothing
  try { return { events: JSON.parse(fs.readFileSync(CACHE, 'utf8')), source: 'stale-cache' }; }
  catch { return null; }
}

export interface NewsCheck { blocked: boolean; reason: string }

/**
 * Is `instrument` inside a high-impact news blackout right now?
 * Fails OPEN (blocked:false with a warning reason) when no calendar is available.
 */
export async function newsBlackout(instrument: string, nowMs = Date.now()): Promise<NewsCheck> {
  const ccys = CCYS[instrument];
  if (!ccys) return { blocked: false, reason: 'instrument not news-mapped' };
  const cal = await getCalendar();
  if (!cal) return { blocked: false, reason: 'WARNING: no calendar available (feed + cache both failed) — trading unguarded' };
  for (const ev of cal.events) {
    if (String(ev.impact).toLowerCase() !== 'high') continue;
    if (!ccys.includes(String(ev.country).toUpperCase())) continue;
    const t = Date.parse(ev.date);
    if (!Number.isFinite(t)) continue;
    if (nowMs >= t - BEFORE_MS && nowMs <= t + AFTER_MS) {
      const mins = Math.round((t - nowMs) / 60000);
      return {
        blocked: true,
        reason: `high-impact ${ev.country} news ${mins >= 0 ? `in ${mins}m` : `${-mins}m ago`}: "${ev.title}" — entries blocked 15m before to 30m after`,
      };
    }
  }
  return { blocked: false, reason: `clear (${cal.source})` };
}
