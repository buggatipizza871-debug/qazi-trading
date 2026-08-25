/**
 * hunt.ts
 * The optimiser as a LONG-RUNNING HUNT rather than a single click.
 *
 * Qasim's spec, verbatim:
 *   "if I click and run the optimizer, let's say a thousand times, will it keep
 *    running new variations? For every new variation in the background, I want
 *    it to backtest it. Only if there's an improvement and if the backtest is
 *    better than the current strategy, I want to automatically update that.
 *    I want to backtest on the current market, which is the best, and other
 *    markets too. Maybe it doesn't run 10 steps; maybe it runs a hundred steps."
 *
 * So:
 *   - one RUN = N steps (1 … 5000), executed in the background
 *   - every step is a variation that has NEVER been tried on this market before,
 *     drawn from the full cartesian product of every strategy × every parameter
 *     × every timeframe — not the old one-variable-at-a-time ladder
 *   - each variation is backtested immediately
 *   - a variation is promoted to live ONLY if it clears all three gates below
 *   - the champion is auto-written to hydra.json the moment it clears them
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THREE GATES AND A RISING BAR
 *
 * This is the part that matters, and it is the opposite of intuitive.
 *
 * Searching 1,000 variations does not make you 1,000× more likely to find an
 * edge. It makes you ~1,000× more likely to find NOISE THAT LOOKS LIKE AN EDGE.
 * If you flip 1,000 fair coins twenty times each, the best one shows 17 heads
 * and looks miraculous. Nothing about it will repeat.
 *
 * This project already measured that failure mode: in the 675-variant sweep,
 * 69% of in-sample winners died out of sample. A naive 1,000-step hunt that
 * adopts "whatever scored best" would auto-promote garbage on essentially
 * every run, and would do it confidently.
 *
 * Three defences, all mandatory:
 *
 *   GATE 1  IN-SAMPLE      beat the current champion on the searched 70%.
 *                          Cheap; kills ~95% of candidates instantly.
 *
 *   GATE 2  UNSEEN         positive on the held-back 30% the search never saw,
 *                          with enough trades to mean anything.
 *
 *   GATE 3  CROSS-MARKET   the same settings tested on the OTHER instruments.
 *                          A real edge in a strategy shows up on more than one
 *                          market. A curve fit shows up on exactly one.
 *                          (This gate is Qasim's own idea and it is the
 *                          strongest of the three.)
 *
 * And the bar itself RISES with the number of variations tried — the deflation
 * in `requiredAvgR()`. After 10 variations a small positive is interesting.
 * After 1,000 it is exactly what pure noise produces, so it is not enough
 * any more. Without this, "run it 1,000 times" is a machine for manufacturing
 * false confidence.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import * as fs from 'fs';
import * as path from 'path';
import { BotConfig, Candle, TIMEFRAMES as TF_CANON } from './types';
import { fetchCandles, closedOnly } from './market';
import { replay } from './replay';
import { StrategyName, sessionApplies } from './strategies';
import { appendLearning } from './memory';
import { Metrics, measure, VARIABLES } from './optimizer';

const DATA = path.join(__dirname, '..', 'data');
const STATE = path.join(DATA, 'hunt-state.json');
const HYDRA = path.join(DATA, 'hydra.json');

/** Every instrument the hunt may cross-check against. */
export const UNIVERSE: Record<string, string> = {
  EURUSD: 'EURUSD=X', GBPUSD: 'GBPUSD=X', USDJPY: 'USDJPY=X',
  AUDUSD: 'AUDUSD=X', GOLD: 'GC=F', SPX: '^GSPC', DXY: 'DX-Y.NYB',
  SILVER: 'SI=F', WTI: 'CL=F', BRENT: 'BZ=F', US30: '^DJI', NAS100: '^NDX', USDCAD: 'USDCAD=X', USDCHF: 'USDCHF=X', NZDUSD: 'NZDUSD=X',
};
const KEY_OF: Record<string, string> = Object.fromEntries(
  Object.entries(UNIVERSE).map(([k, v]) => [v, k]),
);

/** Timeframes the hunt is allowed to vary. Sub-15m is excluded: measured at
 *  −0.326R/trade, it is a cost sink and wastes steps.
 *  22 Aug 2026: now the SAME list autoscan and setupfinder use (types.ts), so
 *  the hunt can never search a timeframe the scanners don't cover, or miss one
 *  they do. Order differs from the scanners on purpose — the hunt walks across
 *  timeframes rather than exhausting one, so cheapest-first spends steps best. */
export const TIMEFRAMES = [...TF_CANON].sort(
  (a, b) => ['15m', '30m', '1h', '4h', '1d'].indexOf(a) - ['15m', '30m', '1h', '4h', '1d'].indexOf(b),
) as string[];

/** Below this the sample is noise whatever the return says. */
const MIN_TRADES_IS = 20;
const MIN_TRADES_OOS = 15;
/** Of the other instruments, how many must also be non-negative. */
const CROSS_MARKET_MIN_POSITIVE = 4;
const CROSS_MARKET_MIN_TRADES = 10;
/** Typical spread of per-trade R. Used to scale the deflated threshold. */
const R_SIGMA = 1.5;

export type Params = Record<string, number | boolean | string>;

export interface Candidate {
  strategy: StrategyName;
  interval: string;
  params: Params;
}

export interface CrossMarketCell {
  market: string; trades: number; avgR: number; returnPct: number; positive: boolean;
}

export interface StepRecord {
  n: number;
  strategy: string; interval: string; params: Params;
  is: Metrics;
  oos: Metrics | null;
  cross: CrossMarketCell[] | null;
  gate1: boolean; gate2: boolean; gate3: boolean;
  required: number;
  promoted: boolean;
  why: string;
}

export interface HuntState {
  market: string;
  seen: string[];                       // fingerprints already tested
  champion: { cand: Candidate; is: Metrics; oos: Metrics; cross: CrossMarketCell[]; at: string } | null;
  totalSteps: number;
  promotions: number;
  /** How many candidates have ever been shown the unseen slice. The deflated
   *  bar is corrected against THIS, not against totalSteps — the selection
   *  happened in-sample, so the out-of-sample look is the test being repeated. */
  oosTests: number;
  /** How many times a naive "adopt the best in-sample result" optimiser would
   *  have rewritten the live strategy. Kept purely to show the damage avoided. */
  naiveAdoptions: number;
  history: StepRecord[];                // most recent first, capped
  best: { score: number; label: string } | null;
}

export interface HuntJob {
  id: string; market: string; requested: number; done: number;
  running: boolean; stopped: boolean; startedAt: string; finishedAt: string | null;
  promotions: number; error: string | null;
  recent: StepRecord[];
}

/* ───────────────────────────── state ───────────────────────────── */

function loadState(): Record<string, HuntState> {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; }
}
function saveState(s: Record<string, HuntState>): void {
  fs.mkdirSync(DATA, { recursive: true });
  // 24 Aug audit: a crash mid-write truncated hunt-state.json and loadState()
  // silently returned {} — every market's tried-variation memory gone. Atomic now.
  fs.writeFileSync(STATE + '.tmp', JSON.stringify(s, null, 1));
  fs.renameSync(STATE + '.tmp', STATE);
}
/**
 * Write this market's progress back, MERGING rather than overwriting.
 *
 * A run holds its `st` object in memory for minutes. Writing it wholesale at
 * the end silently discards anything else that touched the file meanwhile —
 * another market's hunt, or a second process. Caught 19 Aug 2026 when a test
 * run on GBPUSD was writing while a live EURUSD hunt was checkpointing.
 * Unioning the seen sets and taking the max of the counters makes a lost
 * update impossible in the direction that matters: a variation can never be
 * un-marked, and progress can never go backwards.
 */
function commit(market: string, st: HuntState, seen: Set<string>, jobStartedMs = 0): void {
  const cur = loadState();
  // A reset newer than this job's start means everything in memory is stale —
  // merging it back would resurrect the state the user just wiped.
  const nonce = Number((cur as Record<string, unknown>)[`__reset_${market}`] ?? 0);
  if (jobStartedMs && nonce > jobStartedMs) return;
  const disk = cur[market];
  const merged = new Set(seen);
  if (disk?.seen) for (const fp of disk.seen) merged.add(fp);
  st.seen = [...merged];
  if (disk) {
    st.totalSteps = Math.max(st.totalSteps, disk.totalSteps ?? 0);
    st.promotions = Math.max(st.promotions, disk.promotions ?? 0);
    st.oosTests = Math.max(st.oosTests, disk.oosTests ?? 0);
    st.naiveAdoptions = Math.max(st.naiveAdoptions, disk.naiveAdoptions ?? 0);
  }
  cur[market] = st;
  saveState(cur);
}

function blankState(market: string): HuntState {
  return { market, seen: [], champion: null, totalSteps: 0, promotions: 0, oosTests: 0, naiveAdoptions: 0, history: [], best: null };
}

/* ─────────────────────── the candidate space ─────────────────────── */

/** Cartesian product of one strategy's ladder. */
function cartesian(ladder: Record<string, Array<number | boolean | string>>): Params[] {
  const keys = Object.keys(ladder);
  if (!keys.length) return [{}];
  let out: Params[] = [{}];
  for (const k of keys) {
    const next: Params[] = [];
    for (const base of out) for (const v of ladder[k]!) next.push({ ...base, [k]: v });
    out = next;
  }
  return out;
}

/**
 * Every variation the hunt can ever try, in a deterministic but INTERLEAVED
 * order. Interleaving matters: if the list were grouped by strategy, a 100-step
 * run would only ever see `bollinger` and would report "explored 100 variations"
 * while having explored one strategy. Round-robin across strategies and
 * timeframes means every run samples the whole space.
 */
export function buildSpace(): Candidate[] {
  const perStrategy: Candidate[][] = [];
  for (const [strategy, ladder] of Object.entries(VARIABLES)) {
    const list: Candidate[] = [];
    // A session filter is undefined above 1h (see sessionApplies in strategies.ts).
    // Drop `kz` from the ladder there rather than sweeping three values that all
    // behave identically — otherwise 4h and 1d carry 3x duplicate entries and the
    // "space searched" number counts the same test three times.
    const ladderFor = (interval: string): Record<string, Array<number | boolean | string>> => {
      if (sessionApplies(interval) || !('kz' in ladder)) return ladder;
      const { kz: _drop, ...rest } = ladder;
      return rest;
    };
    // params OUTER, interval INNER — so consecutive entries for one strategy
    // walk across timeframes rather than exhausting 15m before touching 30m.
    // With the other order a 40-step run only ever saw 15m, which is the worst
    // timeframe in the whole system (−0.326R/trade measured). Caught in testing.
    for (const interval of TIMEFRAMES) {
      for (const params of cartesian(ladderFor(interval))) {
        list.push({ strategy: strategy as StrategyName, interval, params });
      }
    }
    // params OUTER / interval INNER is no longer possible now that the ladder is
    // interval-dependent, so re-interleave by timeframe here to preserve the
    // property that a short run still samples every timeframe.
    list.sort((a, b) => {
      const ai = TIMEFRAMES.indexOf(a.interval), bi = TIMEFRAMES.indexOf(b.interval);
      const ap = fingerprint(a), bp = fingerprint(b);
      return ai === bi ? ap.localeCompare(bp) : ai - bi;
    });
    const byTf: Candidate[][] = TIMEFRAMES.map((tf) => list.filter((c) => c.interval === tf));
    const woven: Candidate[] = [];
    for (let i = 0; i < Math.max(...byTf.map((l) => l.length)); i++) {
      for (const l of byTf) if (i < l.length) woven.push(l[i]!);
    }
    perStrategy.push(woven);
  }
  // round-robin interleave
  const out: Candidate[] = [];
  const max = Math.max(...perStrategy.map((l) => l.length));
  for (let i = 0; i < max; i++) {
    for (const list of perStrategy) if (i < list.length) out.push(list[i]!);
  }
  return out;
}

export function fingerprint(c: Candidate): string {
  const ks = Object.keys(c.params).sort();
  return `${c.strategy}|${c.interval}|${ks.map((k) => `${k}=${c.params[k]}`).join(',')}`;
}

/* ───────────────────── the rising bar (deflation) ───────────────────── */

/**
 * The largest average-R you would expect from PURE NOISE after trying `tried`
 * independent variations, given `n` trades in the sample.
 *
 * Standard extreme-value result: the max of N draws from a zero-mean normal sits
 * around sigma * sqrt(2 ln N). Divide by sqrt(n) for the standard error of a mean.
 *
 *   10 variations,   50 trades -> needs +0.456R
 *   100 variations,  50 trades -> needs +0.643R
 *   1000 variations, 50 trades -> needs +0.788R
 *
 * So the more you search, the better the result has to be before it means
 * anything. This is what stops a 1,000-step hunt from promoting noise.
 */
export function requiredAvgR(tried: number, n: number): number {
  const N = Math.max(tried, 2);
  const trades = Math.max(n, 1);
  return (R_SIGMA * Math.sqrt(2 * Math.log(N))) / Math.sqrt(trades);
}

/* ─────────────────────────── evaluation ─────────────────────────── */

const candleCache = new Map<string, Candle[]>();
/**
 * Fetch with a short backoff. A hunt hammers the data feed, and a single
 * rate-limit response used to be treated as "this variation is untestable" —
 * which then got recorded as tested. Two retries removes almost all of that.
 * Only successful pulls are cached; a failure must never be memoised.
 */
/**
 * THE COMMON WINDOW — added 19 Aug 2026.
 *
 * Every timeframe is now scored on the SAME calendar window, so a comparison
 * across timeframes is a comparison of timeframes and not of eras. Before this,
 * asking for 20,000 bars got 5,000 from OANDA at every granularity, which meant
 * 15m was judged on 72 days and 1d on 17.8 years.
 *
 * 730 days is the longest window that 15m can cover at a sane request count
 * (~50k bars, 10 pages). It is short for a daily strategy — 1d gets ~520 bars —
 * and that is the honest trade-off: either every timeframe sees the same market
 * or the ranking between them is meaningless. Widen it here if you are willing
 * to pay the paging cost, but never widen it for one timeframe only.
 */
export const WINDOW_DAYS = 730;
const BARS_FOR_WINDOW: Record<string, number> = {
  '15m': 56000, '30m': 28000, '1h': 14000, '4h': 3600, '1d': 800,
};

/**
 * DISK CACHE — added 19 Aug 2026, immediately after the common-window fix.
 *
 * The window fix was correct and made the hunt unusable: gate 3 checks 7 markets,
 * each needing up to 12 paged requests for a 2-year 15m series, so a single step
 * could spend a minute on network I/O and a 400-step run stalled after 6. Paging
 * cost has to be paid once, not once per process.
 *
 * Cached to disk with a 6-hour TTL. Deliberately NOT longer: the window is
 * "the last 730 days", so a stale cache would quietly reintroduce a version of
 * the era problem the window was built to remove.
 */
const CACHE_DIR = path.join(DATA, 'candle-cache');
const CACHE_TTL_MS = 6 * 3600_000;

function cacheFile(symbol: string, interval: string): string {
  return path.join(CACHE_DIR, `${symbol.replace(/[^\w.-]/g, '_')}_${interval}_w${WINDOW_DAYS}.json`);
}
function readDiskCache(symbol: string, interval: string): Candle[] | null {
  try {
    const f = cacheFile(symbol, interval);
    if (Date.now() - fs.statSync(f).mtimeMs > CACHE_TTL_MS) return null;
    const cs = JSON.parse(fs.readFileSync(f, 'utf8')) as Candle[];
    return Array.isArray(cs) && cs.length >= 200 ? cs : null;
  } catch { return null; }
}
function writeDiskCache(symbol: string, interval: string, cs: Candle[]): void {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cacheFile(symbol, interval), JSON.stringify(cs));
  } catch { /* a cache miss is never fatal */ }
}

async function candles(symbol: string, interval: string, _limit: number): Promise<Candle[]> {
  const key = `${symbol}|${interval}|w${WINDOW_DAYS}`;
  const hit = candleCache.get(key);
  if (hit) return hit;
  const disk = readDiskCache(symbol, interval);
  if (disk) { candleCache.set(key, disk); return disk; }
  /**
   * Yahoo cannot paginate. Asking it for 56,000 bars does not fail cleanly — it
   * hangs, and with 3 retries and backoff a single non-OANDA symbol stalls the
   * entire hunt. Caught 19 Aug 2026: the first clean run froze at step 11 because
   * DXY (which has no OANDA instrument) sat in the gate-3 cross-market loop.
   *
   * OANDA-backed symbols get the full paged window. Everything else is clamped to
   * what Yahoo will actually serve — a shorter history on those instruments is a
   * known limitation, and it is strictly better than a silent stall.
   */
  const { OANDA_MAP } = await import('./oanda');
  const want = OANDA_MAP[symbol] ? (BARS_FOR_WINDOW[interval] ?? 5000) : 2000;
  const cutoff = Date.now() - WINDOW_DAYS * 86_400_000;
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const all = closedOnly((await fetchCandles(symbol, interval, want)).candles);
      // Trim to the common window. Everything older is discarded even when the
      // feed happily supplies it — that surplus history is exactly the confound.
      const cs = all.filter((c) => c.openTime >= cutoff);
      if (cs.length >= 200) { candleCache.set(key, cs); writeDiskCache(symbol, interval, cs); return cs; }
      last = new Error(`only ${cs.length} bars inside the ${WINDOW_DAYS}-day window (feed gave ${all.length})`);
    } catch (e) { last = e; }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/**
 * PRE-WARM — added 19 Aug 2026 because the common-window fix made the hunt unrunnable.
 *
 * Gate 3 checks all 7 markets, and a 2-year 15m series is ~56,000 bars = 12 paged
 * requests. First pass is therefore ~35 series and up to ~84 requests, and doing
 * that lazily *inside* the hunt loop meant a 400-step run stalled at step 11 —
 * not deadlocked, just paying network cost it could never get ahead of.
 *
 * Pay it once, up front, with visible progress. After this every step reads from
 * data/candle-cache and the hunt runs at its old pace.
 */
export async function warmCache(
  onProgress?: (line: string) => void,
): Promise<{ ok: number; failed: Array<{ series: string; why: string }> }> {
  const say = onProgress ?? ((l: string) => console.log(l));
  const failed: Array<{ series: string; why: string }> = [];
  let ok = 0;
  const total = Object.keys(UNIVERSE).length * TIMEFRAMES.length;
  let n = 0;
  for (const [key, symbol] of Object.entries(UNIVERSE)) {
    for (const interval of TIMEFRAMES) {
      n++;
      const tag = `${key} ${interval}`;
      if (readDiskCache(symbol, interval)) { ok++; say(`  [${n}/${total}] ${tag} — already cached`); continue; }
      const t0 = Date.now();
      try {
        const cs = await candles(symbol, interval, 0);
        ok++;
        const from = new Date(cs[0]!.openTime).toISOString().slice(0, 10);
        const to = new Date(cs[cs.length - 1]!.closeTime).toISOString().slice(0, 10);
        say(`  [${n}/${total}] ${tag} — ${cs.length.toLocaleString()} bars, ${from} to ${to} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
      } catch (e) {
        const why = (e as Error).message;
        failed.push({ series: tag, why });
        say(`  [${n}/${total}] ${tag} — FAILED: ${why}`);
      }
    }
  }
  return { ok, failed };
}

function rmults(cs: Candle[], symbol: string, c: Candidate): number[] {
  const cfg: BotConfig = {
    symbol, strategy: c.strategy, interval: c.interval,
    // PYRAMIDING — fixed 19 Aug 2026. maxPosition was 3x quantity, so up to three
    // lots stacked on one signal cluster and each was counted as a separate trade.
    // Measured on one identical signal stream: 54 trades at one lot vs 111 at three.
    // Because requiredAvgR() divides by sqrt(n), re-counting the same event dropped
    // the noise threshold from 0.759R to 0.529R — the inflation was buying a 30%
    // discount on the bar that is supposed to be defending against it. One signal,
    // one trade.
    fastPeriod: 9, slowPeriod: 21, quantity: 10000, maxPosition: 10000,
    limit: cs.length, sparams: c.params as never,
  };
  return replay(cs, cfg, 'raw').trades.map((t) => t.r);
}
function score(cs: Candle[], symbol: string, c: Candidate): Metrics {
  return measure(rmults(cs, symbol, c));
}

/* ─────────────────────────── the hunt ─────────────────────────── */

const jobs = new Map<string, HuntJob>();
export function getJob(id: string): HuntJob | undefined { return jobs.get(id); }
export function listJobs(): HuntJob[] { return [...jobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)); }
export function stopJob(id: string): boolean {
  const j = jobs.get(id);
  if (!j || !j.running) return false;
  j.stopped = true; return true;
}

export function huntState(market: string): HuntState {
  return loadState()[market] ?? blankState(market);
}

/** Kick off a background hunt. Returns immediately with a job id. */
export function startHunt(market: string, steps: number, limit = 20000): HuntJob {
  // One hunt per market. Two concurrent hunts on the same market used to run
  // side by side testing the SAME candidates twice (stress-test round 2) — the
  // merge kept state consistent but the compute was 100% duplicated and job
  // status flapped between them.
  for (const j of jobs.values()) {
    if (j.running && j.market === market) return j;
  }
  const id = `${market}-${Date.now().toString(36)}`;
  const job: HuntJob = {
    id, market, requested: Math.max(1, Math.min(5000, Math.floor(steps))), done: 0,
    running: true, stopped: false, startedAt: new Date().toISOString(), finishedAt: null,
    promotions: 0, error: null, recent: [],
  };
  jobs.set(id, job);
  void runHunt(job, limit).catch((e) => {
    job.error = e instanceof Error ? e.message : String(e);
    job.running = false; job.finishedAt = new Date().toISOString();
  });
  return job;
}

async function runHunt(job: HuntJob, limit: number): Promise<void> {
  const jobStartedMs = Date.parse(job.startedAt) || Date.now();
  const market = job.market;
  const symbol = UNIVERSE[market];
  if (!symbol) throw new Error(`unknown market ${market} — one of ${Object.keys(UNIVERSE).join(', ')}`);

  const all = loadState();
  const st = all[market] ?? blankState(market);
  const seen = new Set(st.seen);
  const space = buildSpace();

  const others = Object.entries(UNIVERSE).filter(([k]) => k !== market);

  // Counters so an empty run can explain ITSELF instead of guessing.
  let alreadyTried = 0, noData = 0, errored = 0;
  const badTf = new Map<string, string>();      // timeframe -> why it failed

  for (const cand of space) {
    if (job.stopped || job.done >= job.requested) break;
    const fp = fingerprint(cand);
    if (seen.has(fp)) { alreadyTried++; continue; }

    // If a timeframe already failed to load this run, don't re-request it 300
    // more times — that is what turns one rate-limit into a dead hunt.
    if (badTf.has(cand.interval)) { noData++; continue; }

    let rec: StepRecord;
    try {
      const cs = await candles(symbol, cand.interval, limit);
      if (cs.length < 200) {
        // NOT TESTED — so it must NOT be recorded as tested. The old code did
        // `seen.add(fp)` here, which permanently burned a candidate because of
        // a transient data problem. A short outage could mark the entire 4,060
        // space as "tried" in seconds and then report "nothing left to try"
        // forever, with no way back except a manual reset. Found 19 Aug 2026.
        noData++;
        badTf.set(cand.interval, `only ${cs.length} bars returned (need 200)`);
        continue;
      }
      const split = Math.floor(cs.length * 0.7);
      const train = cs.slice(0, split);
      const test = cs.slice(split);

      const is = score(train, symbol, cand);
      seen.add(fp);
      st.totalSteps += 1;
      job.done += 1;

      const champScore = st.champion ? st.champion.is.avgR : -Infinity;
      const gate1 = is.trades >= MIN_TRADES_IS && is.avgR > champScore && is.avgR > 0;
      if (gate1) st.naiveAdoptions += 1;   // what a dumb optimiser would have done

      let oos: Metrics | null = null;
      let cross: CrossMarketCell[] | null = null;
      let gate2 = false, gate3 = false, promoted = false;
      let required = 0;
      let why: string;

      if (!gate1) {
        why = is.trades < MIN_TRADES_IS
          ? `only ${is.trades} trades — too few to judge`
          : `${is.avgR.toFixed(3)}R does not beat the champion's ${champScore === -Infinity ? 'n/a' : champScore.toFixed(3)}R`;
      } else {
        const oosR = rmults(test, symbol, cand);
        oos = measure(oosR);
        st.oosTests += 1;

        // GATE 2 is only a direction check — is the unseen slice positive at all?
        // No statistical bar here: 30% of two years yields 15–40 trades, and no
        // honest threshold is clearable at that size. The real test is gate 3.
        gate2 = oos.trades >= MIN_TRADES_OOS && oos.avgR > 0;

        if (!gate2) {
          why = oos.trades < MIN_TRADES_OOS
            ? `beat the champion in-sample but only ${oos.trades} unseen trades — unmeasurable`
            : `beat the champion in-sample (+${is.avgR.toFixed(3)}R) but lost on unseen history (${oos.avgR.toFixed(3)}R) — curve fit`;
        } else {
          // ── GATE 3 — the real one ──────────────────────────────────────────
          // Every other instrument is virgin ground for this candidate: the
          // search never touched it. So the other markets' trades are just as
          // out-of-sample as the holdout, and pooling them turns a hopeless
          // 20-trade test into a few-hundred-trade one. The bar becomes
          // clearable by a real edge while staying brutal on noise.
          cross = [];
          let pooled: number[] = [...oosR];
          for (const [name, sym] of others) {
            try {
              const ocs = await candles(sym, cand.interval, limit);
              if (ocs.length < 200) continue;
              const rs = rmults(ocs, sym, cand);
              const m = measure(rs);
              pooled = pooled.concat(rs);
              cross.push({
                market: name, trades: m.trades, avgR: Number(m.avgR.toFixed(3)),
                returnPct: Number(m.returnPct.toFixed(2)),
                positive: m.trades >= CROSS_MARKET_MIN_TRADES && m.avgR > 0,
              });
            } catch { /* market unavailable — simply not counted */ }
          }
          const pos = cross.filter((c) => c.positive).length;
          const usable = cross.filter((c) => c.trades >= CROSS_MARKET_MIN_TRADES).length;
          const pooledM = measure(pooled);
          required = requiredAvgR(st.oosTests, Math.max(pooledM.trades, 1));

          const breadthOk = usable >= CROSS_MARKET_MIN_POSITIVE && pos >= CROSS_MARKET_MIN_POSITIVE;
          const strengthOk = pooledM.avgR >= required;
          gate3 = breadthOk && strengthOk;

          if (!breadthOk) {
            why = `survived unseen history here but only ${pos} of ${usable} other markets are positive — needs ${CROSS_MARKET_MIN_POSITIVE}. An edge on one instrument only is a curve fit.`;
          } else if (!strengthOk) {
            why = `positive on ${pos} of ${usable} markets, but pooled across all of them it is +${pooledM.avgR.toFixed(3)}R over ${pooledM.trades} trades — under the ${required.toFixed(3)}R bar for ${st.oosTests} unseen looks. Broad but too weak to distinguish from noise.`;
          } else {
            promoted = true;
            st.champion = { cand, is, oos, cross, at: new Date().toISOString() };
            st.promotions += 1;
            job.promotions += 1;
            promote(market, cand, is, oos, cross, st.totalSteps);
            why = `PROMOTED. +${is.avgR.toFixed(3)}R searched, +${oos.avgR.toFixed(3)}R unseen over ${oos.trades} trades (bar was ${required.toFixed(3)}R after ${st.oosTests} unseen looks), positive on ${pos} of ${usable} other markets.`;
          }
        }
      }

      rec = {
        n: st.totalSteps, strategy: cand.strategy, interval: cand.interval, params: cand.params,
        is, oos, cross, gate1, gate2, gate3, required: Number(required.toFixed(3)), promoted, why,
      };

      const s = is.avgR;
      if (!st.best || s > st.best.score) {
        st.best = { score: Number(s.toFixed(3)), label: `${cand.strategy} ${cand.interval} ${JSON.stringify(cand.params)}` };
      }

      if (promoted) {
        appendLearning(
          `Hunt step ${st.totalSteps} on ${market}: PROMOTED ${cand.strategy} ${cand.interval} ${JSON.stringify(cand.params)}. ` +
          `Searched history +${is.avgR.toFixed(3)}R over ${is.trades} trades; unseen history +${oos!.avgR.toFixed(3)}R over ${oos!.trades} trades; ` +
          `positive on ${cross!.filter((c) => c.positive).length} of ${cross!.length} other markets. ` +
          `It had to beat ${required.toFixed(3)}R because ${st.totalSteps} variations have now been searched. The live bot has been updated.`,
        );
      }
    } catch (e) {
      // A fetch/replay failure is also NOT a test result. Do not burn the
      // candidate; blacklist the timeframe for this run and move on so the
      // hunt can still make progress on the timeframes that do work.
      const msg = e instanceof Error ? e.message : String(e);
      errored++;
      badTf.set(cand.interval, msg.slice(0, 120));
      continue;
    }

    st.history.unshift(rec);
    st.history = st.history.slice(0, 300);
    job.recent.unshift(rec);
    job.recent = job.recent.slice(0, 40);

    // checkpoint every 25 steps so a crash never loses the whole run
    if (st.totalSteps % 25 === 0) {
      commit(market, st, seen, jobStartedMs);
    }
    // yield so the HTTP server stays responsive during a 1000-step run
    await new Promise((r) => setImmediate(r));
  }

  commit(market, st, seen, jobStartedMs);

  job.running = false;
  job.finishedAt = new Date().toISOString();

  // An empty run has three very different causes and they need very different
  // fixes. The old code assumed the first one and was usually wrong.
  if (job.done === 0 && !job.stopped) {
    if (noData > 0 || errored > 0) {
      const detail = [...badTf.entries()].map(([tf, why]) => `${tf}: ${why}`).join(' · ');
      job.error =
        `Could not load market data, so nothing was tested — and nothing has been marked as tried, ` +
        `so pressing start again costs you nothing. ${noData + errored} candidates skipped. ${detail}. ` +
        `Usually this is the data feed rate-limiting after heavy use; wait a minute and retry.`;
    } else if (alreadyTried >= space.length) {
      job.error =
        `All ${space.length} variations have genuinely been tested on ${market}. ` +
        `Use "Forget what's been tried" to search the space again, or widen the ladders in optimizer.ts.`;
    } else {
      job.error = `Nothing ran — ${alreadyTried} already tried, ${noData} no data, ${errored} errored, out of ${space.length}.`;
    }
  } else if (noData > 0 || errored > 0) {
    // Partial success still deserves a warning rather than silence.
    job.error =
      `Finished ${job.done} of ${job.requested}, but ${noData + errored} candidates could not be loaded ` +
      `(${[...badTf.keys()].join(', ')}). Those are NOT marked as tried and will be retried next run.`;
  }
}

/** Write the winner into hydra.json so the live bot picks it up. */
function promote(
  market: string, cand: Candidate, is: Metrics, oos: Metrics,
  cross: CrossMarketCell[], step: number,
): void {
  let hydra: Record<string, unknown> = {};
  try { hydra = JSON.parse(fs.readFileSync(HYDRA, 'utf8')); } catch { /* first write */ }
  hydra[market] = {
    strategy: cand.strategy,
    params: cand.params,
    tf: cand.interval,
    is_avgR: Number(is.avgR.toFixed(3)),
    is_trades: is.trades,
    oos_avgR: Number(oos.avgR.toFixed(3)),
    oos_trades: oos.trades,
    crossMarket: cross.map((c) => `${c.market} ${c.avgR >= 0 ? '+' : ''}${c.avgR}R/${c.trades}`).join(' · '),
    adoptedAt: new Date().toISOString(),
    adoptedBecause:
      `hunt step ${step}: cleared all three gates — beat the champion on searched history, ` +
      `held up on unseen history, and stayed positive on ${cross.filter((c) => c.positive).length} of ${cross.length} other markets`,
  };
  fs.writeFileSync(HYDRA, JSON.stringify(hydra, null, 1));
}

/** Wipe a market's hunt memory so the whole space can be searched again. */
export function resetHunt(market: string): void {
  const all = loadState();
  delete all[market];
  /**
   * RESET DURABILITY — 19 Aug 2026 (stress-test round 2). A reset used to be
   * silently UNDONE: an in-flight hunt's final commit max-merged its stale
   * in-memory state back over the wiped file (observed live — a reset to 1
   * step resurrected to 3,730 two minutes later). The tombstone nonce lets
   * commit() detect that a reset happened after the job started and abandon
   * its stale merge instead of resurrecting the dead state.
   */
  (all as Record<string, unknown>)[`__reset_${market}`] = Date.now();
  saveState(all);
}

/* ─────────────────────────── reporting ─────────────────────────── */

export function renderHunt(market: string, job?: HuntJob): string {
  const st = huntState(market);
  const space = buildSpace().length;
  const L: string[] = ['='.repeat(84)];
  L.push(` HUNT — ${market}`);
  L.push('='.repeat(84));
  if (job) {
    const pct = job.requested ? Math.round((100 * job.done) / job.requested) : 0;
    L.push(` This run   ${job.done} of ${job.requested} steps (${pct}%)  ${job.running ? 'RUNNING' : job.stopped ? 'STOPPED' : 'finished'}`);
    if (job.error) L.push(` Problem    ${job.error}`);
    L.push('');
  }
  L.push(` Searched   ${st.totalSteps} of ${space} possible variations (${((100 * st.totalSteps) / space).toFixed(1)}%)`);
  L.push(` Promoted   ${st.promotions} to live`);
  L.push(` Bar now    ${requiredAvgR(Math.max(st.oosTests, 2), 50).toFixed(3)}R on a 50-trade unseen sample, after ${st.oosTests} looks at unseen data`);
  L.push('');
  if (st.naiveAdoptions > 0) {
    L.push(' WHAT THE GATES SAVED YOU FROM');
    L.push('-'.repeat(84));
    L.push(`  ${st.naiveAdoptions} variations beat the champion on searched history.`);
    L.push(`  An optimiser that adopts "the best backtest" would have rewritten your live`);
    L.push(`  strategy ${st.naiveAdoptions} times during this hunt. ${st.promotions} of them actually survived unseen data`);
    L.push(`  and other markets. The other ${st.naiveAdoptions - st.promotions} were noise that looked like edge.`);
    L.push('');
  }

  if (st.champion) {
    const c = st.champion;
    L.push(' CHAMPION (this is what the bot trades)');
    L.push('-'.repeat(84));
    L.push(`  ${c.cand.strategy} on ${c.cand.interval}   ${JSON.stringify(c.cand.params)}`);
    L.push(`  searched history   ${c.is.avgR >= 0 ? '+' : ''}${c.is.avgR.toFixed(3)}R over ${c.is.trades} trades`);
    L.push(`  UNSEEN history     ${c.oos.avgR >= 0 ? '+' : ''}${c.oos.avgR.toFixed(3)}R over ${c.oos.trades} trades`);
    L.push(`  other markets      ${c.cross.map((x) => `${x.market} ${x.avgR >= 0 ? '+' : ''}${x.avgR}`).join('  ')}`);
    L.push(`  adopted            ${c.at}`);
  } else {
    L.push(' CHAMPION   none yet — nothing has cleared all three gates.');
    if (st.best) L.push(`            best in-sample seen: ${st.best.score >= 0 ? '+' : ''}${st.best.score}R  ${st.best.label}`);
  }
  L.push('');

  const recent = (job?.recent.length ? job.recent : st.history).slice(0, 20);
  if (recent.length) {
    L.push(' RECENT STEPS');
    L.push('-'.repeat(84));
    L.push('  ' + '#'.padStart(5) + '  ' + 'strategy'.padEnd(17) + 'tf'.padEnd(5)
      + 'trades'.padStart(7) + 'avg R'.padStart(9) + '  gates  ' + 'verdict');
    for (const r of recent) {
      const gates = `${r.gate1 ? '1' : '·'}${r.gate2 ? '2' : '·'}${r.gate3 ? '3' : '·'}`;
      L.push('  ' + String(r.n).padStart(5) + '  ' + r.strategy.padEnd(17) + r.interval.padEnd(5)
        + String(r.is.trades).padStart(7)
        + ((r.is.avgR >= 0 ? '+' : '') + r.is.avgR.toFixed(3)).padStart(9)
        + '   ' + gates + '   ' + (r.promoted ? 'PROMOTED' : r.gate1 ? 'contender' : 'discarded'));
    }
    L.push('');
    const p = recent.filter((r) => r.promoted);
    const c1 = recent.filter((r) => r.gate1).length;
    L.push(` Of the last ${recent.length}: ${c1} beat the champion in-sample, ${p.length} survived all three gates.`);
    if (p.length === 0 && c1 > 0) {
      L.push(' That is the expected and healthy outcome. In-sample winners are cheap; the gates exist to kill them.');
    }
  }
  L.push('='.repeat(84));
  return L.join('\n');
}
