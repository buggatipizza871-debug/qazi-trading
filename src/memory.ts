/**
 * memory.ts
 * The bot's two-file memory. THIS IS THE ONLY MODULE THAT TOUCHES DISK.
 *
 *   data/ledger.csv    — every decision that opened or closed a paper trade
 *                        (and every memory veto), one row each.
 *   data/learnings.md  — one plain-English lesson, written by the bot itself,
 *                        every time a trade CLOSES in memory mode.
 *
 * replay:raw NEVER calls into this module's write path and never reads it.
 * That keeps the raw baseline honest.
 */

import * as fs from 'fs';
import * as path from 'path';

export const DATA_DIR = path.join(__dirname, '..', 'data');
export const LEDGER_PATH = path.join(DATA_DIR, 'ledger.csv');
/**
 * SPLIT LEDGERS — 19 Aug 2026 (evening).
 *
 * One file used to hold both simulated replay trades AND real broker fills.
 * Within an hour of the "live only" reset, a replay flooded the fresh ledger
 * with 519 simulated rows and the dashboard claimed 28 trades the bot never
 * took. So:
 *
 *   ledger.csv      — REAL broker events only (demo-broker mode). This is the
 *                     track record and the live scorecard. Nothing simulated
 *                     may ever be written here.
 *   sim-ledger.csv  — every simulated trade and memory veto. This is the
 *                     BRAIN's training data; the adaptive filter reads both.
 */
export const SIM_LEDGER_PATH = path.join(DATA_DIR, 'sim-ledger.csv');
export const LEARNINGS_PATH = path.join(DATA_DIR, 'learnings.md');

export const LEDGER_HEADER = 'timestamp,symbol,action,price,quantity,reason,mode,outcome,pnl';

export interface LedgerRow {
  timestamp: string;   // ISO
  symbol: string;
  action: string;      // BUY | SELL | VETO
  price: number;
  quantity: number;
  reason: string;
  mode: string;        // memory | scan
  outcome: string;     // OPEN | WIN | LOSS | FLAT | VETO
  pnl: number;         // realized pnl for closes, 0 otherwise
  strategy?: string;   // stored inside reason prefix "[strategy] ..."
}

function csvEscape(s: string): string {
  // Newlines are FLATTENED, not quoted: readLedger splits the file on newlines
  // BEFORE parsing, so a legally-quoted embedded newline destroyed the row
  // silently (both fragments failed the 9-column check and vanished).
  const flat = s.replace(/[\r\n]+/g, ' ');
  if (/[",]/.test(flat)) return '"' + flat.replace(/"/g, '""') + '"';
  return flat;
}

export function ensureFiles(): void {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(LEDGER_PATH)) fs.writeFileSync(LEDGER_PATH, LEDGER_HEADER + '\n');
  if (!fs.existsSync(SIM_LEDGER_PATH)) fs.writeFileSync(SIM_LEDGER_PATH, LEDGER_HEADER + '\n');
  if (!fs.existsSync(LEARNINGS_PATH)) {
    fs.writeFileSync(LEARNINGS_PATH,
      '# Learnings\n\nOne plain-English lesson per closed trade, written by the bot.\n' +
      'The adaptive filter reads the LEDGER (numbers); this file is the human-readable brain.\n\n');
  }
}

export function appendLedger(r: LedgerRow): void {
  ensureFiles();
  const line = [
    r.timestamp, r.symbol, r.action, r.price.toFixed(6), String(r.quantity),
    csvEscape((r.strategy ? `[${r.strategy}] ` : '') + r.reason),
    r.mode, r.outcome, r.pnl.toFixed(6),
  ].join(',');
  // Real broker events go to the track record; everything simulated goes to the
  // brain's file. Mixing them once produced a dashboard claiming 28 trades the
  // bot never took.
  const target = r.mode === 'demo-broker' ? LEDGER_PATH : SIM_LEDGER_PATH;
  // SIM DEDUPE — 20 Aug 2026. replay:memory re-runs appended IDENTICAL close
  // rows every run (observed 19:46 vs 19:51: every lesson duplicated), which
  // double-counted every V1/V2 bucket the veto gate relies on. A simulated
  // event is a fact about history; recording it twice is a lie about frequency.
  if (target === SIM_LEDGER_PATH) {
    try { if (fs.readFileSync(SIM_LEDGER_PATH, 'utf8').includes(line)) return; } catch { /* fresh file */ }
  }
  fs.appendFileSync(target, line + '\n');
}

export function readLedger(): LedgerRow[] {
  // The BRAIN's view: simulated + live together, in time order. The UI never
  // uses this — it reads /api/ledger, which serves the live file alone.
  let lines: string[] = [];
  for (const f of [SIM_LEDGER_PATH, LEDGER_PATH]) {
    if (fs.existsSync(f)) lines = lines.concat(fs.readFileSync(f, 'utf8').trim().split('\n').slice(1));
  }
  lines.sort();   // ISO timestamps sort lexically
  const rows: LedgerRow[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const cells = parseCsvLine(line);
    if (cells.length < 9) continue;
    const reasonRaw = cells[5] ?? '';
    const m = /^\[([a-z_]+)\]\s*/.exec(reasonRaw);
    rows.push({
      timestamp: cells[0]!, symbol: cells[1]!, action: cells[2]!,
      price: Number(cells[3]), quantity: Number(cells[4]),
      reason: m ? reasonRaw.slice(m[0].length) : reasonRaw,
      strategy: m ? m[1] : undefined,
      mode: cells[6]!, outcome: cells[7]!, pnl: Number(cells[8]),
    });
  }
  return rows;
}

function parseCsvLine(line: string): string[] {
  const out: string[] = []; let cur = ''; let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQ) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
      else cur += ch;
    } else {
      if (ch === '"') inQ = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
  }
  out.push(cur);
  return out;
}

export function appendLearning(lesson: string): void {
  ensureFiles();
  fs.appendFileSync(LEARNINGS_PATH, `- ${new Date().toISOString()} — ${lesson}\n`);
}

/**
 * Compose the one-sentence plain-English lesson for a closed trade.
 * Built ONLY from facts in the ledger — no invention.
 */
export function composeLesson(args: {
  symbol: string; strategy: string; direction: 'LONG' | 'SHORT';
  pnl: number; pnlPct: number; barsHeld: number; entryHourUtc: number;
  ledger: LedgerRow[];
}): string {
  const { symbol, strategy, direction, pnl, pnlPct, barsHeld, entryHourUtc, ledger } = args;
  const closes = ledger.filter(r => r.symbol === symbol && r.strategy === strategy &&
    (r.outcome === 'WIN' || r.outcome === 'LOSS' || r.outcome === 'FLAT'));
  const sameDir = closes.filter(r => (r.action === 'SELL' ? 'LONG' : 'SHORT') === direction);
  // (a close row's action is the EXIT side; LONG closes with SELL)
  const dirLosses = sameDir.filter(r => r.pnl < 0).length;
  const dirNet = sameDir.reduce((s, r) => s + r.pnl, 0);
  const hourRows = closes.filter(r => new Date(r.timestamp).getUTCHours() === entryHourUtc);
  const hourNet = hourRows.reduce((s, r) => s + r.pnl, 0);

  const result = pnl > 0 ? `made ${pnlPct.toFixed(3)}%` : pnl < 0 ? `lost ${Math.abs(pnlPct).toFixed(3)}%` : 'closed flat';
  let lesson = `${symbol} ${direction} via ${strategy} ${result} over ${barsHeld} bars (entered ${String(entryHourUtc).padStart(2, '0')}:00 UTC hour).`;
  if (sameDir.length >= 3) {
    lesson += ` This symbol+strategy is now ${dirLosses}/${sameDir.length} losing on ${direction}s, net ${dirNet.toFixed(4)}.`;
    // Same predicate as the filter's V2 rule (win rate strictly < 40%), so the
    // lesson never promises a veto the filter will not actually perform.
    const winRate = (sameDir.length - dirLosses) / sameDir.length;
    if (winRate < 0.4 && dirNet < 0) lesson += ` ${direction}s here are a repeated weak setup — the filter will now veto them.`;
  }
  if (hourRows.length >= 3 && hourNet < 0) {
    lesson += ` The ${String(entryHourUtc).padStart(2, '0')}:00 UTC entry hour is net ${hourNet.toFixed(4)} over ${hourRows.length} closes — approach with suspicion.`;
  }
  return lesson;
}

export function resetMemory(): { ledgerRows: number; learningLines: number } {
  ensureFiles();
  const before = readLedger().length;
  const learnBefore = fs.readFileSync(LEARNINGS_PATH, 'utf8').split('\n').filter(l => l.startsWith('- ')).length;
  // NEVER destroy — archive. A wiped brain used to be gone forever; now every
  // reset snapshots to data/archive/ first, so no lesson is ever truly lost.
  try {
    const arch = path.join(DATA_DIR, 'archive');
    fs.mkdirSync(arch, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    for (const [f, name] of [[LEDGER_PATH, 'ledger.csv'], [SIM_LEDGER_PATH, 'sim-ledger.csv'], [LEARNINGS_PATH, 'learnings.md']] as const) {
      if (fs.existsSync(f)) fs.copyFileSync(f, path.join(arch, `${name}.${stamp}`));
    }
  } catch { /* archiving must never block the reset */ }
  fs.writeFileSync(LEDGER_PATH, LEDGER_HEADER + '\n');
  // THE BRAIN SURVIVES RESETS — 20 Aug 2026. Qasim: "do all lessons stay
  // permanently and never make those mistakes again even if I restart?" The 19
  // Aug reset wiped sim-ledger too, the filter forgot AUD-long was a 0/3 losing
  // bucket, and the bot re-entered that exact bucket the SAME DAY and lost
  // $470. A reset clears the SCOREBOARD (live record), never the MEMORY.
  // sim-ledger.csv and learnings.md are archived above but left intact.
  // Move the broker-sync reset boundary to NOW so a post-reset re-sync cannot
  // re-import closes from before this reset (the '(tx N)' markers were just
  // wiped with the ledger). Belt for the fixed-date RESET_MS the stress test
  // flagged.
  try {
    const sf = path.join(DATA_DIR, 'broker-sync.json');
    let st: Record<string, unknown> = {};
    try { st = JSON.parse(fs.readFileSync(sf, 'utf8')); } catch { /* fresh */ }
    st.resetAt = new Date().toISOString();
    fs.writeFileSync(sf, JSON.stringify(st));
  } catch { /* non-fatal */ }
  /**
   * ── learnings.md IS NOT RESET — audit fix, 21 Aug 2026 ────────────────────
   *
   * This used to overwrite the file with a fresh header, three lines after a
   * comment asserting learnings were "archived above but left intact". They
   * were archived and then wiped. Qasim's standing rule is explicit: the
   * SCOREBOARD is resettable, the LESSONS are permanent — "lessons stay
   * permanently even after restart". The 19 Aug reset erased the AUD-long
   * lesson and the bot re-entered that exact losing bucket the same day.
   *
   * The file is only created if missing (see ensureFiles); a reset now appends
   * a marker so the record shows where the scoreboard was zeroed without
   * losing anything learned before it.
   */
  fs.appendFileSync(LEARNINGS_PATH,
    `- ${new Date().toISOString()} — [SCOREBOARD RESET] live ledger cleared (${before} rows archived). ` +
    'Lessons above this line remain in force — they were learned with real money and do not expire with the scoreboard.\n');
  return { ledgerRows: before, learningLines: learnBefore };
}
