/**
 * autotrade.ts
 * Unattended paper execution on the OANDA PRACTICE account.
 *
 * Built for: "if theres any setups i want it to auto execute as tomorrow i'm
 * busy but ill be leaving it on and since its paper money its fine."
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT THIS IS ACTUALLY FOR — read before arming
 *
 * Nothing in this project has a validated edge. The 1,000-variation hunt on
 * 19 Aug promoted zero configurations; 248 beat their champion in-sample and
 * every one died on unseen data or on other markets.
 *
 * So this is NOT a money-making run. It is a DATA-COLLECTION run, and that is
 * genuinely valuable: forward paper trades are the only truly out-of-sample
 * evidence that exists, and the pre-registered bar (+0.10R, n>=150, OOS) can
 * only ever be cleared by accumulating them. Expect it to lose fake money.
 * The output that matters is the ledger, not the balance.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * HARD LIMITS — all enforced here, all from the project spec:
 *   L1  practice account only; broker.ts independently pins host + ^101- prefix
 *   L2  max 3 concurrent open positions across the whole watchlist
 *   L3  0.5% of account risked per trade, size derived from the stop distance
 *   L4  every order carries a stop loss; no stop = no order, no exceptions
 *   L5  10% drawdown from the arming balance halts everything and STAYS halted
 *       until manually reset — it never resumes on its own
 *   L6  auto-disarms after a fixed number of hours so it cannot run forever
 *       unattended (default 24)
 *   L7  no new trade in the 21:00 UTC rollover hour — measured spread there is
 *       3.8-10 pips on EUR/USD, 6x normal
 *   L8  one open position per symbol
 *   L9  a daily cap on new trades
 *   L10 only setups autoscan already marked `fire` (confluence + memory gate)
 *
 * Terminal prints ONLY when a trade actually opens or closes. Silent cycles are
 * still written to the decision log.
 */

import * as fs from 'fs';
import * as path from 'path';
import { ScanRow } from './autoscan';
import { placeDemoOrder, openTrades, ordersEnabled, sizingFor, modifyTradeStop, modifyTradeOrders, closeTrade, loadAnchors, saveAnchor, MIN_RR, syncClosedTrades } from './broker';
import * as brokerState from './broker';
import { fetchAccount, fetchSpread, OANDA_MAP } from './oanda';
import { fetchCandles } from './market';
import { appendLearning } from './memory';
import { newsBlackout } from './newsguard';
import { lessonFor, learn } from './learner';
import { dollarAgrees, dollarTrend } from './dollarbias';

const DATA = path.join(__dirname, '..', 'data');
const STATE = path.join(DATA, 'autotrade.json');
const LOG = path.join(DATA, 'autotrade-log.jsonl');

/**
 * THE STOP LADDER — Stop+1 and Stop+2.
 *
 * Run on every cycle, before any new entry is considered. For each open bot trade
 * it recomputes how many R the trade has actually achieved from its own entry and
 * original risk, then advances the stop:
 *
 *   reached 1R  ->  stop to BREAK-EVEN      (Stop+1)
 *   reached 2R  ->  stop to entry + 1R      (Stop+2)
 *
 * Driven by achieved R rather than by "which leg filled" on purpose: a missed
 * cycle, a server restart, or a manually closed leg cannot desynchronise it. And
 * broker.modifyTradeStop refuses to widen a stop, so the worst a bug here can do
 * is leave money on the table — it can never increase the accepted loss.
 */
/**
 * ── RECALIBRATED 21 Aug 2026 — Qasim: "if it's in a good amount of profit,
 * move the stop loss higher. No matter what, we'll still make some money." ──
 *
 * The old ladder had two problems once the target moved to 2R:
 *
 *   1. Its first step was BREAK-EVEN. A trade could run to +1R, reverse, and
 *      close at exactly zero — "we still make some money" was not true. The
 *      1R step now locks in +0.2R of REAL profit, so any trade that reaches 1R
 *      is mathematically incapable of finishing at a loss or a scratch.
 *   2. Its later rungs sat at 2R and 3R, but the take-profit now fires AT 2R,
 *      so those rungs could never run. The whole ladder was one break-even
 *      move. The rungs are now spaced under the target where they can act.
 *
 * A half-risk rung at 0.5R comes first: it costs nothing (the trade is already
 * in profit) and halves the loss on the very common give-back case.
 *
 * The cost, stated honestly: a trade that touches 1R, retraces past +0.2R and
 * only then runs will now be closed early. Measured against the live record,
 * that trade has not happened yet; the give-back has (SPX, −£1,009 from a
 * +1.11R peak) and would have been a +0.2R WIN under this ladder.
 *
 * Driven by PEAK R since 21 Aug, so a rung earned between two 15-minute cycles
 * is never missed, and modifyTradeStop still refuses to widen — every rung can
 * only ever reduce what is at risk.
 */
export const STOP_LADDER: Array<{ atR: number; toR: number; label: string }> = [
  { atR: 0.5, toR: -0.5, label: 'Stop+0 (risk halved)' },
  { atR: 1.0, toR: 0.2, label: 'Stop+1 (profit locked, +0.2R)' },
  { atR: 1.5, toR: 0.8, label: 'Stop+2 (+0.8R banked)' },
  // Only reachable when a runner is allowed past the 2R target (a manual TP
  // extension, or a strategy whose geometry pays more than 1:2).
  { atR: 2.5, toR: 1.6, label: 'Stop+3 (+1.6R banked)' },
  { atR: 3.5, toR: 2.5, label: 'Stop+4 (+2.5R banked)' },
];

/**
 * NAKED-POSITION SWEEP — runs before anything else on every cycle.
 *
 * L4 says no trade may exist without a stop loss, but until 21 Aug 2026 that
 * was only checked at placement. A partial amend at the broker silently
 * cancelled the stop on trade 421 and nothing noticed: the position sat
 * unprotected until Qasim spotted it in TradingView. Placement-time checks
 * cannot catch state that changes afterwards — by an amend, by a manual edit
 * in the OANDA UI, or by anything else — so the invariant is now re-checked
 * continuously against the live account.
 *
 * If a position has no stop, one is attached immediately: at the anchor's true
 * 1R if we know it, otherwise a conservative 1x ATR-free fallback derived from
 * the trade's own take-profit. This only ever ADDS protection.
 */
export async function guardNakedPositions(): Promise<string[]> {
  const fixed: string[] = [];
  let open: Awaited<ReturnType<typeof openTrades>>;
  try { open = await openTrades(); } catch { return fixed; }
  const anchors = loadAnchors();

  for (const t of open) {
    if (t.stopLoss !== null) continue;                     // protected, nothing to do
    const dir = t.units > 0 ? 1 : -1;
    const a = anchors[t.id];
    let stop: number | null = null;
    if (a && a.R > 0) stop = a.fill - dir * a.R;           // the intended 1R
    else if (t.takeProfit !== null) {
      // No anchor (restart, manual trade): infer risk from the target, assuming
      // the 1:2 floor, and place the stop at half the target distance.
      stop = t.price - dir * (Math.abs(t.takeProfit - t.price) / MIN_RR);
    }
    if (stop === null || !Number.isFinite(stop) || stop <= 0) {
      fixed.push(`${t.instrument} #${t.id} HAS NO STOP and one could not be derived — close it manually`);
      appendLearning(`ALERT: ${t.instrument} trade ${t.id} is open with NO stop loss and no anchor to rebuild one from.`);
      continue;
    }
    const res = await modifyTradeStop(t.id, stop);
    if (res.ok) {
      fixed.push(`${t.instrument} #${t.id} had NO stop loss — attached at ${stop.toFixed(5)}`);
      appendLearning(`Naked-position guard: ${t.instrument} trade ${t.id} was open with no stop; stop attached at ${stop.toFixed(5)}.`);
    } else {
      fixed.push(`${t.instrument} #${t.id} has NO stop and the fix failed: ${res.message}`);
    }
  }
  return fixed;
}

export async function trailStops(): Promise<string[]> {
  const moved: string[] = [];
  // Protection first: a missing stop is repaired before any ladder work.
  try { moved.push(...await guardNakedPositions()); } catch { /* never block the cycle */ }
  let open: Awaited<ReturnType<typeof openTrades>>;
  try { open = await openTrades(); } catch { return moved; }

  const anchors = loadAnchors();
  for (const t of open) {
    if (t.currentPrice === null || t.stopLoss === null) continue;
    const long = t.units > 0;
    const dir = long ? 1 : -1;
    /**
     * R comes from the persisted anchor written at fill time — the real fill
     * and the setup's intended risk. The old reconstruction guessed
     * legMult = round(tpR/stopDist), which rounds 1.5 to 2 and made R 25% too
     * small on the middle leg, firing Stop+1/Stop+2 at the wrong prices.
     * Reconstruction survives only as a fallback for trades placed before
     * anchors existed, with round() replaced by the nearest LADDER multiple.
     */
    const anchor = anchors[t.id];
    let R: number, entryPx: number;
    if (anchor && anchor.R > 0) { R = anchor.R; entryPx = anchor.fill; }
    else {
      if (t.takeProfit === null) continue;
      const tpR = Math.abs(t.takeProfit - t.price);
      if (!(tpR > 0)) continue;
      const stopDist = Math.max(Math.abs(t.price - t.stopLoss), 1e-9);
      const mults = [1, 1.5, 2, 2.5, 3];
      const ratio = tpR / stopDist;
      const legMult = mults.reduce((a, b) => Math.abs(b - ratio) < Math.abs(a - ratio) ? b : a);
      R = tpR / legMult; entryPx = t.price;
      if (!(R > 0)) continue;
    }

    // SELF-HEAL — if the placement-time re-anchor failed (network, restart on an
    // old build), the stop may still sit at the SIGNAL price = wider than 1R
    // from the real fill. The anchor knows the truth; tighten to fill -/+ R.
    // modifyTradeStop's never-widen rule makes this strictly risk-reducing.
    if (anchor) {
      const oneR = entryPx - dir * R;
      const wider = long ? t.stopLoss < oneR - R * 0.02 : t.stopLoss > oneR + R * 0.02;
      if (wider) {
        const heal = await modifyTradeStop(t.id, oneR);
        if (heal.ok) moved.push(`${t.instrument} #${t.id} -> stop healed to 1R from fill at ${oneR.toFixed(5)}`);
      }
    }

    /**
     * ACHIEVED R MUST USE THE PEAK, NOT THE PRICE RIGHT NOW — 21 Aug 2026.
     *
     * Found by the learning loop on its first run. The SPX long that lost
     * £1,009 had reached +1.11R before it died: the ladder should have pulled
     * its stop to break-even and turned a £1,009 loss into roughly zero. It
     * never fired, because this line asked "where is price NOW?" on a 15-minute
     * cycle, and the spike to 1.11R happened between two cycles. The trade was
     * up over 1R and the bot simply never looked at the right moment.
     *
     * So achieved R is now the best the trade has ACTUALLY seen since entry,
     * read from 5-minute candles, with the live price as a floor. Once a trade
     * has earned break-even it keeps it, even if price has already come back.
     * Falls back to the instantaneous reading if candles cannot be fetched —
     * degraded, never wrong in the dangerous direction.
     */
    let peak = ((t.currentPrice - entryPx) * dir) / R;
    /**
     * SYMBOL TRANSLATION — this whole block was DEAD for a day (found by audit,
     * 21 Aug 2026). openTrades() returns OANDA instrument names ('EUR_USD'),
     * but fetchCandles routes on Yahoo-shaped symbols; 'EUR_USD' matches
     * neither `=X`/`^`/`=F` nor a Binance pair, so every call threw HTTP 400
     * and the bare catch swallowed it. `achieved` silently fell back to the
     * instantaneous 15-minute reading — precisely the bug this code was written
     * to kill after the SPX £1,009 give-back. A swallowed error looks identical
     * to a working feature; that is why the catch now logs.
     */
    const yahooSym = Object.entries(OANDA_MAP).find(([, v]) => v === t.instrument)?.[0] ?? t.instrument;
    try {
      const cs = (await fetchCandles(yahooSym, '5m', 200)).candles
        .filter((c) => c.openTime >= Date.parse(anchor?.placedAt ?? t.openTime));
      for (const c of cs) {
        const best = dir === 1 ? c.high - entryPx : entryPx - c.low;
        if (best / R > peak) peak = best / R;
      }
    } catch (e) {
      logDecision({ event: 'LADDER_PEAK_UNAVAILABLE', instrument: t.instrument, symbol: yahooSym, why: (e as Error).message.slice(0, 120) });
    }
    const achieved = peak;
    let want: number | null = null, label = '';
    for (const step of STOP_LADDER) {
      if (achieved >= step.atR) { want = entryPx + dir * step.toR * R; label = step.label; }
    }
    if (want === null) continue;
    const improves = long ? want > t.stopLoss + R * 0.01 : want < t.stopLoss - R * 0.01;
    if (!improves) continue;

    const res = await modifyTradeStop(t.id, want);
    if (res.ok) {
      moved.push(`${t.instrument} #${t.id} -> ${label} at ${want.toFixed(5)} (${achieved.toFixed(2)}R achieved)`);
      appendLearning(`Stop ladder: ${t.instrument} trade ${t.id} reached ${achieved.toFixed(2)}R, stop advanced to ${label}.`);
    }
  }
  return moved;
}

/**
 * L3 — risk per trade. Set to 0.5% on 19 Aug 2026, down from 1.5%.
 *
 * Not caution for its own sake: nothing in this project has a validated edge, and
 * the best-measured cell is 4h FVG at −0.025R. Sizing up multiplies a negative
 * expectancy exactly as fast as a positive one. 0.5% is large enough that the
 * forward paper record is legible (a 7.8-pip stop on EUR/USD is ~£500 of risk and
 * ~£830 at the far target) and small enough that 6 trades a day cannot outrun the
 * 10% breaker before the evidence arrives. Raise it when something clears the
 * pre-registered bar, not before.
 */
/**
 * 20 Aug 2026 (evening): 0.5% -> 1.0% at Qasim's choice, offered as the honest
 * alternative to his max-leverage ask. The math shown to him: his own last-2-days
 * trades replayed at max leverage hit -11% drawdown (auto-halt) from the AUD news
 * candle alone; at 1% the same sequence was -1.1%. Six straight losses = -6%,
 * survivable. A TP hit now pays ~£750; a stop costs £1,000.
 */
export const RISK_PER_TRADE = 0.010;       // L3 — the BASE. See riskFor().

/**
 * MIN_RR — the industry-standard floor Qasim and Mo set on 21 Aug 2026:
 * "risk 1% to make 2%. Every single trade should have a minimum 1:2."
 *
 * On a 100k account that is a maximum £1,000 at risk and £2,000 at target.
 * Higher is better (a 1:8 is strictly preferred to a 1:2) — this is a FLOOR,
 * never a target, so nothing here ever shortens a longer runner.
 *
 * Enforced in three independent places, because the plan being right was not
 * enough: the setup must be built at >= this ratio, the order is refused if it
 * is not, and the take-profit is RE-DERIVED from the real post-fill risk so
 * slippage cannot quietly erode it (it had: real fills were 1.11 to 1.90).
 */
export { MIN_RR } from './broker';   // single definition lives in broker.ts (the choke point)

/**
 * PER-STRATEGY RISK — 20 Aug 2026, Qasim: "risk dependent on the strategy, but
 * don't risk too much." Conviction-weighting by measured evidence, kept GENTLE
 * on purpose: the differences between strategies are near noise level, so the
 * multiplier only steps down, never up, and never below 3/4 of base. Full base
 * for the best-measured family; 25% haircut for the strategies that measured
 * worst on both near and far targets.
 */
const RISK_MULT: Record<string, number> = {
  bollinger: 1.0, ema_cross: 1.0, rsi: 1.0, fvg: 1.0, fvg_cont: 1.0,
  keltner_breakout: 1.0, ma_crossover: 1.0, donchian: 1.0,
  macd: 0.75, supertrend: 0.75, triple_ema: 0.75, rsi_pullback: 0.75, ict: 0.75,
  // asia_sweep runs at the full 1% Qasim specified for it. Unvalidated, but the
  // rule set is explicit and the point of running it is to measure it honestly.
  asia_sweep: 1.0,
};
export function riskFor(strategy: string): number {
  // An UNKNOWN strategy must get the plain rule, not the haircut meant for
  // the four measured-worst ones. `?? 0.75` silently under-risked any strategy
  // added later or misspelled (audit, 21 Aug).
  return RISK_PER_TRADE * (RISK_MULT[strategy] ?? 1.0);
}
export const MAX_POSITIONS = 3;            // L2
export const DRAWDOWN_HALT = 0.10;         // L5
export const DEFAULT_HOURS = 24;           // L6
export const MAX_TRADES_PER_DAY = 6;       // L9

export interface AutoState {
  armed: boolean;
  armedAt: string | null;
  expiresAt: string | null;
  baselineNav: number | null;
  halted: boolean;
  haltReason: string | null;
  tradesToday: number;
  tradeDay: string;
  opened: number;
  lastCycle: string | null;
  lastCycleSummary: string;
}

const BLANK: AutoState = {
  armed: false, armedAt: null, expiresAt: null, baselineNav: null,
  halted: false, haltReason: null, tradesToday: 0, tradeDay: '',
  opened: 0, lastCycle: null, lastCycleSummary: 'never run',
};

export function load(): AutoState {
  try { return { ...BLANK, ...JSON.parse(fs.readFileSync(STATE, 'utf8')) }; } catch { return { ...BLANK }; }
}
function save(s: AutoState): void {
  fs.mkdirSync(DATA, { recursive: true });
  // Atomic: write a temp file then rename, so a crash mid-write can never leave
  // autotrade.json truncated/unparseable (which would drop the halt flag).
  const tmp = STATE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
  fs.renameSync(tmp, STATE);
}
function logDecision(o: Record<string, unknown>): void {
  fs.mkdirSync(DATA, { recursive: true });
  fs.appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...o }) + '\n');
}

/** Arm it. Records the starting balance — the drawdown breaker measures from here. */
export async function arm(hours = DEFAULT_HOURS): Promise<{ ok: boolean; message: string; state: AutoState }> {
  // A latched drawdown halt must NEVER be cleared as a side effect of re-arming.
  // The fresh state below is built from {...BLANK}, which silently reset
  // halted back to false — so "down 10%, click ARM, down 10%, click ARM" was a
  // 27% loss in three clicks and the breaker never actually latched anything.
  // CLEAR HALT already exists as a deliberate, separate step (and it disarms on
  // purpose); make the user take it before this button works again.
  const prev = load();
  if (prev.halted) {
    return {
      ok: false,
      message: `Cannot arm: the drawdown breaker is latched (${prev.haltReason ?? 'no reason recorded'}). ` +
        'Use CLEAR HALT first — re-arming must never silently wipe a halt.',
      state: prev,
    };
  }

  const gate = ordersEnabled();
  if (!gate.enabled) return { ok: false, message: `Cannot arm: ${gate.reason}`, state: load() };

  const acct = await fetchAccount();
  if (!acct.linked) return { ok: false, message: `Cannot arm: ${acct.reason}`, state: load() };

  const h = Math.max(1, Math.min(168, hours));
  const s: AutoState = {
    ...BLANK,
    armed: true,
    armedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + h * 3600_000).toISOString(),
    baselineNav: acct.nav,
    tradeDay: new Date().toISOString().slice(0, 10),
  };
  save(s);
  logDecision({ event: 'ARMED', hours: h, baselineNav: acct.nav });
  appendLearning(
    `Auto-execute ARMED on the paper account for ${h}h. Starting balance ${acct.nav.toFixed(2)} ${acct.currency}. ` +
    `Limits: ${RISK_PER_TRADE * 100}% risk per trade, max ${MAX_POSITIONS} positions, max ${MAX_TRADES_PER_DAY} trades/day, ` +
    `halt at ${DRAWDOWN_HALT * 100}% drawdown. No strategy here has a validated edge — this run exists to collect ` +
    `forward out-of-sample trades, not to make money.`,
  );
  return {
    ok: true,
    message: `Armed for ${h}h from ${acct.nav.toFixed(2)} ${acct.currency}. Halts automatically at ${(acct.nav * (1 - DRAWDOWN_HALT)).toFixed(2)}.`,
    state: s,
  };
}

export function disarm(why = 'stopped manually'): AutoState {
  const s = load();
  s.armed = false;
  s.lastCycleSummary = `disarmed — ${why}`;
  save(s);
  logDecision({ event: 'DISARMED', why });
  return s;
}

/** Clear a drawdown halt. Deliberately separate from arm() — L5 says it must be manual. */
export function resetHalt(): AutoState {
  const s = load();
  s.halted = false; s.haltReason = null; s.armed = false;
  save(s);
  logDecision({ event: 'HALT_RESET' });
  return s;
}

export interface CycleResult {
  acted: boolean;
  placed: Array<{ symbol: string; side: string; units: number; entry: number; stop: number; target: number; tradeId?: string }>;
  skipped: Array<{ symbol: string; why: string }>;
  summary: string;
  state: AutoState;
}

/**
 * One decision cycle. Called by the server's autoscan timer.
 * Every branch either places an order or records exactly why it did not.
 */
export async function cycle(rows: ScanRow[]): Promise<CycleResult> {
  const s = load();
  const placed: CycleResult['placed'] = [];
  const skipped: CycleResult['skipped'] = [];
  const finish = (summary: string): CycleResult => {
    s.lastCycle = new Date().toISOString();
    s.lastCycleSummary = summary;
    save(s);
    logDecision({ event: 'CYCLE', summary, placed: placed.length, skipped });
    return { acted: placed.length > 0, placed, skipped, summary, state: s };
  };

  if (!s.armed) return finish('not armed');

  // The stop ladder runs even while HALTED. A halt must stop new risk, not abandon
  // risk already on the book — the audit found the breaker blocked entries while
  // leaving open positions entirely unmanaged.
  let ladderMoves: string[] = [];
  try { ladderMoves = await trailStops(); } catch { /* never let the ladder block a cycle */ }

  // LEARN — diagnose any newly closed trades and refresh the lesson table
  // before this cycle sizes anything. Cheap (only un-diagnosed trades are
  // fetched) and idempotent; a failure here must never stop trading.
  try {
    const l = await learn();
    if (l.added > 0) logDecision({ event: 'LEARN', diagnosed: l.added, buckets: l.buckets });
  } catch { /* learning is an observer, never a blocker */ }
  for (const m of ladderMoves) console.log(`STOP LADDER  ${m}`);

  if (s.halted) return finish(`HALTED — ${s.haltReason}${ladderMoves.length ? ` · ${ladderMoves.length} stop(s) advanced` : ''}`);

  // L6 — expiry
  if (s.expiresAt && Date.now() > Date.parse(s.expiresAt)) {
    s.armed = false;
    return finish('auto-disarmed — the arming window expired');
  }

  // L1 — order gate
  const gate = ordersEnabled();
  if (!gate.enabled) { s.armed = false; return finish(`disarmed — ${gate.reason}`); }

  // L5 — drawdown breaker, checked before anything else can be opened
  const acct = await fetchAccount();
  if (!acct.linked) return finish(`skipped — ${acct.reason}`);
  if (s.baselineNav && acct.nav <= s.baselineNav * (1 - DRAWDOWN_HALT)) {
    s.halted = true;
    s.armed = false;
    s.haltReason = `drawdown breaker: ${acct.nav.toFixed(2)} is ${(100 * (1 - acct.nav / s.baselineNav)).toFixed(1)}% below the ${s.baselineNav.toFixed(2)} it started from. ` +
                   `It will not resume on its own — reset it by hand.`;
    console.log(`\n*** AUTO-EXECUTE HALTED — ${s.haltReason}\n`);
    appendLearning(`Auto-execute HALTED by the ${DRAWDOWN_HALT * 100}% drawdown breaker at ${acct.nav.toFixed(2)}. Manual reset required.`);
    // FLATTEN THE BOOK ON THE TRIP. The breaker used to only block NEW entries,
    // which left whatever was already open running unmanaged for as long as the
    // halt lasted — the exact positions that dug the 10% hole kept digging. On a
    // paper account an uncontrolled book during a halt is strictly worse than
    // realising the loss now: the run has already failed, and the data we came
    // for is in the ledger, not in a lottery ticket on the open positions. This
    // branch is unreachable once s.halted is set (the halted check above returns
    // first), so the close-all runs exactly once, on the cycle the halt first
    // trips. Note it closes every open trade on the practice account, manual
    // ones included — open trades carry no reliable bot-vs-manual marker, and
    // erring toward flat is the safer side of that ambiguity.
    try {
      const book = await openTrades();
      for (const t of book) {
        const closed = await closeTrade(t.id);
        logDecision({ event: 'HALT_CLOSE', tradeId: t.id, instrument: t.instrument, units: t.units, ok: closed.ok, message: closed.message });
        appendLearning(`Drawdown halt: ${closed.ok ? 'closed' : 'FAILED to close'} ${t.instrument} trade ${t.id} — ${closed.message}`);
        console.log(`HALT CLOSE  ${t.instrument} #${t.id} — ${closed.message}`);
      }
    } catch { /* a close failure must never stop the halt itself from latching */ }
    return finish(s.haltReason);
  }

  // L9 — daily cap, rolls at UTC midnight
  const today = new Date().toISOString().slice(0, 10);
  if (s.tradeDay !== today) { s.tradeDay = today; s.tradesToday = 0; }
  if (s.tradesToday >= MAX_TRADES_PER_DAY) return finish(`daily cap reached (${MAX_TRADES_PER_DAY})`);

  // L7 — rollover hour
  // L7 — the rollover hour. OANDA rolls at 17:00 NEW YORK: 21:00 UTC in US
  // daylight time, 22:00 UTC in winter (EST). The hardcoded 21 missed the real
  // 6x-spread hour for four months a year (stress-test round 2). US DST runs
  // second Sunday of March 07:00 UTC to first Sunday of November 06:00 UTC.
  const rolloverHourUtc = (() => {
    const nowMs = Date.now(); const yr = new Date(nowMs).getUTCFullYear();
    const nthSun = (month: number, nth: number, hour: number): number => {
      let count = 0;
      for (let day = 1; day <= 31; day++) {
        const d = new Date(Date.UTC(yr, month, day));
        if (d.getUTCMonth() !== month) break;
        if (d.getUTCDay() === 0 && ++count === nth) return Date.UTC(yr, month, day, hour);
      }
      return 0;
    };
    return nowMs >= nthSun(2, 2, 7) && nowMs < nthSun(10, 1, 6) ? 21 : 22;
  })();
  if (new Date().getUTCHours() === rolloverHourUtc) return finish(`skipped — ${rolloverHourUtc}:00 UTC rollover hour (17:00 New York), spreads 3.8-10 pips`);

  // L2 / L8 — what is already open
  /**
   * RECONCILE BEFORE DECIDING — added 21 Aug 2026 (audit).
   *
   * syncClosedTrades() was only ever called from the /api/ledger HTTP handler,
   * i.e. only while a browser had the console open. Running unattended — the
   * exact case this file was built for — broker-side stop fills never reached
   * the ledger, so the 90-minute re-entry cooldown (which reads the ledger) was
   * INERT, and the learning loop produced no postmortems. The one guard written
   * after the SPX revenge-trade disaster was switched off precisely when nobody
   * was watching. It runs here now, before any decision is taken.
   */
  try { await syncClosedTrades(); } catch { /* never block a cycle on reconciliation */ }

  const open = await openTrades();
  /**
   * BLIND MEANS STOP — added 21 Aug 2026 (audit).
   *
   * openTrades() returns [] both when the book is genuinely empty and when the
   * request FAILED (429, 502, timeout). Those are opposite facts and L2/L8 are
   * derived from this call, so one rate-limited GET let the bot believe it held
   * nothing — free to open a 4th position, or a SECOND position on an
   * instrument it already held, doubling the intended risk. If we could not
   * ask, we do not trade this cycle.
   */
  if (brokerState.openTradesFailed) {
    return finish('skipped — could not read open positions from the broker; refusing to trade blind');
  }
  // L2 counts POSITIONS (distinct instruments), not broker trade tickets. The
  // TP1/TP2/TP3 ladder opens three tickets on ONE instrument; counting tickets
  // made a single laddered trade + one manual position read as "4 open, max 3"
  // and locked the bot out entirely. One market bet = one position.
  const openInstruments = new Set(open.map((t) => t.instrument));
  if (openInstruments.size >= MAX_POSITIONS) return finish(`skipped — positions in ${openInstruments.size} instruments already open (max ${MAX_POSITIONS})`);
  const heldInstruments = new Set(open.map((t) => t.instrument));

  // L10 — only setups that already passed confluence and the memory gate
  const live = rows
    .filter((r) => r.fire && (r.signal === 'BUY' || r.signal === 'SELL'))
    // 24 Aug audit: confluence was recorded but never gated — confluence-1 auto-executed. Require 2+.
    .filter((r) => (r.confluence ?? 0) >= 2)
    .filter((r) => r.entry != null && r.stop != null && r.target != null && r.oandaInstrument)
    .sort((a, b) => (b.hydraOosR ?? -99) - (a.hydraOosR ?? -99));

  if (!live.length) return finish('no setups fired this cycle');

  let room = MAX_POSITIONS - openInstruments.size;

  for (const r of live) {
    if (room <= 0) break;
    if (s.tradesToday >= MAX_TRADES_PER_DAY) break;

    if (heldInstruments.has(r.oandaInstrument!)) { skipped.push({ symbol: r.key, why: 'already have a position on this instrument' }); continue; }

    // L4 — stop is mandatory and must be on the correct side
    let entry = r.entry!;
    let stop = r.stop!, target = r.target!;
    const side = r.signal as 'BUY' | 'SELL';
    let stopDist = Math.abs(entry - stop);
    const dirSign = side === 'BUY' ? 1 : -1;
    if (!(stopDist > 0)) { skipped.push({ symbol: r.key, why: 'no usable stop distance' }); continue; }
    if (side === 'BUY' && stop >= entry) { skipped.push({ symbol: r.key, why: 'buy stop is not below entry' }); continue; }
    if (side === 'SELL' && stop <= entry) { skipped.push({ symbol: r.key, why: 'sell stop is not above entry' }); continue; }

    // L11 — RR FLOOR (Qasim's rule, 21 Aug 2026): never risk more than you
    // stand to make; the target must pay at least 1.5x the risk. This vetoes
    // the short-TP strategies (macd/supertrend/rsi/etc, 0.6-0.75R by design)
    // from EXECUTING — they still vote as confluence. Their TPs are NOT
    // stretched to comply: measured on 6,530 trades their winners peak ~0.8R,
    // so a 1.5R target would just turn their wins into stop-outs. Skips are
    // logged so the shadow record can measure what this rule saves or costs.
    let rr = Math.abs(target - entry) / stopDist;
    if (rr < MIN_RR - 0.02) { skipped.push({ symbol: r.key, why: `RR ${rr.toFixed(2)} below the ${MIN_RR}:1 floor — must risk 1% to make ${MIN_RR}%` }); continue; }

    /**
     * L15 — ABO USD ASIA SWEEP'S OWN LIMITS (21 Aug 2026).
     *
     * The strategy came with risk rules of its own, tighter than the house ones,
     * and they only make sense applied to ITS trades — the rest of the board
     * keeps the normal limits. Three of them:
     *   · at most TWO asia_sweep positions open at once (house max is 3)
     *   · no new asia_sweep trade once the DAY is down 2.5% of the account
     *   · no entry if the spread is wider than 50 points for that instrument
     */
    if (r.primary === 'asia_sweep') {
      const sweepOpen = open.filter((t) => (loadAnchors()[t.id]?.ctx?.strategy) === 'asia_sweep').length;
      if (sweepOpen >= 2) {
        skipped.push({ symbol: r.key, why: 'Asia Sweep already has 2 positions open (its own limit)' });
        continue;
      }
      // Day loss limit: 2.5% of the arming baseline, measured on today's closes.
      try {
        const { readLedger } = await import('./memory');
        const today = new Date().toISOString().slice(0, 10);
        const dayPnl = readLedger()
          .filter((row) => row.mode === 'demo-broker' && row.timestamp.startsWith(today))
          .reduce((sum, row) => sum + row.pnl, 0);
        // baselineNav is null until the bot is armed; fall back to the live NAV.
        const base = s.baselineNav ?? acct.nav;
        const limit = -0.025 * base;
        if (dayPnl <= limit) {
          skipped.push({ symbol: r.key, why: `Asia Sweep stood down — today is ${dayPnl.toFixed(0)} vs its 2.5% daily loss limit (${limit.toFixed(0)})` });
          continue;
        }
      } catch { /* if the ledger cannot be read, fall through to the other guards */ }
      // Spread ceiling: 50 points in this instrument's own point size.
      if (r.oandaInstrument) {
        const sp = await fetchSpread(r.oandaInstrument);
        const pt = /XAU|GC=/.test(r.symbol) ? 0.1
          : /XAG|SI=/.test(r.symbol) ? 0.01
          : /JPY/.test(r.symbol) ? 0.01
          : /\^|US30|NAS|SPX/.test(r.symbol) ? 1
          : /CL=|BZ=|WTI|BCO/.test(r.symbol) ? 0.01 : 0.0001;
        if (sp !== null && sp > 50 * pt) {
          skipped.push({ symbol: r.key, why: `Asia Sweep: spread ${(sp / pt).toFixed(0)} points is over its 50-point ceiling` });
          continue;
        }
      }
    }

    // L14 — DOLLAR BIAS (21 Aug 2026, Qasim's rule).
    // DXY up  -> sell the pairs the dollar sits UNDER (EUR/USD, GBP/USD, gold),
    //            buy the pairs it sits ON TOP OF (USD/JPY, USD/CAD, USD/CHF).
    // DXY down -> the mirror. Flat dollar vetoes nothing; non-dollar markets
    // (the indices) are not covered and pass untouched.
    //
    // MEASURED WARNING, kept here on purpose: over the 2-year sample the
    // "dollar DOWN -> buy" half was right in 4 of 4 markets (gold +0.60% per
    // 5 days, AUD +0.11%), but the "dollar UP -> sell" half was NEGATIVE on
    // EUR/USD, GBP/USD and gold. That window was a persistent bull run in gold
    // and risk, so it may be regime rather than a broken rule — which is
    // exactly why every block is logged and scored rather than trusted.
    {
      const dv = await dollarAgrees(r.key, side);
      if (!dv.allow) {
        skipped.push({ symbol: r.key, why: dv.reason });
        logDecision({ event: 'DOLLAR_VETO', symbol: r.key, side, trend: dv.trend, why: dv.reason });
        continue;
      }
    }

    // L13 — RE-ENTRY COOLDOWN AFTER A STOP-OUT (21 Aug 2026).
    // The day's clearest self-inflicted wound: SPX was stopped out long at
    // 13:25 and the bot opened a SPX SHORT at 14:00 — 35 minutes later, into
    // the same chop that had just taken £1,009 off the account. Being stopped
    // out is evidence the instrument is not behaving as read; re-entering it
    // immediately (especially in the opposite direction) is how a bad hour
    // becomes a bad day. After ANY stop-out on an instrument, that instrument
    // is off-limits for 90 minutes. Wins do not trigger the cooldown.
    const COOLDOWN_MIN = 90;
    try {
      const { readLedger } = await import('./memory');
      const cutoff = Date.now() - COOLDOWN_MIN * 60_000;
      const recentStop = readLedger().find((row) =>
        row.symbol === r.symbol && row.outcome === 'LOSS' &&
        /stop-loss hit/i.test(row.reason) && Date.parse(row.timestamp) >= cutoff);
      if (recentStop) {
        const mins = Math.round((Date.now() - Date.parse(recentStop.timestamp)) / 60_000);
        skipped.push({ symbol: r.key, why: `cooling off: stopped out on this instrument ${mins}m ago (${COOLDOWN_MIN}m cooldown) — not re-entering the same chop` });
        continue;
      }
    } catch { /* never block a trade on a ledger read failure */ }

    // L12 — MINIMUM STOP DISTANCE vs SPREAD (21 Aug 2026).
    // Both of that day's losses had stops barely wider than the cost of the
    // trade: AUD_USD stopped 37 minutes after entry on a 9.8-pip stop against a
    // ~1.6-pip spread; SPX500 died in 70 minutes on 8.9 points. When the stop is
    // that tight, ordinary noise — not a wrong call — closes the trade, and the
    // spread alone eats 15-20% of the risk budget before price moves at all.
    // The project's own FVG research already encodes this gate (minimum legal
    // risk = 4 x planning spread, planning spread = 1.5 x observed => 6x); it
    // was never carried into the live path. It is now.
    if (r.oandaInstrument) {
      const spread = await fetchSpread(r.oandaInstrument);
      if (spread !== null && stopDist < 6 * spread) {
        skipped.push({ symbol: r.key, why: `stop too tight: ${stopDist.toFixed(5)} is under 6x the ${spread.toFixed(5)} spread — noise would close this before the idea plays out` });
        continue;
      }
    }

    // STALE-PRICE GUARD. entry/stop/target were computed by autoscan, which may
    // have priced the setup off the Yahoo feed — but the fill happens at OANDA's
    // price. Measured on SPX: 3.2 points of Yahoo-vs-OANDA divergence against a
    // 7.6-point stop, i.e. 42% of the risk budget spent before the trade even
    // opened. Worse, ^GSPC freezes at 21:00 UTC while SPX500_USD trades on, so
    // a "fresh" setup can be hours stale. So: ask the market what the price is
    // NOW (fetchCandles prefers the OANDA feed for anything with an OANDA
    // instrument, which every row here has), and if it has drifted more than a
    // quarter of the stop distance from the computed entry, the setup no longer
    // exists as priced — skip it and say exactly why. If the reference price
    // cannot be fetched at all, skip too: never trade a level we cannot verify.
    let refClose: number | null = null;
    try {
      const ref = await fetchCandles(r.symbol, '5m', 2);
      refClose = ref.candles[ref.candles.length - 1]?.close ?? null;
    } catch { refClose = null; }
    if (refClose === null) {
      skipped.push({ symbol: r.key, why: 'could not fetch a reference price to confirm the setup is still live' });
      continue;
    }
    const divergence = Math.abs(refClose - entry);
    if (divergence > 0.25 * stopDist) {
      skipped.push({
        symbol: r.key,
        why: `stale price: setup computed at ${entry}, market now ${refClose}, divergence ${(100 * divergence / stopDist).toFixed(0)}% of risk`,
      });
      continue;
    }

    /**
     * ── RE-ANCHOR THE GEOMETRY TO THE LIVE PRICE — 22 Aug 2026 ────────────────
     *
     * THE BUG THIS FIXES. The guard above TOLERATES drift up to 25% of the stop
     * distance — but nothing then compensated the target for the drift it had
     * just waved through. The target stayed pinned to the Yahoo entry while
     * broker.ts G7a re-measures R:R against the LIVE OANDA price. Since autoscan
     * plans targets at EXACTLY MIN_RR, there is zero headroom: any adverse drift
     * at all pushes the ratio under the floor and the order is refused.
     *
     * Observed live, every 15 minutes on 22 Aug: NAS100 1h ma_crossover planned
     * at exactly 2.000:1 (entry 29309.30 / stop 29472.44 / target 28983.03),
     * refused by the broker as "1.97:1". The live price was ~29307.65 — a drift
     * of 1.65 points on a 29,309 index, 0.0056%, about 1% of the stop distance.
     * A one-percent drift was killing a setup that met the rule, and the refusal
     * message even printed the corrected target ("move it to 28978.8 or better")
     * while nothing acted on it.
     *
     * The fix is not to relax the floor — it is to price the order at the level
     * we will actually enter at. The STOP stays exactly where the strategy put
     * it (it is a level, not an offset); risk is re-measured from the live price;
     * the target is re-derived from that real risk.
     *
     * PRESERVES BETTER-THAN-FLOOR RATIOS. asia_sweep targets the opposite New
     * York level and prices at 4:1 or more. Re-deriving everything at exactly
     * 2:1 would silently confiscate that, so the planned ratio is carried over
     * and only ever raised to the floor, never cut down to it.
     *
     * THE 0.05 BUFFER. broker.ts fetches its OWN reference price a moment after
     * this one, so aiming at exactly MIN_RR re-loses the race to the next tick.
     * Floor cases are therefore aimed at MIN_RR + 0.05 — a 2.5% longer target,
     * which is immaterial next to being refused outright.
     */
    {
      const rrToKeep = Math.max(rr, MIN_RR + 0.05);
      const newStopDist = Math.abs(refClose - stop);
      // A drift that lands on the wrong side of the stop makes the setup
      // meaningless — never "fix" that by flipping the stop.
      if (!(newStopDist > 0) || (side === 'BUY' && stop >= refClose) || (side === 'SELL' && stop <= refClose)) {
        skipped.push({ symbol: r.key, why: `price moved through the stop before entry (setup ${entry}, market ${refClose}, stop ${stop})` });
        continue;
      }
      if (Math.abs(refClose - entry) > 0) {
        logDecision({
          event: 'REANCHOR', symbol: r.key, side,
          plannedEntry: entry, livePrice: refClose,
          driftPctOfRisk: Number((100 * divergence / stopDist).toFixed(1)),
          oldTarget: target, newTarget: refClose + dirSign * rrToKeep * newStopDist,
          rr: Number(rrToKeep.toFixed(2)),
        });
      }
      entry = refClose;
      stopDist = newStopDist;
      target = entry + dirSign * rrToKeep * stopDist;
      rr = rrToKeep;
    }

    // NEWS BLACKOUT — the AUD position died in one candle at the scheduled
    // 01:30 UTC Australian employment release (20 Aug 2026). High-impact events
    // for the pair's currencies now block NEW entries 15m before to 30m after.
    if (r.oandaInstrument) {
      const nb = await newsBlackout(r.oandaInstrument);
      if (nb.blocked) { skipped.push({ symbol: r.key, why: `news blackout: ${nb.reason}` }); continue; }
      if (nb.reason.startsWith('WARNING')) logDecision({ event: 'NEWSGUARD', warn: nb.reason });
    }

    // L3 — size from risk, not from a fixed lot
    const sz = await sizingFor(r.symbol, entry);
    if ('error' in sz) { skipped.push({ symbol: r.key, why: sz.error }); continue; }
    // CURRENCY BUG — fixed 19 Aug 2026. This was `acct.nav * RISK_PER_TRADE`,
    // but the account is GBP-denominated: it computed £1,497.84 and then spent it
    // as $1,497.84, while the very next line used the properly FX-converted
    // sz.navUsd for the margin cap. Same function, two currencies. Combined with
    // the unit cap binding on every FX pair, the advertised 1.5% was really
    // 0.375% on EURUSD and 0.187% on USDJPY.
    // ── APPLY WHAT THE BOT HAS LEARNED (21 Aug 2026) ────────────────────────
    // lessonFor() returns this bucket's (symbol|strategy|direction) verdict from
    // its OWN closed trades — minimum 6 of them, expectancy shrunk toward zero
    // by sample size. It can only ever reduce size or widen a stop that keeps
    // getting shaken out; it can never veto, and it can never size up. If the
    // bucket has no lesson yet, everything below is a no-op.
    const lesson = lessonFor(r.symbol, r.primary, side);
    if (lesson && lesson.stopMult > 1) {
      // Widen the stop and move the target with it, so the R:R the floor
      // approved is preserved rather than silently degraded.
      const newStopDist = stopDist * lesson.stopMult;
      stop = entry - dirSign * newStopDist;
      target = entry + dirSign * newStopDist * rr;
      stopDist = newStopDist;
    }
    const riskUsd = sz.navUsd * riskFor(r.primary) * (lesson?.sizeMult ?? 1);
    // stopDist is in quote currency per unit; usdPerUnit converts a unit to USD
    const perUnitRiskUsd = stopDist * (sz.usdPerUnit / entry);
    if (!(perUnitRiskUsd > 0)) { skipped.push({ symbol: r.key, why: 'cannot convert stop distance to risk' }); continue; }
    /**
     * ROUND TO THE INSTRUMENT'S REAL STEP — fixed 21 Aug 2026 (audit).
     *
     * This was `Math.floor()`, i.e. whole units for everything. The indices
     * trade in steps of 0.01 (tradeUnitsPrecision 2) and gold in 0.1, so
     * flooring destroyed their granularity: US30 on a daily stop wants 1.23
     * units and got 1 — 0.814% risk instead of 1.00%, a 19% under-risk. Worse,
     * anything that sized below 1.0 unit floored to ZERO and the trade was
     * silently skipped as "below minimum" — reachable on US30 with a 2.5xATR
     * daily stop, where the correct size is 0.98 units and perfectly tradable.
     * sizingFor already exposes the broker's own step; use it.
     */
    const step = sz.unitStep > 0 ? sz.unitStep : 1;
    let units = Math.floor((riskUsd / perUnitRiskUsd) / step) * step;
    units = Number(units.toFixed(6));                       // kill float dust
    const cappedBy = units > sz.maxUnits ? 'broker/notional cap' : null;
    units = Math.min(units, sz.maxUnits);
    if (units < sz.minUnits) { skipped.push({ symbol: r.key, why: `sized ${units} units, below the ${sz.minUnits} minimum` }); continue; }
    /**
     * A CAP THAT BINDS MUST BE VISIBLE. When MAX_UNITS_PER_ORDER or the
     * notional multiple clamps the size, the trade risks LESS than 1% — that is
     * safe but it silently breaks the rule the logs claim to follow (the 21 Aug
     * AUD trade logged "risking 1355.73" and really risked ~1152). Recompute
     * and log the truth rather than the intention.
     */
    const actualRiskUsd = units * perUnitRiskUsd;
    if (cappedBy) {
      logDecision({ event: 'SIZE_CAPPED', symbol: r.key, cappedBy, units,
        intendedRiskUsd: Number(riskUsd.toFixed(2)), actualRiskUsd: Number(actualRiskUsd.toFixed(2)),
        pctOfNav: Number((100 * actualRiskUsd / sz.navUsd).toFixed(3)) });
    }

    /**
     * ONE TICKET, ONE SAFE TP — 20 Aug 2026, Qasim's explicit call:
     * "each trade should have at least two take profits... in the same trade.
     *  If OANDA doesn't do that, then play it safe: only one take profit."
     * OANDA v20 allows exactly ONE take-profit order per trade — multiple TPs
     * require multiple tickets, which is the leg-splitting he hates. So: one
     * full-size ticket, stop at 2.0xATR, TP at 1.2xATR (~0.6R, hit by ~59% of
     * trades on 27k-trade measurement). The runner idea retires until OANDA
     * grows real partial-TP support or he asks for legs again.
     */
    const R = stopDist;
    const foundAt = r.candleTime ? new Date(r.candleTime).toISOString().slice(11, 16) : '?';
    const execAt = new Date().toISOString().slice(11, 16);
    const groupId = `${r.key}-${Date.now().toString(36)}`;
    const res = await placeDemoOrder({
      symbol: r.symbol, side, units, stopLoss: stop, takeProfit: target,
      reason: `auto TP (${(Math.abs(target - entry) / stopDist).toFixed(2)}R) · ${r.primary} ${r.tf} · grp ${groupId} · setup ${foundAt}Z exec ${execAt}Z · conf ${r.confluence} · ${(RISK_PER_TRADE * 100).toFixed(2)}% risk`,
    });
    let placedAny = res.ok;
    if (!res.ok) { skipped.push({ symbol: r.key, why: res.message }); }
    // RE-ANCHOR to the actual fill: stop tightens to a true 1R (never widens),
    // TP moves to fill +/- 0.6R so slippage cannot warp the geometry.
    if (res.ok && res.tradeId && Number.isFinite(res.fillPrice)) {
      const fill = Number(res.fillPrice);
      /**
       * CAPTURE THE CONDITIONS, NOT JUST THE OUTCOME — 21 Aug 2026.
       * Qasim: "when it enters that trade into the folder I want the specifics."
       * Everything below is knowable ONLY at this instant — by the time the
       * trade closes the ATR, the agreeing strategies and the spread have all
       * moved on. Written once, never updated. This is what lets the learner
       * later ask "is 15m bleeding?" or "do lone signals lose?" instead of only
       * "did this trade win?".
       */
      const placedIso = new Date().toISOString();
      const hourUtc = new Date(placedIso).getUTCHours();
      const session: 'ASIA' | 'LONDON' | 'NEWYORK' | 'OFF' =
        hourUtc >= 0 && hourUtc < 7 ? 'ASIA'
        : hourUtc >= 7 && hourUtc < 12 ? 'LONDON'
        : hourUtc >= 12 && hourUtc < 21 ? 'NEWYORK' : 'OFF';
      let spreadNow: number | null = null;
      try { spreadNow = await fetchSpread(r.oandaInstrument!); } catch { /* optional */ }
      let dxy = 'UNKNOWN';
      try { dxy = (await dollarTrend()).trend; } catch { /* optional */ }
      saveAnchor(String(res.tradeId), {
        fill, R, dir: dirSign as 1 | -1, placedAt: placedIso, group: groupId,
        ctx: {
          tf: r.tf, strategy: r.primary,
          confluence: r.confluence, agreeing: r.agreeing,
          reason: String(r.reason ?? '').slice(0, 200),
          hourUtc, session, spread: spreadNow, dollarTrend: dxy,
          plannedRR: Number((Math.abs(target - entry) / stopDist).toFixed(2)),
        },
      });
      const trueSl = fill - dirSign * R;
      /**
       * TP IS DERIVED FROM THE REAL RISK, NOT COPIED FROM THE PLAN — 21 Aug 2026.
       *
       * This used to keep the planned TP *distance* while the stop re-anchored
       * to the actual fill. When the fill came in worse than the signal price,
       * the stop distance shrank but the TP distance did not, so the ratio the
       * bot advertised was not the ratio it actually held. Measured on the real
       * OANDA fills: 1.42, 1.11, 1.55, 1.90, 1.60 — every one below the 1:2 the
       * plan claimed. Qasim spotted it from the account, not the code.
       *
       * The reward is now recomputed as MIN_RR x the true post-fill risk, so
       * whatever slippage does to the entry, the position at the broker is
       * always at least 1:2. Risk stays exactly 1% because sizing already came
       * from the stop distance — this only moves the target.
       */
      const trueTp = fill + dirSign * MIN_RR * R;
      const amend = await modifyTradeOrders(String(res.tradeId), { takeProfit: trueTp, stopLoss: trueSl });
      if (!amend.ok && /widen/.test(amend.message)) {
        // TP-only retry when the stop may not be widened. Safe since 21 Aug:
        // modifyTradeOrders now carries the existing stop forward instead of
        // letting OANDA cancel it (that is exactly how trade 421 ended up with
        // no stop at all). Never call the bare endpoint from here again.
        await modifyTradeOrders(String(res.tradeId), { takeProfit: trueTp });
      }
    }
    if (!placedAny) { continue; }

    room -= 1;
    s.tradesToday += 1;
    s.opened += 1;
    placed.push({ symbol: r.key, side, units, entry, stop, target, tradeId: res.tradeId });
    heldInstruments.add(r.oandaInstrument!);

    // the only thing that prints
    console.log(
      `OPEN  ${side} ${r.key} ${units} @ ${res.fillPrice ?? entry}  SL ${stop}  TP ${target}  ` +
      `risk ${actualRiskUsd.toFixed(2)} (${(100 * actualRiskUsd / sz.navUsd).toFixed(2)}% of NAV)  via ${r.primary} ${r.tf}  balance ${acct.nav.toFixed(2)}`,
    );
    appendLearning(
      `Auto-execute opened ${side} ${r.key} ${units} units at ${res.fillPrice ?? entry} using ${r.primary} on ${r.tf} ` +
      `(confluence ${r.confluence}, agreeing: ${r.agreeing.join(', ') || 'none'}). Stop ${stop}, target ${target}, risking ${actualRiskUsd.toFixed(2)}. ` +
      `Trade ${s.opened} of this run.`,
    );
  }

  return finish(placed.length ? `opened ${placed.length}` : `no order placed — ${skipped.map((x) => x.symbol + ': ' + x.why).join(' | ') || 'nothing qualified'}`);
}

export function render(s: AutoState = load()): string {
  const L: string[] = ['='.repeat(78)];
  L.push(' AUTO-EXECUTE — OANDA practice account, paper money');
  L.push('='.repeat(78));
  if (s.halted) {
    L.push(' STATUS   *** HALTED ***');
    L.push(`          ${s.haltReason}`);
    L.push('          It will not restart on its own. Reset it by hand when you are back.');
  } else if (s.armed) {
    const left = s.expiresAt ? Math.max(0, Math.round((Date.parse(s.expiresAt) - Date.now()) / 3600_000)) : 0;
    L.push(` STATUS   ARMED — ${left}h left`);
  } else {
    L.push(' STATUS   off');
  }
  L.push('');
  L.push(` Started from   ${s.baselineNav != null ? s.baselineNav.toFixed(2) : '—'}`);
  L.push(` Halts at       ${s.baselineNav != null ? (s.baselineNav * (1 - DRAWDOWN_HALT)).toFixed(2) : '—'}   (${DRAWDOWN_HALT * 100}% down)`);
  L.push(` Risk per trade ${(RISK_PER_TRADE * 100).toFixed(1)}% of balance, sized off the stop`);
  L.push(` Max open       ${MAX_POSITIONS} positions, one per instrument`);
  L.push(` Daily cap      ${MAX_TRADES_PER_DAY} new trades  (${s.tradesToday} used today)`);
  L.push(` Opened         ${s.opened} this run`);
  L.push('');
  L.push(` Last cycle     ${s.lastCycle ?? 'never'}`);
  L.push(`                ${s.lastCycleSummary}`);
  L.push('');
  L.push(' No strategy here has a validated edge. This run collects forward');
  L.push(' out-of-sample trades — expect it to lose fake money. The ledger is');
  L.push(' the point, not the balance.');
  L.push('='.repeat(78));
  return L.join('\n');
}
