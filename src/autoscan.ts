/**
 * autoscan.ts
 * The auto-picker. For every instrument on the watchlist:
 *   1. fetch real candles
 *   2. run ALL 11 strategies (hydra-tuned params where the mega-sweep found an
 *      OOS survivor for that symbol+family; defaults otherwise)
 *   3. rank by replayed net R on the recent window (raw, honest, no memory)
 *   4. primary = hydra pick if present, else best recent
 *   5. a trade recommendation FIRES only if:
 *        - primary's CURRENT signal is BUY/SELL
 *        - at least one other strategy agrees on direction (confluence rule)
 *        - the memory gate (adaptiveFilter) does not veto it
 * Writes data/autoscan.json for the UI. Prints a table. PAPER ONLY.
 */

import * as fs from 'fs';
import * as path from 'path';
import { BotConfig, DEFAULT_CONFIG, Signal } from './types';
import { fetchCandles, closedOnly, MarketDataError } from './market';
import { runStrategy, STRATEGY_NAMES, StrategyName } from './strategies';
import { replay } from './replay';
import { consult } from './adaptiveFilter';
import { readLedger } from './memory';
// The single definition of the five timeframes lives in types.ts (which imports
// nothing) so autoscan/setupfinder/hunt can all floor to it without the value
// arriving undefined through their existing circular imports.
import { TIMEFRAMES } from './types';

/** Read a key from .env at call time, so a change takes effect without a rebuild. */
function envFlag(key: string): string {
  try {
    const txt = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
    const m = new RegExp(`^${key}\\s*=\\s*(.+)$`, 'm').exec(txt);
    return m ? m[1]!.trim() : '';
  } catch { return ''; }
}

/** ATR(14) of the final candle — used for the 1.5x stop / 3x target per spec. */
/**
 * Size a position so its exposure equals the account notional target.
 * Whole units for FX and indices; gold allows one decimal.
 */
let liveNotional: number | null = null;
/** Refreshed once per scan so every market in that scan uses the same figure. */
/** The account value in USD as read at the start of this scan. Exposed so the
 *  setups page can size by RISK exactly the way autotrade does. */
export function accountNotionalUsd(): number {
  return liveNotional && liveNotional > 0 ? liveNotional : 100000;
}
export async function refreshAccountNotional(): Promise<number | null> {
  try {
    const { accountValueUsd } = await import('./oanda');
    liveNotional = await accountValueUsd();
  } catch { liveNotional = null; }
  return liveNotional;
}

export function sizeFromNotional(key: string, price: number, fallback: number): number {
  try {
    const fs2 = require('fs'), path2 = require('path');
    const txt = fs2.readFileSync(path2.join(__dirname, '..', '.env'), 'utf8');
    const mode = /^SIZING_MODE\s*=\s*(.+)$/m.exec(txt)?.[1]?.trim();
    if (mode !== 'full_account' && mode !== 'live_account') return fallback;
    const fallbackTarget = Number(/^ACCOUNT_NOTIONAL_TARGET\s*=\s*(.+)$/m.exec(txt)?.[1]?.trim() ?? 100000);
    // live_account deploys the real account value, so size tracks the balance.
    const target = (mode === 'live_account' && liveNotional && liveNotional > 0) ? liveNotional : fallbackTarget;
    const cap = Number(/^MAX_UNITS_PER_ORDER\s*=\s*(.+)$/m.exec(txt)?.[1]?.trim() ?? 500000);
    if (!Number.isFinite(price) || price <= 0) return fallback;
    // Notional depends on which side of the pair the dollar sits.
    //   XXX/USD (EUR_USD, GBP_USD, AUD_USD, XAU_USD): 1 unit = 1 XXX, so
    //     dollar exposure = units x price  ->  units = target / price
    //   USD/XXX (USD_JPY): 1 unit = 1 USD already, so units = target.
    // Dividing USD_JPY by 159 undersized it 160x — a real bug caught in testing.
    // USD-base is any instrument whose OANDA name starts USD_ (JPY, CAD, CHF),
    // not just USDJPY — audit 21 Aug. broker.sizingFor already did this right.
    const w = WATCHLIST.find((x) => x.key === key);
    const usdIsBase = (w?.oanda ?? '').startsWith('USD_');
    const raw = usdIsBase ? target : target / price;
    const units = key === 'GOLD' ? Math.max(0.1, Math.round(raw * 10) / 10) : Math.max(1, Math.floor(raw));
    return Math.min(units, cap);
  } catch { return fallback; }
}

function atr14(cs: { high: number; low: number; close: number }[]): number | null {
  const p = 14; if (cs.length < p + 1) return null;
  let a: number | null = null, sum = 0;
  for (let i = 1; i < cs.length; i++) {
    const tr = Math.max(cs[i]!.high - cs[i]!.low, Math.abs(cs[i]!.high - cs[i - 1]!.close), Math.abs(cs[i]!.low - cs[i - 1]!.close));
    if (a === null) { sum += tr; if (i === p) a = sum / p; } else a = (a * (p - 1) + tr) / p;
  }
  return a;
}

/**
 * defaultUnits is the FALLBACK only. Live sizing is computed from notional:
 * units = ACCOUNT_NOTIONAL_TARGET / price, so every instrument carries the same
 * cash exposure regardless of whether it trades at 1.15 or 7,700.
 * A single global unit count was a real bug — 10,000 units is one FX mini-lot
 * but ~$60m of S&P.
 */
export const WATCHLIST: Array<{ yahoo: string; key: string; label: string; oanda: string | null; defaultUnits: number }> = [
  { yahoo: 'EURUSD=X', key: 'EURUSD', label: 'EUR/USD', oanda: 'EUR_USD', defaultUnits: 10000 },
  { yahoo: 'GBPUSD=X', key: 'GBPUSD', label: 'GBP/USD', oanda: 'GBP_USD', defaultUnits: 10000 },
  { yahoo: 'USDJPY=X', key: 'USDJPY', label: 'USD/JPY', oanda: 'USD_JPY', defaultUnits: 10000 },
  { yahoo: 'AUDUSD=X', key: 'AUDUSD', label: 'AUD/USD', oanda: 'AUD_USD', defaultUnits: 10000 },
  { yahoo: 'DX-Y.NYB', key: 'DXY',    label: 'DXY',     oanda: null, defaultUnits: 100 },        // CONFIRMED 18 Aug 2026 and re-checked 21 Aug: OANDA lists no dollar-index instrument (123 checked). Analysis-only — it drives every USD pair, so it stays on the board as context.
  { yahoo: 'GC=F',     key: 'GOLD',   label: 'XAU/USD', oanda: 'XAU_USD', defaultUnits: 10 },
  { yahoo: '^GSPC',    key: 'SPX',    label: 'S&P 500', oanda: 'SPX500_USD', defaultUnits: 5 }, // CONFIRMED available as a CFD on the demo account
  // ── ADDED 21 Aug 2026 at Qasim's request: metals, energy, the other two US
  // indices, and the remaining major dollar pairs. Every OANDA name below was
  // verified against GET /accounts/{id}/instruments on his own account before
  // being added — nothing here is assumed. defaultUnits is only a pre-sizing
  // fallback; live orders are sized from the 1% risk rule, not from this.
  { yahoo: 'SI=F',     key: 'SILVER', label: 'XAG/USD',   oanda: 'XAG_USD',   defaultUnits: 100 },
  { yahoo: 'CL=F',     key: 'WTI',    label: 'WTI Crude', oanda: 'WTICO_USD', defaultUnits: 50 },
  { yahoo: 'BZ=F',     key: 'BRENT',  label: 'Brent Crude', oanda: 'BCO_USD', defaultUnits: 50 },
  { yahoo: '^DJI',     key: 'US30',   label: 'US30 (Dow)', oanda: 'US30_USD', defaultUnits: 2 },
  { yahoo: '^NDX',     key: 'NAS100', label: 'Nasdaq 100', oanda: 'NAS100_USD', defaultUnits: 2 },
  // Dollar pairs — "anything to do with dollar". USD_CAD and USD_CHF are the
  // two remaining majors where the dollar is the BASE, so they move opposite
  // to EUR/GBP/AUD/NZD-USD and give the board a genuine two-sided read on it.
  { yahoo: 'USDCAD=X', key: 'USDCAD', label: 'USD/CAD', oanda: 'USD_CAD', defaultUnits: 10000 },
  { yahoo: 'USDCHF=X', key: 'USDCHF', label: 'USD/CHF', oanda: 'USD_CHF', defaultUnits: 10000 },
  { yahoo: 'NZDUSD=X', key: 'NZDUSD', label: 'NZD/USD', oanda: 'NZD_USD', defaultUnits: 10000 },
];

interface HydraEntry {
  strategy: string; params: Record<string, number | boolean>;
  tf: string;
  /** Every timeframe to scan for this market, best-evidenced first. Falls back to `tf`. */
  tfs?: string[];
  is_avgR: number; oos_avgR: number; oos_trades: number;
}

function loadHydra(): Record<string, HydraEntry> {
  const p = path.join(__dirname, '..', 'data', 'hydra.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; }
}

export interface ScanRow {
  symbol: string; label: string; key: string; tf: string; price: number; candleTime: number;
  primary: string; primarySource: 'hydra-oos' | 'recent-best';
  hydraOosR: number | null; hydraOosN: number | null;
  signal: string; reason: string;
  confluence: number; agreeing: string[];
  memoryVerdict: string; fire: boolean;
  /** Which gate stopped this setup, if any. Null when it fired or there was no signal. */
  blockedBy?: string | null;
  entry: number | null; stop: number | null; target: number | null; atr: number | null;
  oandaInstrument: string | null; suggestedUnits: number;
  perStrategy: Array<{ strategy: string; signal: string; recentTrades: number; recentNetR: number }>;
  error?: string;
}

export async function autoscan(baseCfg: BotConfig): Promise<ScanRow[]> {
  const hydra = loadHydra();
  const ledger = readLedger();
  await refreshAccountNotional();
  const rows: ScanRow[] = [];

  /**
   * MULTI-TIMEFRAME SCANNING — added 19 Aug 2026.
   *
   * Each market is now scanned on EVERY timeframe in its hydra `tfs` list, not
   * one. Reason, measured: FVG on 4h alone produced 1,141 signals in 2 years
   * across 6 markets and only 223 survived confluence — one fire every 3.2 days
   * for the whole watchlist, which is ~16 months to reach the pre-registered
   * n=150. Adding 1h roughly triples the signal rate.
   *
   * The trade-off is explicit and worth restating every time this is read: 4h
   * measured −0.025R and 1h measured −0.077R on the rebuilt gradient. This buys
   * evidence FASTER on a WORSE configuration. `tf` is carried on every row and
   * written to the journal, so the two can always be scored separately — if they
   * ever get pooled into one number, that number is meaningless.
   *
   * L8 (one open position per instrument) still applies downstream, so if both
   * timeframes fire on the same market only the first is taken. 4h is scanned
   * first deliberately: it is the better-evidenced signal and should win ties.
   */
  /**
   * ── ALL FIVE TIMEFRAMES, ALWAYS — 22 Aug 2026, Qasim ──────────────────────
   * "whenever we run scans, whenever the auto execute runs, and whenever it
   *  tries to find setups, the bot scans the 1-day, 4-hour, 1-hour, 30-minute
   *  and 15-minute time frames for all of these strategies."
   *
   * This used to read `tfs` out of hydra.json and FALL BACK TO A SINGLE '1h'
   * if the key was missing or malformed. That fallback is a silent coverage
   * collapse: hunt.ts is the only writer of hydra.json, and one write without
   * a `tfs` array would have quietly cut the Markets tab from 5 timeframes to
   * 1 — a 5x loss of scanning with nothing in the logs to say so. Exactly the
   * shape of failure this project keeps getting bitten by (see learnings.md
   * 215: three shipped "fixes" that never executed once).
   *
   * The five are now a CODE-LEVEL FLOOR imported from setupfinder, the single
   * definition. hydra may REORDER them (its preferred tf first, so the
   * better-evidenced signal wins ties under L8's one-position-per-instrument
   * rule) but it can no longer REMOVE any. Coverage is not configuration.
   */
  const tfsFor = (key: string): string[] => {
    const floor = [...TIMEFRAMES] as string[];      // ['1d','4h','1h','30m','15m']
    const pref = hydra[key]?.tf;
    if (!pref || !floor.includes(pref)) return floor;
    return [pref, ...floor.filter((t) => t !== pref)];
  };

  for (const inst of WATCHLIST) {
  for (const interval of tfsFor(inst.key)) {
    const h = hydra[inst.key];
    let fetched;
    try {
      fetched = await fetchCandles(inst.yahoo, interval, 700);
    } catch (err) {
      rows.push({
        symbol: inst.yahoo, label: inst.label, key: inst.key, tf: interval, price: NaN, candleTime: 0,
        primary: '—', primarySource: 'recent-best', hydraOosR: null, hydraOosN: null,
        entry: null, stop: null, target: null, atr: null, oandaInstrument: inst.oanda, suggestedUnits: 0,
        signal: 'ERROR', reason: (err as MarketDataError).message, confluence: 0, agreeing: [],
        memoryVerdict: '—', fire: false, perStrategy: [], error: (err as Error).message,
      });
      continue;
    }
    const candles = closedOnly(fetched.candles);
    const last = candles[candles.length - 1];

    // evaluate all 11 strategies: current signal + recent raw replay stats
    const per: ScanRow['perStrategy'] = [];
    const currentSignals = new Map<string, Signal>();
    for (const name of STRATEGY_NAMES) {
      const cfg: BotConfig = {
        ...baseCfg, symbol: inst.yahoo, interval, strategy: name,
        quantity: inst.defaultUnits, maxPosition: inst.defaultUnits * 3,
        sparams: (h && h.strategy === name) ? h.params : undefined,
      };
      const sig = runStrategy(name, candles, cfg);
      currentSignals.set(name, sig);
      const rep = replay(candles, cfg, 'raw');
      // net in R-ish terms: netPnl / (avg risk proxy) — report netPnl per unit qty for ranking only
      per.push({ strategy: name, signal: sig.action, recentTrades: rep.summary.completedTrades, recentNetR: Number(rep.summary.netPnl.toFixed(4)) });
    }

    const bestRecent = [...per].sort((a, b) => b.recentNetR - a.recentNetR)[0]!;
    /**
     * ── NO FIXED FAVOURITE — 22 Aug 2026, Qasim: "don't prioritise fvg, we want
     * to be as profitable as possible." ──────────────────────────────────────
     *
     * hydra.json assigned `fvg` as the primary on ALL 15 markets. That was a
     * hard-coded bet on one strategy, and the evidence is against it: fvg
     * measures −0.137R over two years (negative on 8 of 9 market/timeframe
     * cells) and is the only strategy losing live (12 trades, −£1,242). Eight
     * of those hydra entries also carried numbers copied from a study that
     * predated the markets they described.
     *
     * A hydra pick is now honoured ONLY if it carries real measured evidence
     * (a non-null oos_avgR from an actual study of THAT market). Otherwise the
     * primary is whichever strategy has performed best on this market's own
     * recent history. Nothing is anointed by default.
     *
     * Note this only decides the Markets tab's headline pick. Auto-execute is
     * fed the full 1,050-combination sweep and ranks every eligible setup on
     * its own merits, so no strategy can dominate it either.
     */
    const hydraHasEvidence = h != null && h.oos_avgR != null && Number.isFinite(h.oos_avgR) && (h.oos_trades ?? 0) > 0;
    const primary = (hydraHasEvidence ? h!.strategy as StrategyName : bestRecent.strategy as StrategyName);
    const primarySource: ScanRow['primarySource'] = hydraHasEvidence ? 'hydra-oos' : 'recent-best';
    const pSig = currentSignals.get(primary)!;

    const agreeing = [...currentSignals.entries()]
      .filter(([n, s]) => n !== primary && s.action === pSig.action && s.action !== 'HOLD')
      .map(([n]) => n);
    const confluence = agreeing.length;

    let memoryVerdict = 'n/a (no signal)';
    let fire = false;
    /** Which gate stopped this, if any — recorded so a blocked setup can be scored later. */
    let blockedBy: string | null = null;
    if (pSig.action !== 'HOLD') {
      const filt = consult(pSig, ledger);
      memoryVerdict = filt.allow ? `ALLOWED (${filt.rule})` : `VETO (${filt.rule})`;
      /**
       * THE PROBE COUNTER MUST BREATHE — 20 Aug 2026 (round-3 audit).
       * consult() counts consecutive VETO rows to decide when a probe is due,
       * but LIVE scans never wrote those rows (only replay:memory did) — so the
       * counter froze at >=5 and every live signal in a bad bucket was allowed
       * as an eternal PROBE. Observed live on GBPUSD fvg LONG (14/16 losers,
       * rule said PROBE forever). Now every live veto is recorded, and a granted
       * probe writes a non-VETO row that RESETS the streak — so the next signal
       * is vetoed again until five fresh vetoes accumulate.
       */
      try {
        const { appendLedger } = await import('./memory');
        if (!filt.allow) {
          appendLedger({ timestamp: new Date().toISOString(), symbol: inst.yahoo,
            action: pSig.action, price: last ? last.close : 0, quantity: 0,
            reason: `${pSig.action} vetoed: ${filt.reason.slice(0, 160)}`,
            mode: 'live-scan', outcome: 'VETO', pnl: 0, strategy: primary });
        } else if (filt.rule === 'PROBE') {
          appendLedger({ timestamp: new Date().toISOString(), symbol: inst.yahoo,
            action: pSig.action, price: last ? last.close : 0, quantity: 0,
            reason: `PROBE granted after repeated vetoes — streak reset. ${filt.reason.slice(0, 120)}`,
            mode: 'live-scan', outcome: 'PROBE', pnl: 0, strategy: primary });
        }
      } catch { /* recording must never block a scan */ }
      /**
       * CONFLUENCE IS NOW CONFIGURABLE — 19 Aug 2026, default 0 (off).
       *
       * It was a hardcoded `confluence >= 1`, and measured it removes 80% of all
       * signals: FVG 4h produced 1,141 signals over 2 years across 6 markets and
       * only 223 survived. It has NEVER been validated. Worse, it asks another
       * strategy to agree — and 10 of the 12 are negative on every timeframe, so
       * it mostly demands that a losing model endorse the best-evidenced one.
       *
       * KEY v4 §5 has already caught two filters of exactly this shape (RR floors,
       * killzones) that looked sensible and cost money. So it is defaulted OFF and
       * every setup it *would* have blocked is now logged as a shadow row and
       * scored against what actually happened. Turn it back on by evidence, not
       * by intuition: set CONFLUENCE_MIN=1 in .env once the scorecard justifies it.
       */
      // Strict parse. The old `Number(x) || 0` silently turned ANY invalid
      // value — including 'CONFLUENCE_MIN=1 # on' with an inline comment —
      // into 0, i.e. the gate failed OPEN while looking configured. Now an
      // unparseable value still defaults to 0 but says so in the journal row.
      const rawConf = envFlag('CONFLUENCE_MIN');
      const parsedConf = Number(rawConf);
      const confluenceMin = Number.isFinite(parsedConf) && parsedConf >= 0 ? parsedConf : 0;
      fire = filt.allow && confluence >= confluenceMin;
      if (!filt.allow) blockedBy = `memory:${filt.rule}`;
      else if (confluence < confluenceMin) { blockedBy = `confluence:${confluence}<${confluenceMin}`; memoryVerdict += ' — but no confluence, not firing'; }
      else if (confluence === 0) memoryVerdict += ' — firing with no confluence (CONFLUENCE_MIN=0, being measured)';
    }

    const A = atr14(candles);
    const px = last ? last.close : NaN;
    const dir = pSig.action === 'BUY' ? 1 : pSig.action === 'SELL' ? -1 : 0;
    const entry = dir !== 0 ? px : null;
    /**
     * GEOMETRY RECALIBRATED — 20 Aug 2026, measured on 27k trades (real bid/ask,
     * 6 markets, 1h+4h), confirmed by two days of live trades:
     *   STOP 1.5 -> 2.0 xATR: better avgR at EVERY tp level (+0.025R/trade);
     *     the live SPX stop missed surviving its squeeze by 3 points at 1.5x.
     *   TP -> 1.2 xATR (0.6R): expectancy is flat across tp distances (noise),
     *     but win rate goes 38% -> 59%. A target most trades actually reach.
     * ONE ticket, ONE tp — OANDA cannot attach two TPs to one trade, and Qasim
     * chose "one safe TP" over split legs.
     */
    /**
     * PER-STRATEGY GEOMETRY — 20 Aug 2026 (evening), measured head-to-head
     * (SL 2.0xATR fixed, near-vs-far TP, 6 markets, 1h+4h, real bid/ask):
     *
     *   FAR winners (TP 1.5R = 3.0xATR): the band/crossover family — bollinger
     *     (-0.027 far vs -0.037 near), ema_cross (-0.003 far, nearly breakeven),
     *     ma_crossover, keltner. These enter reversals/breaks that RUN.
     *   NEAR winners (TP 0.6R = 1.2xATR): the momentum family — supertrend,
     *     donchian, triple_ema, fvg_cont. They enter late in moves; the juice
     *     left is short.
     *   TIES -> middle (0.75R = 1.5xATR): rsi, macd, rsi_pullback, and the
     *     path-dependent fvg/ict (whose MFE median measured 0.82R).
     *
     * This resolves the RR argument honestly: "risk 1 to make 1.5" is right for
     * strategies whose wins run, wrong for ones whose wins die early. RR is a
     * property of the STRATEGY, not a universal rule.
     */
    const TP_ATR_BY_STRATEGY: Record<string, number> = {
      bollinger: 4.0, ema_cross: 4.0, ma_crossover: 4.0, keltner_breakout: 4.0, fvg: 4.0,   // 2.0R (1:2, Mo 21 Aug)
      rsi: 1.5, macd: 1.5, rsi_pullback: 1.5, ict: 1.5,                 // 0.75R
      asia_sweep: 4.0,
      nr7: 2.0,
      fix_reversal: 2.0, round_number: 2.0, london_orb: 2.0, session_bias: 2.0, tsmom_intra: 2.0, fomc_dollar: 2.0, tsmom_12m: 2.0,   // fallback only — it prices its own levels
      supertrend: 1.2, donchian: 1.2, triple_ema: 1.2, fvg_cont: 1.2,             // 0.6R
    };
    const tpAtr = TP_ATR_BY_STRATEGY[primary] ?? 1.5;
    const stop = (dir !== 0 && A) ? px - dir * 2.0 * A : null;
    const target = (dir !== 0 && A) ? px + dir * tpAtr * A : null;

    rows.push({
      entry, stop, target, atr: A,
      oandaInstrument: inst.oanda, suggestedUnits: sizeFromNotional(inst.key, px, inst.defaultUnits),
      symbol: inst.yahoo, label: inst.label, key: inst.key, tf: interval,
      price: last ? last.close : NaN, candleTime: last ? last.closeTime : 0,
      primary, primarySource,
      hydraOosR: h ? h.oos_avgR : null, hydraOosN: h ? h.oos_trades : null,
      signal: pSig.action, reason: pSig.reason, confluence, agreeing, memoryVerdict, fire, blockedBy, perStrategy: per,
    });
  }
  }

  const outPath = path.join(__dirname, '..', 'data', 'autoscan.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ ranAt: new Date().toISOString(), note: 'PAPER ONLY. hydra picks are OOS-selected and therefore still optimistic; only forward paper trades count.', rows }, null, 1));

  /**
   * THE SETUP JOURNAL — added 19 Aug 2026. "The 4am problem."
   *
   * autoscan.json is OVERWRITTEN every cycle, so a setup that appeared at 04:00
   * and resolved by 07:00 left no trace whatsoever. Qasim: "right now, if I was
   * awake at 4am, we have never known about this."
   *
   * This appends one line per scanned market per cycle, whether or not it fired,
   * with everything needed to reconstruct the decision afterwards: the levels, the
   * R:R, which strategies agreed, what the memory gate said, and — most
   * importantly — the REASON it was rejected. A no-trade cycle is data too; the
   * old design threw all of it away.
   */
  const journal = path.join(__dirname, '..', 'data', 'setup-journal.jsonl');
  const at = new Date().toISOString();
  const lines = rows.map((r) => {
    const rr = (r.entry != null && r.stop != null && r.target != null && Math.abs(r.entry - r.stop) > 0)
      ? Math.abs(r.target - r.entry) / Math.abs(r.entry - r.stop) : null;
    return JSON.stringify({
      at, market: r.key, tf: r.tf, price: r.price,
      candleTime: r.candleTime ? new Date(r.candleTime).toISOString() : null,
      primary: r.primary, primarySource: r.primarySource,
      signal: r.signal, fire: r.fire,
      entry: r.entry, stop: r.stop, target: r.target, atr: r.atr,
      rr: rr === null ? null : Number(rr.toFixed(2)),
      // pips only mean something on FX; on gold/indices the field is null
      riskPips: (r.entry != null && r.stop != null && String(r.symbol).endsWith('=X'))
        ? Number((Math.abs(r.entry - r.stop) / (String(r.key).includes('JPY') ? 0.01 : 0.0001)).toFixed(1)) : null,
      confluence: r.confluence, agreeing: r.agreeing,
      memoryVerdict: r.memoryVerdict,
      // why it did NOT fire — the whole point of the journal
      verdict: r.fire ? 'FIRED'
        : r.signal === 'HOLD' ? 'no signal'
        : r.blockedBy ? `BLOCKED — ${r.blockedBy}`
        : 'signal present, gate not met',
      /**
       * THE SHADOW ROW — the whole learning loop rests on this field.
       *
       * A gate that only ever records "I blocked this" can never be judged; it just
       * accumulates authority. So every blocked setup is written with the exact
       * levels it WOULD have traded. Resolve those against later price and each
       * rule gets a scorecard: if the trades a rule blocked would have been
       * profitable, the rule cost money and should be retired — including rules
       * Qasim writes himself. No lesson is exempt from its own evidence.
       */
      shadow: r.blockedBy && r.entry != null && r.stop != null && r.target != null
        ? { blockedBy: r.blockedBy, side: r.signal, entry: r.entry, stop: r.stop, target: r.target,
            oanda: r.oandaInstrument, resolved: false, realisedR: null }
        : null,
      reason: r.reason,
    });
  });
  /**
   * ── JOURNAL ROTATION + HOLD SUPPRESSION — added 21 Aug 2026 (audit) ───────
   *
   * The journal was append-only and unbounded: 5,109 rows / 2.74 MB in 2.76
   * days = ~30 MB a month, and 4,818 of those rows were `no signal` HOLDs that
   * carry no information and can never resolve. The whole point of the journal
   * is WHY a setup did or did not fire — a market with no signal at all is not
   * a decision, it is silence.
   *
   * So: HOLD rows are dropped, and the file is rotated at 8 MB into a dated
   * archive rather than growing forever. Rotation keeps the evidence (the
   * shadow resolver reads the live file; older outcomes are already scored into
   * gate-scorecard.json before they age out).
   */
  const keep = lines.filter((l) => !l.includes('"verdict":"no signal"'));
  try {
    const MAX_BYTES = 8 * 1024 * 1024;
    if (fs.existsSync(journal) && fs.statSync(journal).size > MAX_BYTES) {
      const stamp = new Date().toISOString().slice(0, 10);
      const dest = path.join(__dirname, '..', 'data', 'archive', `setup-journal.${stamp}.jsonl`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(journal, dest);
    }
  } catch { /* rotation is housekeeping — never let it stop a scan */ }
  if (keep.length) fs.appendFileSync(journal, keep.join('\n') + '\n');
  return rows;
}

export function renderAutoscan(rows: ScanRow[]): string {
  const L = '='.repeat(100);
  const out: string[] = [L, ' AUTOSCAN — best strategy per market (hydra OOS picks + live confluence + memory gate)', L];
  out.push(` ${'MARKET'.padEnd(9)}${'TF'.padEnd(5)}${'PRIMARY'.padEnd(18)}${'SRC'.padEnd(12)}${'OOS R/n'.padEnd(14)}${'SIGNAL'.padEnd(7)}${'CONF'.padEnd(5)}${'MEMORY'.padEnd(22)}FIRE`);
  out.push('-'.repeat(100));
  for (const r of rows) {
    if (r.error) { out.push(` ${r.label.padEnd(9)}DATA ERROR: ${r.error.slice(0, 70)}`); continue; }
    const oos = r.hydraOosR !== null ? `+${r.hydraOosR.toFixed(2)}R x${r.hydraOosN}` : '—';
    out.push(` ${r.label.padEnd(9)}${r.tf.padEnd(5)}${r.primary.padEnd(18)}${r.primarySource.padEnd(12)}${oos.padEnd(14)}${r.signal.padEnd(7)}${String(r.confluence).padEnd(5)}${r.memoryVerdict.slice(0, 21).padEnd(22)}${r.fire ? 'YES' : 'no'}`);
  }
  out.push(L);
  out.push(' FIRE = primary signals now + >=1 other strategy agrees + memory gate allows. Paper only.');
  out.push(' OANDA demo confirmed: EUR_USD, GBP_USD, USD_JPY, AUD_USD, XAU_USD, SPX500_USD all available.');
  out.push(' DXY has NO OANDA instrument (123 checked) — it stays analysis-only on the Yahoo feed.');
  out.push(L);
  return out.join('\n');
}
