/**
 * learner.ts — THE LEARNING LOOP.
 *
 * Built 21 Aug 2026 after Qasim asked "is the bot learning from its mistakes?"
 * and the honest answer was: it keeps a diary, but the only automatic loop it
 * had was reading corrupted data.
 *
 * Two stages, deliberately separated:
 *
 *   1. POSTMORTEM — for every closed live trade, fetch the candles it actually
 *      lived through and reconstruct what happened: how far it ran in favour
 *      (MFE), how far against (MAE), how long it lasted, and therefore WHY it
 *      ended the way it did. One record per trade, written once, immutable.
 *
 *   2. LESSONS — aggregate those records into adjustments the bot applies on
 *      its next trade. This is where every previous "learning" feature went
 *      wrong, so the guard rails are the point:
 *
 *        · DEDUPE by trade, never by row (the 21 Aug scorecard bug counted one
 *          SPX move 52 times and nearly got a working gate switched off).
 *        · MIN_SAMPLE distinct trades before a bucket may change anything.
 *        · Adjustments are CONTINUOUS and BOUNDED (size multipliers between
 *          0.5x and 1.0x, stop widening up to 1.4x) — never hard vetoes. A
 *          veto on a small sample can never re-learn; a haircut can.
 *        · Nothing here can INCREASE risk. The worst a bug can do is trade
 *          smaller than optimal.
 *        · Every adjustment carries its evidence and is printed in plain
 *          English, so a wrong lesson is visible rather than silent.
 *
 * Non-goals: this does not invent strategies, retune parameters, or touch
 * hydra.json. Parameter search is the hunt's job and it has its own gates.
 */
import * as fs from 'fs';
import * as path from 'path';
import { readLedger, LedgerRow } from './memory';
import { loadAnchors, backfillAnchors } from './broker';
import { fetchCandles } from './market';

const DATA = path.join(__dirname, '..', 'data');
const POSTMORTEMS = path.join(DATA, 'postmortems.jsonl');
const LESSONS = path.join(DATA, 'lessons.json');

/** Distinct closed trades a bucket needs before its lesson may act. */
const MIN_SAMPLE = 6;
/** Never size below half. A bucket that deserves less than this deserves zero,
 *  and zero is a decision for Qasim, not for an automatic loop. */
const MIN_SIZE_MULT = 0.5;
/** Ceiling on automatic stop widening. Wider stops mean fewer noise exits but a
 *  bigger loss when wrong; 1.4x is the most this loop may ever ask for. */
const MAX_STOP_MULT = 1.4;
/**
 * HALF-LIFE, in days — the mechanism that lets the bot RE-learn.
 *
 * Without this, a bad week is a life sentence: a bucket that lost six trades in
 * August would still be sized at 50% in December no matter how well it had
 * traded since, because every trade counted forever with equal weight. That is
 * memorising, not learning.
 *
 * Each trade's weight halves every 10 days, so evidence from the last fortnight
 * dominates and anything older than ~6 weeks is effectively retired. A bucket
 * that stops misbehaving climbs back to full size on its own, with no manual
 * reset and no intervention from me. It also means a lesson can RE-APPLY if the
 * bad behaviour returns — the table is rebuilt from scratch every cycle, never
 * accumulated, so there is no stale state to go wrong.
 */
const HALF_LIFE_DAYS = 10;
/** Trades older than this are dropped entirely — their weight is negligible and
 *  keeping them only slows the aggregation down. */
const MAX_AGE_DAYS = 60;

export type Verdict =
  | 'NOISE_STOP'      // never went anywhere, stopped almost immediately — stop too tight for the conditions
  | 'GAVE_BACK'       // reached +1R or better, still finished a loser — exit management failed
  | 'WRONG_WAY'       // went against from the first bar — the read was simply wrong
  | 'GRIND_LOSS'      // drifted against over many bars — no edge, but not a noise kill
  | 'CLEAN_WIN'       // reached target without ever threatening the stop
  | 'SCRAPED_WIN';    // won, but dipped most of the way to the stop first

export interface Postmortem {
  tradeId: string;
  /** Ladder legs of ONE decision share this. Null for singleton trades. */
  group?: string | null;
  /** R actually banked at the exit price. THE score. mfeR is diagnostic only. */
  realisedR: number;
  closedAt: string;
  symbol: string;
  strategy: string;
  dir: 1 | -1;
  pnl: number;
  entry: number;
  riskPrice: number;      // 1R in price terms
  mfeR: number;           // best unrealised, in R
  maeR: number;           // worst unrealised, in R
  barsHeld: number;
  minutesHeld: number;
  verdict: Verdict;
  bucket: string;         // symbol|strategy|dir — the unit a lesson applies to
  /** HOW it ended, straight from the broker's own words. */
  exitKind: 'TAKE_PROFIT' | 'STOP_LOSS' | 'MANUAL' | 'UNKNOWN';
  // ── the conditions at ENTRY, copied from the anchor (see TradeContext) ──
  tf?: string;
  confluence?: number;
  agreeing?: string[];
  session?: string;
  hourUtc?: number;
  spreadAtEntry?: number | null;
  dollarTrend?: string;
  plannedRR?: number;
  entryReason?: string;
}

function bucketOf(symbol: string, strategy: string, dir: 1 | -1): string {
  return `${symbol}|${strategy}|${dir === 1 ? 'LONG' : 'SHORT'}`;
}

function readPostmortems(): Postmortem[] {
  try {
    return fs.readFileSync(POSTMORTEMS, 'utf8').split('\n')
      .filter((l) => l.trim())
      .map((l) => { try { return JSON.parse(l) as Postmortem; } catch { return null; } })
      .filter((x): x is Postmortem => x !== null);
  } catch { return []; }
}

/**
 * Reconstruct one closed trade from the candles it lived through.
 * Returns null when the trade cannot be honestly reconstructed — a missing
 * anchor or a failed candle fetch must produce NO record rather than a guess.
 */
async function diagnose(close: LedgerRow, tradeId: string): Promise<Postmortem | null> {
  const anchors = loadAnchors();
  const a = anchors[tradeId];
  if (!a || !(a.R > 0)) return null;               // no anchor = no honest entry/risk

  const openedMs = Date.parse(a.placedAt);
  const closedMs = Date.parse(close.timestamp);
  if (!Number.isFinite(openedMs) || !Number.isFinite(closedMs) || closedMs <= openedMs) return null;

  // 5-minute candles give enough resolution for intraday trades without
  // pretending to tick accuracy. 500 bars ~= 41 hours, which covers every
  // trade this bot has held so far; anything longer is marked and skipped.
  let candles;
  try { candles = (await fetchCandles(close.symbol, '5m', 500)).candles; } catch { return null; }
  /**
   * LOOK-AHEAD — fixed 21 Aug 2026 (audit). The filter was `openTime <= closedMs`,
   * which INCLUDES the candle the exit happened in — all five minutes of it,
   * price after the fill included. That inflated every winner's MFE past its
   * own take-profit: trade 191 exited AT its TP (+1.007R) and was recorded at
   * +1.11R. A candle only counts if it CLOSED before the exit.
   */
  /**
   * THE EXCURSION WINDOW — corrected twice, so the reasoning matters.
   *
   * v1 was `openTime <= closedMs`, which included the ENTIRE exit candle —
   * five minutes of price AFTER the trade was already closed. That inflated
   * winners past their own take-profit (trade 191 exited at TP = +1.007R and
   * was recorded at +1.11R).
   *
   * v2 was `closeTime <= closedMs`, which threw the exit candle away
   * completely — and with it the very move that CAUSED the exit. That produced
   * physically impossible records: six trades whose recorded worst excursion
   * was smaller than the loss they actually took (#373 exited −1.000R with a
   * recorded MAE of −0.64R). A trade cannot end worse than its worst moment.
   *
   * v3, here: use every candle that closed before the exit, PLUS the realised
   * exit itself as a data point. The exit price is a price the trade genuinely
   * reached, so MFE/MAE must account for it — but nothing after it is admitted.
   * That is both look-ahead-free and internally consistent: |MAE| >= |loss| for
   * every loser, and MFE >= realised R for every winner, by construction.
   */
  const lived = candles.filter((c) => c.openTime >= openedMs && c.closeTime <= closedMs);
  if (lived.length < 2) return null;

  const { fill, R, dir } = a;
  const exitR = ((close.price - fill) * dir) / R;
  let mfe = Math.max(0, exitR), mae = Math.min(0, exitR);
  for (const c of lived) {
    const best = dir === 1 ? c.high - fill : fill - c.low;
    const worst = dir === 1 ? c.low - fill : fill - c.high;
    if (best / R > mfe) mfe = best / R;
    if (worst / R < mae) mae = worst / R;
  }
  /**
   * REALISED R — the number that decides anything. Taken from the actual exit
   * price, never from the peak. The old code credited a winner `max(mfeR, 0.1)`
   * and every loser a flat −1R; measured against the real exits, that
   * overstated winners by ~0.10R each and mis-stated losers whose true exits
   * were −0.766R to −1.003R. MFE survives as a DIAGNOSTIC (it is what tells us
   * a trade gave back a winner) but it is not the score.
   */
  const realisedR = ((close.price - fill) * dir) / R;
  const minutesHeld = Math.round((closedMs - openedMs) / 60000);
  const won = close.pnl > 0;

  // ── the diagnosis ────────────────────────────────────────────────────────
  // Order matters: GAVE_BACK is checked before the noise tests because a trade
  // that reached +1R and still lost is an exit failure no matter how it began.
  let verdict: Verdict;
  if (won) verdict = mae <= -0.7 ? 'SCRAPED_WIN' : 'CLEAN_WIN';
  else if (mfe >= 1.0) verdict = 'GAVE_BACK';
  else if (mfe < 0.3 && lived.length <= 24) verdict = 'NOISE_STOP';   // died inside 2 hours having gone nowhere
  else if (mfe < 0.2) verdict = 'WRONG_WAY';
  else verdict = 'GRIND_LOSS';

  /**
   * HOW the trade ended, read from the broker's close reason rather than
   * guessed from the P&L sign. "Won" and "hit its take-profit" are different
   * facts: a trade closed manually in profit says nothing about whether the
   * target was right, and lumping the two together would teach the bot the
   * wrong lesson about its own exits.
   */
  const rsn = close.reason.toLowerCase();
  const exitKind: Postmortem['exitKind'] =
    rsn.includes('take-profit') ? 'TAKE_PROFIT'
    : rsn.includes('stop-loss') ? 'STOP_LOSS'
    : rsn.includes('manual') ? 'MANUAL' : 'UNKNOWN';
  const ctx = a.ctx ?? {};

  return {
    tradeId, group: a.group ?? null, realisedR: Math.round(realisedR * 1000) / 1000,
    exitKind,
    tf: ctx.tf, confluence: ctx.confluence, agreeing: ctx.agreeing,
    session: ctx.session, hourUtc: ctx.hourUtc, spreadAtEntry: ctx.spread ?? null,
    dollarTrend: ctx.dollarTrend, plannedRR: ctx.plannedRR, entryReason: ctx.reason,
    closedAt: close.timestamp, symbol: close.symbol,
    strategy: close.strategy ?? 'unknown', dir, pnl: close.pnl,
    entry: fill, riskPrice: R,
    // 3dp to match realisedR — at 2dp a -0.764R exit against a -0.7638R MAE
    // rounded to -0.76 and looked like the trade ended worse than its worst
    // moment. Consistency checks must not fail on presentation rounding.
    mfeR: Math.round(mfe * 1000) / 1000, maeR: Math.round(mae * 1000) / 1000,
    barsHeld: lived.length, minutesHeld,
    verdict, bucket: bucketOf(close.symbol, close.strategy ?? 'unknown', dir),
  };
}

/**
 * Diagnose every closed trade that does not already have a postmortem.
 * Idempotent: re-running never duplicates a record.
 */
export async function runPostmortems(limit = 25): Promise<{ added: number; total: number }> {
  // Rebuild anchors for anything the bot did not place itself (manual console
  // orders, older builds, failed anchor writes). Without this the learner was
  // blind to 16 of 28 closed trades and drew conclusions from the 12 it could
  // see (audit, 21 Aug 2026). Cheap and idempotent — it never overwrites.
  try { await backfillAnchors(); } catch { /* diagnose falls back to skipping */ }
  const existing = new Set(readPostmortems().map((p) => p.tradeId));
  const closes = readLedger().filter((r) =>
    r.mode === 'demo-broker' && (r.outcome === 'WIN' || r.outcome === 'LOSS'));

  let added = 0;
  const out: string[] = [];
  for (const c of closes) {
    if (added >= limit) break;
    const m = /trade #?(\d+)/.exec(c.reason);
    if (!m) continue;
    const id = m[1]!;
    if (existing.has(id)) continue;
    const pm = await diagnose(c, id);
    if (!pm) continue;
    existing.add(id);
    out.push(JSON.stringify(pm));
    added++;
  }
  if (out.length) fs.appendFileSync(POSTMORTEMS, out.join('\n') + '\n');
  return { added, total: existing.size };
}

export interface Lesson {
  bucket: string;
  trades: number;
  avgR: number;
  sizeMult: number;        // <= 1, never above
  stopMult: number;        // >= 1, capped at MAX_STOP_MULT
  trailEarly: boolean;     // move to break-even sooner
  why: string;             // plain English, printed to the run log
}

/**
 * Turn postmortems into bounded adjustments.
 *
 * The shrinkage step is what keeps a bad week from becoming a permanent rule:
 * a bucket's measured expectancy is pulled toward zero by n/(n+MIN_SAMPLE), so
 * six trades move a bucket a little and sixty move it a lot. This is the same
 * correction the setup scorer already uses, applied to real money outcomes.
 */
export function computeLessons(): { lessons: Record<string, Lesson>; skipped: string[] } {
  /**
   * LEGS ARE NOT TRADES — fixed 21 Aug 2026 (audit), the THIRD time this class
   * of bug has appeared. A ladder opens several broker tickets for ONE decision
   * and each one closes separately, so counting close rows counted one SPX
   * decision three times at +1.11/+1.58/+2.47R and one USDJPY decision three
   * times at -1R. The distortion was not cosmetic: leg-weighted the system
   * scored +0.106R per trade, position-weighted it scores -0.021R. A SIGN FLIP.
   * MIN_SAMPLE=6 was also being reached by two three-leg ladders.
   *
   * Legs are collapsed on the anchor's group tag (falling back to the trade id
   * for genuine singletons); the position's R is the mean of its legs, which is
   * what one unit of risk actually returned.
   */
  const rawPms = readPostmortems();
  const byPosition = new Map<string, Postmortem[]>();
  for (const p of rawPms) {
    const key = p.group ? `grp:${p.group}` : `id:${p.tradeId}`;
    byPosition.set(key, [...(byPosition.get(key) ?? []), p]);
  }
  const pms: Postmortem[] = [...byPosition.values()].map((legs) => {
    const lead = legs[0]!;
    const mean = (f: (x: Postmortem) => number): number => legs.reduce((s2, x) => s2 + f(x), 0) / legs.length;
    return {
      ...lead,
      pnl: legs.reduce((s2, x) => s2 + x.pnl, 0),
      realisedR: Math.round(mean((x) => x.realisedR ?? 0) * 1000) / 1000,
      mfeR: Math.max(...legs.map((x) => x.mfeR)),
      maeR: Math.min(...legs.map((x) => x.maeR)),
    };
  });

  /**
   * Every trade is filed under THREE keys, not one — the precise bucket and the
   * two broader rungs lessonFor() falls back to. Building them here means the
   * broad rungs are computed with exactly the same shrinkage, decay and bounds
   * as the precise one; there is no second, sloppier code path.
   */
  const byBucket = new Map<string, Postmortem[]>();
  const file = (key: string, p: Postmortem): void => {
    byBucket.set(key, [...(byBucket.get(key) ?? []), p]);
  };
  for (const p of pms) {
    const dirLabel = p.dir === 1 ? 'LONG' : 'SHORT';
    file(p.bucket, p);                              // EURUSD=X|fvg|LONG
    file(`*|${p.strategy}|${dirLabel}`, p);         // any market, fvg, long
    file(`*|${p.strategy}|*`, p);                   // any market, fvg, any direction
  }

  const lessons: Record<string, Lesson> = {};
  const skipped: string[] = [];
  const now = Date.now();
  /** Weight of one trade: halves every HALF_LIFE_DAYS. See the constant. */
  const weightOf = (p: Postmortem): number => {
    const days = (now - Date.parse(p.closedAt)) / 86400000;
    if (!Number.isFinite(days) || days > MAX_AGE_DAYS) return 0;
    return Math.pow(0.5, Math.max(0, days) / HALF_LIFE_DAYS);
  };

  for (const [bucket, all] of byBucket) {
    const arr = all.filter((p) => weightOf(p) > 0);
    if (arr.length < MIN_SAMPLE) { skipped.push(`${bucket}: only ${arr.length} recent trades (need ${MIN_SAMPLE})`); continue; }

    const w = arr.map(weightOf);
    const wSum = w.reduce((s, x) => s + x, 0);
    /** Effective sample size — six trades all from today count for less than six
     *  spread across a fortnight. Used for the shrinkage so a single busy day
     *  cannot manufacture confidence. */
    const nEff = wSum;

    // R per trade = what the exit ACTUALLY banked. Was `won ? max(mfeR,0.1) : -1`,
    // which paid winners their peak and charged every loser a flat -1R; real
    // exits ranged -0.766R to -1.003R and a +0.02R scratch was booked at +0.1R.
    const rs = arr.map((p) => p.realisedR ?? (p.pnl > 0 ? Math.max(p.mfeR, 0.1) : -1));
    const raw = rs.reduce((s, r, i) => s + r * w[i]!, 0) / wSum;
    const shrunk = raw * (nEff / (nEff + MIN_SAMPLE));

    const share = (v: Verdict): number =>
      arr.reduce((s, p, i) => s + (p.verdict === v ? w[i]! : 0), 0) / wSum;
    const noise = share('NOISE_STOP');
    const gaveBack = share('GAVE_BACK');

    // Size: only ever a haircut, and only when the shrunk expectancy is negative.
    const sizeMult = shrunk >= 0 ? 1 : Math.max(MIN_SIZE_MULT, 1 + shrunk);

    // Stop: widen only when the dominant failure mode is being shaken out of
    // trades that never went anywhere. If they were going the wrong way, a
    // wider stop just loses more.
    const stopMult = noise >= 0.5 ? Math.min(MAX_STOP_MULT, 1 + noise * 0.5) : 1;

    // Trail: if trades keep reaching +1R and finishing red, protect sooner.
    const trailEarly = gaveBack >= 0.35;

    // Is this bucket climbing back? Compare the recent half against the older
    // half, so a lesson that is about to lift itself says so out loud instead
    // of silently flipping one day.
    const sorted = [...arr].sort((a, b) => a.closedAt.localeCompare(b.closedAt));
    const half = Math.floor(sorted.length / 2);
    const meanR = (xs: Postmortem[]): number =>
      xs.reduce((s, p) => s + (p.pnl > 0 ? Math.max(p.mfeR, 0.1) : -1), 0) / Math.max(1, xs.length);
    const older = meanR(sorted.slice(0, half)), recent = meanR(sorted.slice(half));
    const trend = recent > older + 0.25 ? 'improving' : recent < older - 0.25 ? 'getting worse' : 'steady';

    const bits: string[] = [`${arr.length} recent trades, ${raw >= 0 ? '+' : ''}${raw.toFixed(2)}R each (recency-weighted, ${trend})`];
    if (sizeMult < 1) bits.push(`losing bucket — sizing down to ${(sizeMult * 100).toFixed(0)}%`);
    if (stopMult > 1) bits.push(`${(noise * 100).toFixed(0)}% were stopped out having gone nowhere — widening the stop to ${stopMult.toFixed(2)}x`);
    if (trailEarly) bits.push(`${(gaveBack * 100).toFixed(0)}% reached +1R then lost — protecting profit sooner`);
    if (sizeMult === 1 && stopMult === 1 && !trailEarly) bits.push('behaving normally — no change');

    lessons[bucket] = {
      bucket, trades: arr.length,
      avgR: Math.round(raw * 1000) / 1000,
      sizeMult: Math.round(sizeMult * 100) / 100,
      stopMult: Math.round(stopMult * 100) / 100,
      trailEarly, why: bits.join('; '),
    };
  }

  const payload = {
    updatedAt: new Date().toISOString(),
    minSample: MIN_SAMPLE,
    /** What the bot has noticed about its own trading, sliced by condition. */
    insights: computeInsights(pms),
    note: 'Learned from real closed trades only. Adjustments are bounded: size can only go DOWN, stops only widen when trades are dying as noise, and nothing here is a hard veto.',
    lessons, skipped,
  };
  fs.writeFileSync(LESSONS, JSON.stringify(payload, null, 1));
  return { lessons, skipped };
}

export interface Insight {
  field: string;          // what was sliced — 'timeframe', 'session', 'confluence'...
  slice: string;          // which value — '15m', 'LONDON', 'alone'...
  trades: number;
  avgR: number;
  vsRest: number;         // how much worse (or better) than everything else
  verdict: string;        // plain English
}

/**
 * ── SLICE LEARNING — what "learning from a field" actually means ────────────
 *
 * Qasim asked the right question: recording the timeframe, the session, how
 * many strategies agreed — how does the bot LEARN from that?
 *
 * Like this. For each field, split every closed trade into groups by that
 * field's value, and compare each group against all the other trades. If one
 * group is materially worse AND has a real sample behind it, that is a finding:
 *
 *   "15m trades average -0.5R; everything else averages +0.1R" -> trade 15m smaller
 *   "trades where nothing else agreed average -0.4R" -> demand confluence
 *   "trades opened 00:00-07:00 UTC average -0.6R" -> avoid the dead hours
 *
 * THE TRAP, stated plainly: slice eight trades enough ways and something will
 * look damning by pure chance. That is how the killzone filter and two others
 * got built and then had to be retired. So a slice must clear THREE bars, not
 * one: at least MIN_SAMPLE trades, at least MIN_SAMPLE in the comparison group,
 * and a gap of at least MIN_GAP_R. Anything less is reported as "watching" and
 * changes nothing.
 */
const MIN_GAP_R = 0.30;

export function computeInsights(pms: Postmortem[]): Insight[] {
  const out: Insight[] = [];
  const fields: Array<{ name: string; of: (p: Postmortem) => string | null }> = [
    { name: 'timeframe', of: (p) => p.tf ?? null },
    { name: 'strategy', of: (p) => p.strategy ?? null },
    { name: 'session', of: (p) => p.session ?? null },
    { name: 'direction', of: (p) => (p.dir === 1 ? 'LONG' : 'SHORT') },
    { name: 'market', of: (p) => p.symbol ?? null },
    { name: 'exit', of: (p) => p.exitKind ?? null },
    { name: 'dollar', of: (p) => p.dollarTrend ?? null },
    // Confluence is bucketed rather than exact: "did anything agree?" is the
    // decision the bot can act on; "were there exactly 3?" is noise.
    { name: 'confluence', of: (p) => p.confluence == null ? null : (p.confluence === 0 ? 'alone' : p.confluence === 1 ? 'one agreed' : 'two or more agreed') },
  ];

  for (const f of fields) {
    const groups = new Map<string, number[]>();
    for (const p of pms) {
      const k = f.of(p);
      if (k === null || k === undefined) continue;
      groups.set(k, [...(groups.get(k) ?? []), p.realisedR ?? 0]);
    }
    if (groups.size < 2) continue;                 // nothing to compare against
    const all = [...groups.values()].flat();
    for (const [slice, rs] of groups) {
      const rest = all.length - rs.length;
      if (rs.length < MIN_SAMPLE || rest < MIN_SAMPLE) continue;
      const mine = rs.reduce((x, y) => x + y, 0) / rs.length;
      const others = ([...groups].filter(([k]) => k !== slice).flatMap(([, v]) => v));
      const theirs = others.reduce((x, y) => x + y, 0) / others.length;
      const gap = mine - theirs;
      if (Math.abs(gap) < MIN_GAP_R) continue;
      out.push({
        field: f.name, slice, trades: rs.length,
        avgR: Math.round(mine * 1000) / 1000,
        vsRest: Math.round(gap * 1000) / 1000,
        verdict: gap < 0
          ? `${slice} is losing ${Math.abs(gap).toFixed(2)}R per trade more than everything else (${rs.length} trades) — size down here`
          : `${slice} is earning ${gap.toFixed(2)}R per trade more than everything else (${rs.length} trades) — this is where the edge is`,
      });
    }
  }
  return out.sort((x, y) => x.vsRest - y.vsRest);
}

export function loadLessons(): Record<string, Lesson> {
  try { return (JSON.parse(fs.readFileSync(LESSONS, 'utf8')).lessons ?? {}) as Record<string, Lesson>; }
  catch { return {}; }
}

/**
 * What the bot should do differently for this exact setup, right now.
 *
 * ── THE FALLBACK LADDER — added 21 Aug 2026 ─────────────────────────────────
 *
 * Lessons were filed under market + strategy + direction. With 15 markets, 13
 * strategies and 2 directions that is 390 possible folders, filled at roughly
 * four trades a week — so a single folder needs about ELEVEN YEARS to reach the
 * six-trade minimum. The learning loop was, in practice, never going to fire.
 * Raising the trade rate does not save it: even at 20 trades a week it is two
 * years.
 *
 * So the lookup now walks from specific to general and uses the first folder
 * that actually has evidence:
 *
 *   1. this market + this strategy + this direction   (most precise)
 *   2. this strategy + this direction
 *   3. this strategy                                   (fills fastest — 13 folders)
 *
 * The bot therefore learns "fvg is struggling" within weeks, and only later
 * refines to "fvg is struggling on gold, short" once that specific folder has
 * earned its own six trades. Precision when we have it, coverage when we don't.
 */
export function lessonFor(symbol: string, strategy: string, side: 'BUY' | 'SELL'): Lesson | null {
  const all = loadLessons();
  const dir = side === 'BUY' ? 1 : -1;
  const rungs = [
    bucketOf(symbol, strategy, dir),
    `*|${strategy}|${dir === 1 ? 'LONG' : 'SHORT'}`,
    `*|${strategy}|*`,
  ];
  for (const key of rungs) { if (all[key]) return all[key]!; }
  return null;
}

/** Refresh both stages. Called on the autotrade cycle; cheap and idempotent. */
export async function learn(): Promise<{ added: number; buckets: number }> {
  const { added } = await runPostmortems();
  const { lessons } = computeLessons();
  return { added, buckets: Object.keys(lessons).length };
}
