/**
 * broker.ts
 * DEMO-ONLY order placement against the OANDA v20 PRACTICE account.
 *
 * Every order placed through this module uses fake money on a practice
 * account. Guards, all of which must pass or the order is refused:
 *
 *   G1  host is hard-coded to api-fxpractice.oanda.com (the live host string
 *       does not appear in this file and cannot be injected)
 *   G2  account id must match the practice prefix ^101-
 *   G3  .env must set OANDA_ALLOW_DEMO_ORDERS=true
 *   G4  a stop loss is MANDATORY — an order without one is refused
 *       (project spec: never open a trade with no valid stop-loss attached)
 *   G5  |units| must be <= MAX_UNITS_PER_ORDER
 *   G6  instrument must be on the confirmed watchlist map
 *
 * Two callers place orders through this module: the console's EXECUTE button
 * (a human decision) and autotrade.ts, which — while armed — places orders on
 * its own every 15-minute autoscan cycle. This header used to claim the bot
 * never calls this unprompted; that stopped being true the day auto-execute
 * was built, and a safety header that describes a safer system than the one
 * that exists is worse than none. Both paths go through the same guards above,
 * and everything is pinned to the practice account.
 */

import * as fs from 'fs';
import * as path from 'path';
import { loadOandaCfg, OANDA_MAP, fetchAccount, accountValueUsd } from './oanda';

const PRACTICE_HOST = 'https://api-fxpractice.oanda.com';   // G1
const PRACTICE_PREFIX = /^101-/;                             // G2

function envFlag(key: string): string {
  try {
    const txt = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
    const m = new RegExp(`^${key}\\s*=\\s*(.+)$`, 'm').exec(txt);
    return m ? m[1]!.trim() : '';
  } catch { return ''; }
}

export interface OrderRequest {
  /** Validate everything and report the exact payload WITHOUT sending it. */
  dryRun?: boolean;
  symbol: string;            // watchlist symbol, e.g. GBPUSD=X
  side: 'BUY' | 'SELL';
  units: number;             // absolute; sign applied from side
  stopLoss: number;          // price — MANDATORY
  takeProfit?: number;       // price — optional
  reason: string;            // logged to the ledger
}

export interface OrderResult {
  ok: boolean;
  message: string;
  orderId?: string;
  tradeId?: string;
  fillPrice?: number;
  units?: number;
  instrument?: string;
  raw?: unknown;
}

/**
 * Instrument precision, fetched from OANDA and cached. Hardcoding these was a
 * real bug: SPX500_USD allows 1 decimal (guessed 2) and XAU_USD allows 3
 * (guessed 2), so orders were rejected with
 * "price with more precision than is allowed". Never guess broker metadata.
 */
interface InstMeta { displayPrecision: number; tradeUnitsPrecision: number; minimumTradeSize: number; marginRate: number; maximumOrderUnits: number }
let metaCache: Record<string, InstMeta> | null = null;

export async function instrumentMeta(timeoutMs = 20000): Promise<Record<string, InstMeta>> {
  if (metaCache) return metaCache;
  const cfg = loadOandaCfg();
  if (!cfg) return {};
  const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const res = await fetch(`${PRACTICE_HOST}/v3/accounts/${cfg.accountId}/instruments`, {
      signal: c.signal, headers: { Authorization: `Bearer ${cfg.token}` },
    });
    if (!res.ok) return {};
    const j = await res.json() as { instruments?: Array<Record<string, string | number>> };
    const out: Record<string, InstMeta> = {};
    for (const i of j.instruments ?? []) {
      out[String(i.name)] = {
        displayPrecision: Number(i.displayPrecision ?? 5),
        tradeUnitsPrecision: Number(i.tradeUnitsPrecision ?? 0),
        minimumTradeSize: Number(i.minimumTradeSize ?? 1),
        marginRate: Number(i.marginRate ?? 0.0333),
        maximumOrderUnits: Number(i.maximumOrderUnits ?? 1e8),
      };
    }
    metaCache = out;
    return out;
  } catch { return {}; } finally { clearTimeout(t); }
}

/** Round a price to exactly what the instrument accepts. */
function roundPrice(v: number, dp: number): string {
  return (Math.round(v * 10 ** dp) / 10 ** dp).toFixed(dp);
}

export function ordersEnabled(): { enabled: boolean; reason: string } {
  const cfg = loadOandaCfg();
  if (!cfg) return { enabled: false, reason: 'No OANDA credentials in .env.' };
  if (!PRACTICE_PREFIX.test(cfg.accountId)) {
    return { enabled: false, reason: `Account ${cfg.accountId} is not a practice account (must start with 101-). Refusing.` };
  }
  if (envFlag('OANDA_ALLOW_DEMO_ORDERS').toLowerCase() !== 'true') {
    return { enabled: false, reason: 'OANDA_ALLOW_DEMO_ORDERS is not true in .env.' };
  }
  return { enabled: true, reason: `Demo orders enabled on practice account ${cfg.accountId}.` };
}

/**
 * ── THE HOUSE RULES — one definition, used by every path ──────────────────
 * These live in broker.ts because placeDemoOrder is the single choke point
 * every order passes through: automatic, manual, console, script. Defining
 * them anywhere else lets a caller route around them, which is exactly how a
 * console order went on at 1.52:1 and how the setups page offered a position
 * risking 8.3% of the account.
 */
/** Minimum risk-to-reward on ANY order. Qasim: "risk 1% to make 2%." */
export const MIN_RR = 2.0;
/**
 * Hard ceiling on risk per position, as a fraction of NAV. The rule is 1%;
 * the cap sits at 1.2% so honest rounding, unit granularity and a few pips of
 * slippage cannot trip it, while anything sized by the wrong model (notional
 * rather than risk) is caught immediately.
 */
export const RISK_CAP = 0.012;

/**
 * Current executable price for an instrument on the side we are about to take:
 * ask for a BUY, bid for a SELL. Used to verify risk and reward against the
 * price we will actually get rather than against a stale signal price.
 */
async function refPrice(instrument: string, side: 'BUY' | 'SELL', timeoutMs = 8000): Promise<number | null> {
  const cfg = loadOandaCfg();
  if (!cfg) return null;
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const res = await fetch(`${PRACTICE_HOST}/v3/accounts/${cfg.accountId}/pricing?instruments=${encodeURIComponent(instrument)}`, {
      signal: c.signal, headers: { Authorization: `Bearer ${cfg.token}` },
    });
    if (!res.ok) return null;
    const j = await res.json() as { prices?: Array<{ bids?: Array<{ price: string }>; asks?: Array<{ price: string }> }> };
    const p = j.prices?.[0];
    const v = Number(side === 'BUY' ? p?.asks?.[0]?.price : p?.bids?.[0]?.price);
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch { return null; } finally { clearTimeout(t); }
}

export async function placeDemoOrder(req: OrderRequest, timeoutMs = 25000): Promise<OrderResult> {
  const gate = ordersEnabled();
  if (!gate.enabled) return { ok: false, message: `REFUSED — ${gate.reason}` };
  const cfg = loadOandaCfg()!;

  const instrument = OANDA_MAP[req.symbol];                                    // G6
  if (!instrument) return { ok: false, message: `REFUSED — ${req.symbol} has no OANDA instrument (DXY is analysis-only).` };

  if (!Number.isFinite(req.stopLoss) || req.stopLoss <= 0) {                   // G4
    return { ok: false, message: 'REFUSED — no valid stop-loss price. The spec forbids opening a trade without one.' };
  }
  const maxUnits = Number(envFlag('MAX_UNITS_PER_ORDER') || 500000);            // G5
  // gold trades in 0.1 increments; everything else in whole units
  const rawUnits = Math.abs(req.units);
  const units = OANDA_MAP[req.symbol] === 'XAU_USD' ? Math.round(rawUnits * 10) / 10 : Math.floor(rawUnits);
  if (!Number.isFinite(units) || units <= 0) return { ok: false, message: 'REFUSED — units must be a positive number.' };
  if (units > maxUnits) return { ok: false, message: `REFUSED — ${units} units exceeds MAX_UNITS_PER_ORDER (${maxUnits}).` };

  const signed = req.side === 'BUY' ? units : -units;

  // Ask OANDA what precision this instrument actually accepts.
  const meta = await instrumentMeta();
  const m = meta[instrument];
  if (!m) return { ok: false, message: `REFUSED — could not read ${instrument} precision from OANDA; not guessing.` };
  const dp = m.displayPrecision;

  if (units < m.minimumTradeSize) {
    return { ok: false, message: `REFUSED — ${units} units is below the ${instrument} minimum of ${m.minimumTradeSize}.` };
  }
  // stop must sit on the losing side of entry for the direction
  const ref = req.takeProfit ?? req.stopLoss;
  if (req.side === 'BUY' && req.takeProfit && req.takeProfit <= req.stopLoss) {
    return { ok: false, message: 'REFUSED — take-profit must be above the stop-loss on a BUY.' };
  }
  if (req.side === 'SELL' && req.takeProfit && req.takeProfit >= req.stopLoss) {
    return { ok: false, message: 'REFUSED — take-profit must be below the stop-loss on a SELL.' };
  }
  void ref;

  /**
   * ── G7: THE HOUSE RULES, ENFORCED AT THE ORDER — added 21 Aug 2026 (audit) ──
   *
   * Everything above only compared the take-profit to the STOP; nothing ever
   * compared either to the ENTRY, and nothing checked position size at all. So
   * the two rules Qasim treats as absolute — risk exactly 1% of NAV, never take
   * less than 1:2 — were enforced only inside autotrade's automatic path. Every
   * manual EXECUTE from the console bypassed both.
   *
   * That was not theoretical. Live evidence:
   *   · tx 420 (21 Aug): a console order went on at R:R 1.52 and 0.22% risk.
   *   · The setups page offered a WTI trade sized at 1,543 units = 8.3% of NAV,
   *     8x the rule, because it sizes by notional exposure rather than by risk.
   *
   * placeDemoOrder is the ONE function every path funnels through — automatic,
   * manual, console, script. So the invariants belong here, where nothing can
   * route around them.
   */
  const px = await refPrice(instrument, req.side, timeoutMs);
  if (px === null) return { ok: false, message: 'REFUSED — could not read a reference price to verify risk and reward.' };

  const dir = req.side === 'BUY' ? 1 : -1;
  const stopDist = (px - req.stopLoss) * dir;
  if (!(stopDist > 0)) {
    return { ok: false, message: `REFUSED — stop ${req.stopLoss} is on the wrong side of the market (${px}) for a ${req.side}.` };
  }

  // G7a — reward must be at least MIN_RR times the risk, measured from ENTRY.
  if (req.takeProfit === undefined || !Number.isFinite(req.takeProfit)) {
    return { ok: false, message: `REFUSED — every order needs a take-profit so its risk-to-reward can be checked (house minimum ${MIN_RR}:1).` };
  }
  const rr = ((req.takeProfit - px) * dir) / stopDist;
  if (rr < MIN_RR - 0.02) {
    return { ok: false, message: `REFUSED — this is ${rr.toFixed(2)}:1. The house minimum is ${MIN_RR}:1 (risk 1% to make ${MIN_RR}%). Move the target to ${(px + dir * MIN_RR * stopDist).toFixed(dp)} or better.` };
  }

  // G7b — the position may not risk more than RISK_CAP of NAV. Sizing lives in
  // the callers; this is the backstop that catches a caller sizing by notional.
  const sz = await sizingFor(req.symbol, px);
  if ('error' in sz) {
    // Was `if (!('error' in sz))` — any OANDA hiccup silently SKIPPED the risk
    // cap entirely. A guard that disappears when the broker is flaky is not a
    // guard (audit, 21 Aug 2026).
    return { ok: false, message: `REFUSED — could not size this order to verify the risk cap (${sz.error}).` };
  }
  {
    const riskUsd = stopDist * units * (sz.usdPerUnit / px);
    const pctOfNav = riskUsd / sz.navUsd;
    /**
     * TOLERANCE FOR THE DRIFT WE ALREADY ACCEPT — audit fix, 21 Aug 2026.
     *
     * autotrade sizes from the SIGNAL entry; this guard measures from the LIVE
     * price. The stale-price guard upstream tolerates drift up to 25% of the
     * stop distance, so a correctly-sized 1.00% order can legitimately arrive
     * here computing as 1.25% and be refused — the guard would reject exactly
     * the orders the rules produced. The cap therefore allows the same 25%
     * drift band before it bites, which still catches the real target: a
     * position sized by notional rather than by risk (those come in at 5-10x,
     * not 1.25x).
     */
    const capWithDrift = RISK_CAP * 1.25;
    if (pctOfNav > capWithDrift) {
      const safeUnits = Math.floor((sz.navUsd * RISK_CAP) / (stopDist * (sz.usdPerUnit / px)));
      return {
        ok: false,
        message: `REFUSED — ${units} units risks ${(pctOfNav * 100).toFixed(2)}% of the account, over the ${(RISK_CAP * 100).toFixed(1)}% cap. Use ${safeUnits} units for a 1% risk on this stop.`,
      };
    }
  }

  const body = {
    order: {
      type: 'MARKET',
      instrument,
      units: String(signed),
      timeInForce: 'FOK',
      positionFill: 'REDUCE_FIRST',
      stopLossOnFill: { price: roundPrice(req.stopLoss, dp), timeInForce: 'GTC' },
      ...(req.takeProfit ? { takeProfitOnFill: { price: roundPrice(req.takeProfit, dp), timeInForce: 'GTC' } } : {}),
      clientExtensions: { tag: 'meridian-paper-bot', comment: req.reason.slice(0, 100),
      // Idempotency (24 Aug audit): deterministic per (instrument,side,units,minute) —
      // a double-click or timeout-retry now rejects at OANDA instead of double-filling.
      id: 'mrd-' + Buffer.from(`${instrument}|${req.side}|${req.units}|${Math.floor(Date.now() / 60000)}`).toString('base64url').slice(0, 40) },
    },
  };

  if (req.dryRun) {
    return {
      ok: true,
      message: `DRY RUN — payload valid, nothing sent. ${req.side} ${units} ${instrument}, ` +
        `stop ${roundPrice(req.stopLoss, dp)}${req.takeProfit ? `, target ${roundPrice(req.takeProfit, dp)}` : ''} (${dp} dp).`,
      instrument, units: signed, raw: body,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${PRACTICE_HOST}/v3/accounts/${cfg.accountId}/orders`, {
      method: 'POST', signal: controller.signal,
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return { ok: false, message: `Could not reach OANDA practice API: ${(e as Error).message}` };
  } finally { clearTimeout(timer); }

  const json = await res.json().catch(() => ({})) as Record<string, any>;
  if (!res.ok) {
    return { ok: false, message: `OANDA rejected the order (HTTP ${res.status}): ${json.errorMessage ?? JSON.stringify(json).slice(0, 250)}`, raw: json };
  }
  const fill = json.orderFillTransaction;
  if (!fill) {
    const cancel = json.orderCancelTransaction;
    return { ok: false, message: `Order not filled${cancel ? ` — ${cancel.reason}` : ''}.`, raw: json };
  }
  return {
    ok: true,
    message: `FILLED — ${req.side} ${units} ${instrument} @ ${fill.price} on practice account ${cfg.accountId}.`,
    orderId: fill.orderID, tradeId: fill.tradeOpened?.tradeID,
    fillPrice: Number(fill.price), units: signed, instrument, raw: json,
  };
}

export interface OpenTrade {
  id: string; instrument: string; units: number; price: number; unrealizedPL: number;
  openTime: string; marginUsed: number;
  stopLoss: number | null; takeProfit: number | null;
  /** Live mid price implied by the broker's own unrealised P&L. */
  currentPrice: number | null;
  /** 0..1 progress from entry toward the target (negative = moving toward the stop). */
  progress: number | null;
  riskUsd: number | null; rewardUsd: number | null;
}

/**
 * Everything the trade ticket needs to draw a size slider: what one unit costs,
 * how much margin it ties up, and therefore the most the account could carry.
 */
export interface SizingInfo {
  instrument: string; price: number; navUsd: number; currency: string; navNative: number;
  marginRate: number; minUnits: number; unitStep: number;
  unitsAt1x: number; maxUnitsByMargin: number; hardCap: number; maxUnits: number;
  usdPerUnit: number;
}
export async function sizingFor(symbol: string, price: number): Promise<SizingInfo | { error: string }> {
  const instrument = OANDA_MAP[symbol];
  if (!instrument) return { error: `${symbol} is not tradable at OANDA (analysis only).` };
  const [meta, acct] = await Promise.all([instrumentMeta(), fetchAccount()]);
  const m = meta[instrument];
  if (!m) return { error: `Could not read ${instrument} details from OANDA.` };
  if (!acct.linked) return { error: acct.reason };

  const navUsd = (await accountValueUsd()) ?? acct.nav;

  // For USD-base pairs one unit is one dollar; otherwise a unit costs `price`.
  const usdIsBase = instrument.startsWith('USD_');
  const usdPerUnit = usdIsBase ? 1 : price;

  const unitsAt1x = Math.max(m.minimumTradeSize, navUsd / usdPerUnit);
  const maxUnitsByMargin = navUsd / (usdPerUnit * m.marginRate);
  const hardCap = Number(envFlag('MAX_UNITS_PER_ORDER') || 500000);

  /**
   * NOTIONAL CAP — added 19 Aug 2026.
   *
   * MAX_UNITS_PER_ORDER caps UNITS, not exposure, and one unit means wildly
   * different things per instrument. Measured on the live account: the 500,000-unit
   * cap permitted $578k of EUR_USD but $1,508,534 of SPX500_USD from just 196 units,
   * because one index unit is ~6,650x one EUR/USD unit. Three max positions came to
   * ~$2.59M, roughly 19x NAV and ~72% margin utilisation — within sight of OANDA's
   * closeout. Exactly the class of bug autoscan.ts:73-79 says was already fixed once.
   *
   * This caps what actually matters. Also subtracts margin already committed by
   * open positions, which maxUnitsByMargin never did.
   */
  const maxNotionalMult = Number(envFlag('MAX_NOTIONAL_MULTIPLE') || 3);
  const maxUnitsByNotional = (navUsd * maxNotionalMult) / usdPerUnit;
  // marginUsed is in ACCOUNT currency (GBP); navUsd is USD. Convert before subtracting.
  const fx = acct.nav > 0 ? navUsd / acct.nav : 1;
  const freeNavUsd = Math.max(navUsd - (acct.marginUsed ?? 0) * fx, navUsd * 0.1);
  const maxUnitsByFreeMargin = freeNavUsd / (usdPerUnit * m.marginRate);
  const round = (u: number): number => m.tradeUnitsPrecision > 0
    ? Math.round(u * 10 ** m.tradeUnitsPrecision) / 10 ** m.tradeUnitsPrecision
    : Math.floor(u);

  return {
    instrument, price, navUsd, currency: acct.currency, navNative: acct.nav,
    marginRate: m.marginRate, minUnits: m.minimumTradeSize,
    unitStep: m.tradeUnitsPrecision > 0 ? 10 ** -m.tradeUnitsPrecision : 1,
    unitsAt1x: round(unitsAt1x),
    maxUnitsByMargin: round(maxUnitsByMargin),
    hardCap,
    maxUnits: round(Math.min(maxUnitsByMargin, maxUnitsByFreeMargin, maxUnitsByNotional, hardCap, m.maximumOrderUnits)),
    usdPerUnit,
  };
}

/**
 * BROKER RECONCILIATION — added 19 Aug 2026 (evening).
 *
 * The gap this closes: ledger rows were only written when THIS code placed or
 * closed an order. A stop-loss or take-profit filling on OANDA's side — which is
 * how most trades end — left no ledger row at all. The audit flagged it
 * ("bracket exits are never written to the ledger") and it surfaced the same
 * day: the SPX short stopped out at the broker and the track record showed
 * NO DATA. The live scorecard is built on the ledger, so broker-side closes
 * MUST reach it or the whole live-only measurement is fiction.
 *
 * Pulls closed trades from OANDA, appends one WIN/LOSS row per close the ledger
 * has not seen, and remembers what it recorded in data/broker-sync.json.
 * Read-only against the broker; idempotent; throttled by the caller.
 */
const SYNC_FILE = path.join(__dirname, '..', 'data', 'broker-sync.json');

/**
 * ── ANCHOR BACKFILL — added 21 Aug 2026 (audit finding) ─────────────────────
 *
 * The learning loop needs an anchor (real fill + real 1R) for every trade, and
 * refuses to invent one. Anchors are written at placement time, so anything the
 * bot did NOT place — manual console orders, trades opened on an older build,
 * anything placed while the anchor write failed — has no record and is
 * permanently invisible. The audit measured the damage: the learner could see
 * 12 of 28 closed trades, and the "honest" −0.019R figure was computed on 8
 * positions while 16 closes sat unexamined, including a +$412 GBP/USD winner.
 *
 * Every fact needed to rebuild an anchor is in OANDA's own transaction stream:
 * the ORDER_FILL that opened the trade carries the true fill price, and the
 * ON_FILL stop-loss order that followed it carries the true 1R distance. This
 * reconstructs anchors from that record rather than guessing, and never
 * overwrites an anchor that already exists (the placement-time one is closer to
 * the truth because it knows the INTENDED risk, not just the attached stop).
 *
 * NOTE: `GET /trades?state=ALL` returns an empty array on this account — the
 * same quirk syncClosedTrades already documents — so the transaction stream is
 * the only source.
 */
export async function backfillAnchors(timeoutMs = 25000): Promise<{ added: number; scanned: number }> {
  const cfg = loadOandaCfg();
  if (!cfg || !PRACTICE_PREFIX.test(cfg.accountId)) return { added: 0, scanned: 0 };
  const existing = loadAnchors();

  const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs);
  let txs: Array<Record<string, any>> = [];
  try {
    const res = await fetch(`${PRACTICE_HOST}/v3/accounts/${cfg.accountId}/transactions/sinceid?id=1`, {
      signal: c.signal, headers: { Authorization: `Bearer ${cfg.token}` },
    });
    if (!res.ok) return { added: 0, scanned: 0 };
    txs = ((await res.json()) as { transactions?: Array<Record<string, any>> }).transactions ?? [];
  } catch { return { added: 0, scanned: 0 }; } finally { clearTimeout(t); }

  // Pass 1: every trade that was OPENED, with its true fill and time.
  const opened = new Map<string, { fill: number; dir: 1 | -1; placedAt: string; group?: string }>();
  for (const tx of txs) {
    if (tx.type !== 'ORDER_FILL' || !tx.tradeOpened) continue;
    const id = String(tx.tradeOpened.tradeID ?? '');
    const fill = Number(tx.price);
    const units = Number(tx.tradeOpened.units ?? tx.units);
    if (!id || !Number.isFinite(fill) || !Number.isFinite(units) || units === 0) continue;
    const comment = String(tx.clientExtensions?.comment ?? '');
    const grp = /grp\s+(\S+)/.exec(comment)?.[1];
    opened.set(id, { fill, dir: units > 0 ? 1 : -1, placedAt: String(tx.time ?? ''), ...(grp ? { group: grp } : {}) });
  }

  // Pass 2: the FIRST stop-loss attached to each trade defines its true 1R.
  // Later REPLACEMENT orders are ladder moves and must be ignored, or R would
  // shrink every time the stop trailed up and the whole scale would drift.
  const firstStop = new Map<string, number>();
  for (const tx of txs) {
    if (tx.type !== 'STOP_LOSS_ORDER') continue;
    const id = String(tx.tradeID ?? '');
    const px = Number(tx.price);
    if (!id || !Number.isFinite(px) || firstStop.has(id)) continue;
    firstStop.set(id, px);
  }

  let added = 0;
  for (const [id, o] of opened) {
    if (existing[id]) continue;                      // never overwrite a real anchor
    const sl = firstStop.get(id);
    if (sl === undefined) continue;                  // no stop recorded = cannot rebuild honestly
    const R = Math.abs(o.fill - sl);
    if (!(R > 0)) continue;
    saveAnchor(id, { fill: o.fill, R, dir: o.dir, placedAt: o.placedAt, ...(o.group ? { group: o.group } : {}) });
    added++;
  }
  return { added, scanned: opened.size };
}

export async function syncClosedTrades(timeoutMs = 20000): Promise<number> {
  const cfg = loadOandaCfg();
  if (!cfg || !PRACTICE_PREFIX.test(cfg.accountId)) return 0;

  let state: { lastTx: number; tradeStrat: Record<string, string>; tradeGroup?: Record<string, string>; resetAt?: string } = { lastTx: 0, tradeStrat: {}, tradeGroup: {} };
  try { state = { lastTx: 0, tradeStrat: {}, tradeGroup: {}, ...JSON.parse(fs.readFileSync(SYNC_FILE, 'utf8')) }; } catch { /* first run */ }

  /**
   * NOTE: `trades?state=CLOSED` returns [] on this account (verified live,
   * HTTP 200, empty array, while the transaction log plainly shows closes).
   * The TRANSACTIONS stream is the source of truth: every ORDER_FILL carries a
   * `tradesClosed` list with per-trade realised P&L and a `reason` that says
   * exactly HOW it closed (STOP_LOSS_ORDER / TAKE_PROFIT_ORDER / manual).
   */
  // No type filter: MARKET_ORDER transactions carry the clientExtensions comment
  // (which names the strategy); ORDER_FILLs carry the opens and closes. Both are
  // needed to attribute a broker-side close to the strategy that opened it.
  const url = `${PRACTICE_HOST}/v3/accounts/${cfg.accountId}/transactions/sinceid?id=${Math.max(1, state.lastTx)}`;
  const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs);
  let json: { transactions?: Array<Record<string, unknown>> };
  try {
    const res = await fetch(url, { signal: c.signal, headers: { Authorization: `Bearer ${cfg.token}` } });
    if (!res.ok) return 0;
    json = await res.json() as typeof json;
  } catch { return 0; } finally { clearTimeout(t); }

  const yahooOf: Record<string, string> = Object.fromEntries(Object.entries(OANDA_MAP).map(([y, o]) => [o, y]));
  const { appendLedger, LEDGER_PATH } = await import('./memory');

  /**
   * BELT AND BRACES against duplicate rows. The lastTx cursor in
   * broker-sync.json is the only thing that made this idempotent, and it
   * failed exactly the way a single cursor file fails: the file got deleted,
   * the next sync re-read the whole transaction stream and appended every
   * close a second time, and the live scorecard double-counted real trades.
   * Every broker-close row this function writes carries a "(tx N)" marker, so
   * the ledger itself can say what it has already seen: read it once per sync
   * and skip any transaction whose marker is already in the file. The cursor
   * stays as the fast path; the ledger scan is the ground truth.
   */
  const ledgerTx = new Set<string>();
  try {
    const ledgerTxt = fs.readFileSync(LEDGER_PATH, 'utf8');
    for (const m of ledgerTxt.matchAll(/\(tx (\d+)\)/g)) ledgerTx.add(m[1]!);
  } catch { /* no ledger yet — nothing to duplicate */ }
  // The ledger was reset 19 Aug 14:30 UTC — anything closed before that belongs
  // to the archived record, not the fresh one.
  // Prefer the dynamic reset boundary written by resetMemory(); fall back to the
  // original hardcoded reset if it was never stamped.
  const RESET_MS = state && (state as { resetAt?: string }).resetAt
    ? Date.parse((state as { resetAt?: string }).resetAt!)
    : Date.parse('2026-08-19T14:30:00Z');
  let added = 0, maxTx = state.lastTx;
  /** strategy tag out of an order comment: "auto TP1 · fvg 1h · …" / "[macd] …" / "setup 4h donchian" */
  const parseStrat = (c: string): string | null =>
    /·\s*([a-z_]+)\s+(?:15m|30m|1h|4h|1d)/.exec(c)?.[1]
    ?? /\[(\w+)\]/.exec(c)?.[1]
    ?? /setup\s+\w+\s+([a-z_]+)/.exec(c)?.[1] ?? null;
  const orderComment = new Map<string, string>();

  for (const tx of json.transactions ?? []) {
    const txId = Number(tx.id ?? 0);
    if (txId > maxTx) maxTx = txId;
    if (txId <= state.lastTx) continue;
    if (tx.type === 'MARKET_ORDER') {
      const cm = String((tx.clientExtensions as Record<string, unknown> | undefined)?.comment ?? '');
      if (cm) orderComment.set(String(txId), cm);
      continue;
    }
    if (tx.type !== 'ORDER_FILL') continue;
    // an open: remember which strategy this trade belongs to
    const opened = tx.tradeOpened as Record<string, unknown> | undefined;
    if (opened?.tradeID) {
      const cm = orderComment.get(String(tx.orderID ?? '')) ?? '';
      const strat = parseStrat(cm);
      if (strat) state.tradeStrat[String(opened.tradeID)] = strat;
      const gm = /grp\s+(\S+)/.exec(cm);
      if (gm) { state.tradeGroup = state.tradeGroup ?? {}; state.tradeGroup[String(opened.tradeID)] = gm[1]!; }
    }
    const closes = (tx.tradesClosed ?? []) as Array<Record<string, unknown>>;
    if (!closes.length) continue;
    const when = Date.parse(String(tx.time ?? '')) || 0;
    if (when < RESET_MS) continue;
    // Second idempotency layer (see the comment above): the ledger already has
    // this transaction's closes, so the cursor must have been lost. Skip it.
    if (ledgerTx.has(String(txId))) continue;
    const instrument = String(tx.instrument ?? '');
    const how = String(tx.reason ?? '')
      .replace('STOP_LOSS_ORDER', 'stop-loss hit')
      .replace('TAKE_PROFIT_ORDER', 'take-profit hit')
      .replace('MARKET_ORDER_TRADE_CLOSE', 'closed manually')
      .replace('MARKET_ORDER', 'market order');
    for (const cl of closes) {
      const pl = Number(cl.realizedPL ?? 0);
      const closedUnits = Math.abs(Number(cl.units ?? tx.units ?? 0));
      const strat = state.tradeStrat[String(cl.tradeID)] ?? undefined;
      appendLedger({
        timestamp: new Date(when).toISOString(),
        symbol: yahooOf[instrument] ?? instrument,
        action: Number(tx.units ?? 0) > 0 ? 'BUY' : 'SELL',   // the closing side
        price: Number(tx.price ?? 0), quantity: closedUnits,
        reason: `BROKER CLOSE — trade #${cl.tradeID}${state.tradeGroup?.[String(cl.tradeID)] ? ` grp ${state.tradeGroup[String(cl.tradeID)]}` : ''} ${how} at ${tx.price} (tx ${txId})`,
        mode: 'demo-broker',
        outcome: pl > 0 ? 'WIN' : pl < 0 ? 'LOSS' : 'FLAT',
        pnl: pl,
        strategy: strat,
      });
      delete state.tradeStrat[String(cl.tradeID)];
      added++;
      // The human-readable brain must hear about REAL money. Before this,
      // learnings.md contained zero lines about $998 of live losses — only the
      // numeric filter saw them.
      try {
        const { appendLearning } = await import('./memory');
        const dirWord = Number(tx.units ?? 0) > 0 ? 'SHORT' : 'LONG';   // closing side is opposite
        appendLearning(`REAL TRADE ${instrument} ${dirWord}${strat ? ` via ${strat}` : ''} closed by ${how} at ${tx.price}: ${pl >= 0 ? 'made' : 'lost'} $${Math.abs(pl).toFixed(2)} (trade #${cl.tradeID}).`);
      } catch { /* lessons must never block the sync */ }
    }
  }
  state.lastTx = maxTx;
  try { const tmp = SYNC_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(state)); fs.renameSync(tmp, SYNC_FILE); } catch { /* non-fatal */ }
  return added;
}

/**
 * Move the stop on an OPEN trade. Added 19 Aug 2026 for the Stop+1 / Stop+2 ladder.
 *
 * Safety: this can only ever move a stop in the direction that REDUCES risk. A
 * request to widen a stop is refused, so a bug in the trailing logic can lose the
 * remaining profit but can never increase the loss beyond what was accepted at
 * entry. Same practice-host and ^101- guards as every other write.
 */
/**
 * TRADE ANCHORS — added 19 Aug 2026 (evening), fixing two related bugs at once.
 *
 * Bug 1, found on the live GBP/USD trade: the ladder's SL/TPs were computed
 * from the SIGNAL price, but the market order filled 4.7 pips worse. Result:
 * TP1 sat at 0.65R from the real entry and the stop at 1.2R — every slippage
 * warps the ladder's geometry and the "0.5% risk" claim with it.
 *
 * Bug 2, found by reading trailStops: it RECONSTRUCTED R from the TP distance
 * with legMult = round(tpR/stopDist). For the TP2 leg at 1.5R that rounds to
 * 2, so R came out 25% small and Stop+1/Stop+2 fired at the wrong prices.
 *
 * One fix serves both: persist the truth at fill time. Every leg records its
 * actual fill, its intended R (the setup's stop distance), and its direction
 * in data/trade-anchors.json, keyed by broker trade id. trailStops reads the
 * anchor instead of guessing; re-anchoring reads it to place honest TPs.
 */
const ANCHORS_FILE = path.join(__dirname, '..', 'data', 'trade-anchors.json');
/**
 * Set when the last openTrades() call FAILED rather than returned an empty book.
 * "No positions" and "could not ask" are the same value ([]) but opposite facts:
 * one means it is safe to open a trade, the other means we are blind. The
 * position caps L2/L8 are derived from openTrades(), so a single rate-limited
 * GET used to let the bot open a 4th position — or a second position on an
 * instrument it already held. Callers that gate RISK must check this.
 */
export let openTradesFailed = false;

/**
 * What we knew at the MOMENT of entry. Written once at placement and never
 * changed — this is the only honest record of the decision, because everything
 * else (price, ATR, which strategies agreed) has moved on by the time the trade
 * closes. Without it the learner could see WHAT happened but never the
 * conditions that produced it, so it could not answer the questions that matter:
 * is the 15m timeframe bleeding? do lone signals lose? are the dead hours bad?
 */
export interface TradeContext {
  tf?: string;              // '15m' | '1h' | '4h' | '1d' — the chart it came from
  strategy?: string;
  confluence?: number;      // how many OTHER strategies agreed
  agreeing?: string[];
  reason?: string;          // the plain-English setup reason, trimmed
  hourUtc?: number;         // 0-23, entry hour
  session?: 'ASIA' | 'LONDON' | 'NEWYORK' | 'OFF';
  spread?: number | null;   // live spread at entry, in price units
  dollarTrend?: string;     // DXY read at entry: UP | DOWN | NEUTRAL
  plannedRR?: number;       // the ratio the setup promised
}

export interface TradeAnchor {
  fill: number; R: number; dir: 1 | -1; placedAt: string; group?: string;
  ctx?: TradeContext;
}
export function loadAnchors(): Record<string, TradeAnchor> {
  try { return JSON.parse(fs.readFileSync(ANCHORS_FILE, 'utf8')); } catch { return {}; }
}
export function saveAnchor(tradeId: string, a: TradeAnchor): void {
  const all = loadAnchors();
  all[tradeId] = a;
  const ids = Object.keys(all);
  if (ids.length > 200) for (const id of ids.slice(0, ids.length - 200)) delete all[id];
  try { const tmp = ANCHORS_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(all)); fs.renameSync(tmp, ANCHORS_FILE); } catch { /* non-fatal */ }
}

/**
 * Amend an open trade's TP (and optionally its stop) — used to RE-ANCHOR the
 * ladder to the actual fill. TP moves are safe in either direction; the stop
 * still goes through the never-widen rule in modifyTradeStop's logic below.
 */
export async function modifyTradeOrders(
  tradeId: string, opts: { takeProfit?: number; stopLoss?: number }, timeoutMs = 25000,
): Promise<OrderResult> {
  const gate = ordersEnabled();
  if (!gate.enabled) return { ok: false, message: gate.reason };
  if (!/^\d+$/.test(tradeId)) return { ok: false, message: 'REFUSED — trade id must be numeric.' };
  const cfg = loadOandaCfg()!;
  const open = await openTrades(timeoutMs);
  const tr = open.find((t) => t.id === tradeId);
  if (!tr) return { ok: false, message: `REFUSED — trade ${tradeId} is not open.` };
  const body: Record<string, unknown> = {};
  const dp = (await instrumentMeta())[tr.instrument]?.displayPrecision ?? 5;
  if (opts.takeProfit !== undefined) {
    if (!Number.isFinite(opts.takeProfit) || opts.takeProfit <= 0) return { ok: false, message: 'REFUSED — bad take-profit.' };
    body.takeProfit = { price: roundPrice(opts.takeProfit, dp), timeInForce: 'GTC' };
  }
  if (opts.stopLoss !== undefined) {
    if (!Number.isFinite(opts.stopLoss) || opts.stopLoss <= 0) return { ok: false, message: 'REFUSED — bad stop.' };
    // Same rule as modifyTradeStop: tightening only, never widening.
    if (tr.stopLoss !== null) {
      const widening = tr.units > 0 ? opts.stopLoss < tr.stopLoss : opts.stopLoss > tr.stopLoss;
      if (widening) return { ok: false, message: `REFUSED — that would widen the stop on ${tradeId}.` };
    }
    body.stopLoss = { price: roundPrice(opts.stopLoss, dp), timeInForce: 'GTC' };
  }
  /**
   * ── NAKED-POSITION BUG, fixed 21 Aug 2026 ────────────────────────────────
   * PUT /trades/{id}/orders REPLACES THE WHOLE DEPENDENT-ORDER SET. Anything
   * absent from the body is CANCELLED, not left alone. So amending only the
   * take-profit deleted the stop loss outright — OANDA transaction 423 on
   * 21 Aug reads "ORDER_CANCEL ... CLIENT_REQUEST" with nothing recreated, and
   * trade 421 sat on the account with a target and NO STOP. Qasim found it in
   * TradingView; the code looked correct because it "only touched the TP".
   *
   * That breaks hard rule L4 (no trade without a stop), so the omission is now
   * impossible: whatever the caller does not specify is CARRIED FORWARD from
   * the trade's current orders rather than dropped. A partial amend can no
   * longer strip protection off a live position.
   */
  if (body.stopLoss === undefined && tr.stopLoss !== null) {
    body.stopLoss = { price: roundPrice(tr.stopLoss, dp), timeInForce: 'GTC' };
  }
  if (body.takeProfit === undefined && tr.takeProfit !== null) {
    body.takeProfit = { price: roundPrice(tr.takeProfit, dp), timeInForce: 'GTC' };
  }
  // Last line of defence: never send an amend that would leave the trade naked.
  if (body.stopLoss === undefined) {
    return { ok: false, message: `REFUSED — amending trade ${tradeId} without a stop loss would leave the position unprotected.` };
  }
  if (!Object.keys(body).length) return { ok: false, message: 'nothing to change' };
  const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const res = await fetch(`${PRACTICE_HOST}/v3/accounts/${cfg.accountId}/trades/${tradeId}/orders`, {
      method: 'PUT', signal: c.signal,
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, message: `OANDA refused the amendment: HTTP ${res.status}` };
    return { ok: true, message: `Trade ${tradeId} orders amended.`, raw: json };
  } catch (e) {
    return { ok: false, message: `Could not reach OANDA. ${(e as Error).message}` };
  } finally { clearTimeout(t); }
}

export async function modifyTradeStop(
  tradeId: string, newStop: number, timeoutMs = 25000,
): Promise<OrderResult> {
  const gate = ordersEnabled();
  if (!gate.enabled) return { ok: false, message: gate.reason };
  if (!/^\d+$/.test(tradeId)) return { ok: false, message: 'REFUSED — trade id must be numeric.' };
  if (!Number.isFinite(newStop) || newStop <= 0) return { ok: false, message: 'REFUSED — stop must be a positive price.' };

  const cfg = loadOandaCfg()!;
  const open = await openTrades(timeoutMs);
  const tr = open.find((t) => t.id === tradeId);
  if (!tr) return { ok: false, message: `REFUSED — trade ${tradeId} is not open.` };

  // Never widen. A long's stop may only rise; a short's may only fall.
  if (tr.stopLoss !== null) {
    const widening = tr.units > 0 ? newStop < tr.stopLoss : newStop > tr.stopLoss;
    if (widening) return { ok: false, message: `REFUSED — that would widen the stop on ${tradeId}.` };
  }
  const dp = (await instrumentMeta())[tr.instrument]?.displayPrecision ?? 5;
  const url = `${PRACTICE_HOST}/v3/accounts/${cfg.accountId}/trades/${tradeId}/orders`;
  const body = { stopLoss: { price: roundPrice(newStop, dp), timeInForce: 'GTC' } };

  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'PUT', signal: c.signal,
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, message: `OANDA refused the stop change: HTTP ${res.status}` };
    return { ok: true, message: `Stop on ${tradeId} moved to ${roundPrice(newStop, dp)}`, raw: json };
  } catch (e) {
    return { ok: false, message: `Could not reach OANDA to move the stop. ${(e as Error).message}` };
  } finally { clearTimeout(t); }
}

/**
 * Close an open trade on the PRACTICE account. Same guards as opening:
 * practice host, practice account prefix, orders explicitly enabled.
 * Called from the console's CLOSE button (a human decision) and by
 * autotrade.ts when the drawdown breaker trips, which flattens the whole
 * book rather than leave it unmanaged through a halt.
 */
export async function closeTrade(tradeId: string, timeoutMs = 25000): Promise<OrderResult> {
  const gate = ordersEnabled();
  if (!gate.enabled) return { ok: false, message: `REFUSED — ${gate.reason}` };
  if (!/^\d+$/.test(String(tradeId))) return { ok: false, message: 'REFUSED — trade id must be numeric.' };
  const cfg = loadOandaCfg()!;
  const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const res = await fetch(`${PRACTICE_HOST}/v3/accounts/${cfg.accountId}/trades/${tradeId}/close`, {
      method: 'PUT', signal: c.signal,
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ units: 'ALL' }),
    });
    const j = await res.json().catch(() => ({})) as Record<string, any>;
    if (!res.ok) return { ok: false, message: `OANDA refused the close (HTTP ${res.status}): ${j.errorMessage ?? JSON.stringify(j).slice(0, 200)}`, raw: j };
    const f = j.orderFillTransaction;
    const pl = f?.pl != null ? Number(f.pl) : null;
    return {
      ok: true,
      message: `CLOSED — trade ${tradeId} closed at ${f?.price ?? '?'}${pl !== null ? `, realised ${pl >= 0 ? '+' : ''}${pl.toFixed(2)}` : ''}.`,
      orderId: f?.orderID, fillPrice: f?.price ? Number(f.price) : undefined, raw: j,
    };
  } catch (e) {
    return { ok: false, message: `Could not reach OANDA: ${(e as Error).message}` };
  } finally { clearTimeout(t); }
}

/** Read open trades at the broker (read-only), including their attached brackets. */
export async function openTrades(timeoutMs = 20000): Promise<OpenTrade[]> {
  const cfg = loadOandaCfg();
  if (!cfg) return [];
  const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const res = await fetch(`${PRACTICE_HOST}/v3/accounts/${cfg.accountId}/openTrades`, {
      signal: c.signal, headers: { Authorization: `Bearer ${cfg.token}` },
    });
    if (!res.ok) { openTradesFailed = true; return []; }
    const j = await res.json() as { trades?: Array<Record<string, any>> };
    openTradesFailed = false;                       // a real answer, not a blind spot
    return (j.trades ?? []).map((tr) => {
      const units = Number(tr.currentUnits);
      const entry = Number(tr.price);
      const upl = Number(tr.unrealizedPL);
      const sl = tr.stopLossOrder?.price != null ? Number(tr.stopLossOrder.price) : null;
      const tp = tr.takeProfitOrder?.price != null ? Number(tr.takeProfitOrder.price) : null;
      // Back out the live price from the broker's own unrealised P&L so the
      // number on screen always agrees with the number in the account.
      const currentPrice = units !== 0 ? entry + upl / units : null;
      let progress: number | null = null;
      if (currentPrice !== null && tp !== null && sl !== null) {
        const span = units > 0 ? tp - entry : entry - tp;
        const moved = units > 0 ? currentPrice - entry : entry - currentPrice;
        progress = span !== 0 ? moved / span : null;
      }
      const riskUsd = sl !== null ? Math.abs(entry - sl) * Math.abs(units) : null;
      const rewardUsd = tp !== null ? Math.abs(tp - entry) * Math.abs(units) : null;
      return {
        id: String(tr.id), instrument: String(tr.instrument), units, price: entry,
        unrealizedPL: upl, openTime: String(tr.openTime ?? ''), marginUsed: Number(tr.marginUsed ?? 0),
        stopLoss: sl, takeProfit: tp, currentPrice, progress, riskUsd, rewardUsd,
      };
    });
  } catch { openTradesFailed = true; return []; } finally { clearTimeout(t); }
}
