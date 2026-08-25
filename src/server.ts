/**
 * server.ts
 * Local UI server. Serves FX-Bot-Console.html and lets the UI run the bot.
 * Node built-ins only (http, child_process, fs) — no frameworks.
 *
 * Endpoints:
 *   GET  /                -> the console UI
 *   GET  /api/ledger      -> data/ledger.csv (text/csv)
 *   GET  /api/learnings   -> data/learnings.md
 *   GET  /api/status      -> { running, lastCommand }
 *   POST /api/run         -> { cmd, flags } runs the bot, returns { output, code }
 *
 * PAPER ONLY. The server can only invoke the local bot binary with a fixed
 * whitelist of commands — there is nothing live to trigger.
 */

import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';

const PORT = 8181;
/** Bumped whenever the command set or API changes. The UI compares this and
 *  warns loudly if the browser is talking to a stale server build. */
export const SERVER_VERSION = '2026.08.22.56';
const ROOT = path.join(__dirname, '..');                 // paper-bot/
const UI_CANDIDATES = [
  path.join(ROOT, '..', 'FX-Bot-Console.html'),          // trading/FX-Bot-Console.html
  path.join(ROOT, 'FX-Bot-Console.html'),
];
const LEDGER = path.join(ROOT, 'data', 'ledger.csv');
const LEARNINGS = path.join(ROOT, 'data', 'learnings.md');
const BOT = path.join(__dirname, 'index.js');

// 'adopt' removed 20 Aug 2026: it rewrote hydra.json (the LIVE trading config)
// over HTTP with no confirmation, using the superseded optimiser's thin gates.
// The hunt's three-gate promotion is the only path allowed to touch hydra now.
const ALLOWED_CMDS = new Set(['scan', 'autoscan', 'setups', 'strategies', 'optimize', 'optimize:full', 'hunt', 'replay:raw', 'replay:memory', 'memory:reset']);
const FLAG_KEYS = ['symbol', 'interval', 'strategy', 'qty', 'max', 'limit', 'fast', 'slow'] as const;

let running = false;
let lastCommand = '';
/** Scan-health state, surfaced on /api/status so the UI can say WHY the
 *  countdown is where it is instead of showing a bare dash. */
let scanInFlight = false;
let lastAutoscanError: string | null = null;
const serverStarted = Date.now();
let lastBrokerSync = 0;
/** Guards the background strategy-report refresh so overlapping /api/strategy-report
 *  polls can't stack a dozen 7-market replays on top of each other. */
let stratRefreshInFlight = false;

function sendJson(res: http.ServerResponse, code: number, obj: unknown): void {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sendFile(res: http.ServerResponse, file: string, type: string): void {
  if (!fs.existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
  // 24 Aug audit #6: HTML must never be cached by iOS PWAs (stale-app dead buttons).
  const headers: Record<string, string> = { 'Content-Type': type };
  if (type.startsWith('text/html')) headers['Cache-Control'] = 'no-store';
  res.writeHead(200, headers);
  res.end(fs.readFileSync(file));
}

function runBot(cmd: string, flags: Record<string, string>): Promise<{ output: string; code: number }> {
  return new Promise((resolve) => {
    const args = [BOT, cmd];
    for (const k of FLAG_KEYS) {
      const v = flags[k];
      if (v !== undefined && v !== '' && /^[\w.^=\-]{1,32}$/.test(String(v))) args.push(`--${k}=${v}`);
    }
    const child = spawn(process.execPath, args, { cwd: ROOT });
    let out = '';
    child.stdout.on('data', (d) => { out += d; if (cmd === 'setups') process.stdout.write(String(d)); });
    child.stderr.on('data', (d) => { out += d; });
    // The kill timer must be cleared on close. Before this, every run — even a
    // 2-second scan — left a live 300s timer pinning the event loop, so the
    // process piled up five minutes of dead timers per run.
    const killer = setTimeout(() => { child.kill(); }, 300000);   // setups sweeps 385 combos; do not cut them off
    child.on('close', (code) => { clearTimeout(killer); resolve({ output: out, code: code ?? 1 }); });
  });
}

const server = http.createServer(async (req, res) => {
  const url = req.url ?? '/';
  // ── CSRF guard ──────────────────────────────────────────────────────────
  // Binding 127.0.0.1 does NOT stop other websites: any page the user has
  // open can fire fetch('http://localhost:8181/api/execute', {method:'POST'})
  // as a CORS "simple request" — the browser sends it (and the server acts on
  // it) before CORS ever blocks the *response*. That would let a random site
  // place demo orders, arm auto-execute or wipe the brain. So: every POST
  // whose Origin header names anyone other than this UI is refused outright.
  // Same-origin fetches from the console and curl/scripts (no Origin header)
  // pass. Content-Type is checked too, mostly as a belt for future routes —
  // the UI sends application/json; a cross-site <form> can only send
  // form-encoded/multipart, which is exactly what gets refused here.
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    // 24 Aug 2026: same-origin check replaces hardcoded localhost (Tailscale access).
    let sameOrigin = false;
    try { sameOrigin = origin !== undefined && new URL(origin).host === String(req.headers.host); } catch { sameOrigin = false; }
    if (origin !== undefined && !sameOrigin) {
      sendJson(res, 403, { error: `cross-origin POST refused (origin ${origin}). Only the local console may call this API.` });
      return;
    }
    const ct = String(req.headers['content-type'] ?? '');
    if (ct !== '' && !ct.startsWith('application/json') && !ct.startsWith('text/plain')) {
      sendJson(res, 403, { error: `content-type ${ct} refused — POST bodies must be application/json (or text/plain).` });
      return;
    }
  }
  if (req.method === 'GET' && url === '/manifest.json') {
        sendJson(res, 200, { name: 'Meridian FX', short_name: 'Meridian', start_url: '/', display: 'standalone', background_color: '#0a0e1a', theme_color: '#0a0e1a', icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }] });
        return;
    }
    if (req.method === 'GET' && (url === '/icon-192.png' || url === '/icon-512.png')) {
        const ic = path.join(ROOT, 'public', url.slice(1));
        if (fs.existsSync(ic)) { sendFile(res, ic, 'image/png'); return; }
        res.writeHead(404); res.end(); return;
    }
    if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    const ui = UI_CANDIDATES.find((f) => fs.existsSync(f));
    if (!ui) { res.writeHead(404); res.end('FX-Bot-Console.html not found'); return; }
    sendFile(res, ui, 'text/html; charset=utf-8');
    return;
  }
  if (req.method === 'GET' && url === '/api/ledger') {
    // Reconcile broker-side closes (SL/TP fills at OANDA) into the ledger before
    // serving it, throttled to once a minute. Without this a stop hitting at the
    // broker never reaches the track record — found when the SPX short stopped
    // out and the dashboard said NO DATA.
    if (Date.now() - lastBrokerSync > 60_000) {
      lastBrokerSync = Date.now();
      try {
        const { syncClosedTrades } = await import('./broker');
        await syncClosedTrades();
      } catch { /* never block the ledger on a sync failure */ }
    }
    sendFile(res, LEDGER, 'text/csv; charset=utf-8'); return;
  }
  if (req.method === 'GET' && url === '/api/learnings') { sendFile(res, LEARNINGS, 'text/markdown; charset=utf-8'); return; }
  if (req.method === 'GET' && url === '/api/autoscan') { sendFile(res, path.join(ROOT, 'data', 'autoscan.json'), 'application/json'); return; }
  if (req.method === 'GET' && url === '/api/setups') { sendFile(res, path.join(ROOT, 'data', 'setups.json'), 'application/json'); return; }
  if (req.method === 'GET' && url === '/api/strategy-report') {
    // The backtest rows come from the file (regenerated on scans), but the LIVE
    // scorecard is recomputed from the ledger on every request — a broker-side
    // close must show up on the next poll, not on the next scan.
    let base: Record<string, unknown> = {};
    try { base = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'strategy-report.json'), 'utf8')); } catch { /* no scan yet */ }
    // The BACKTEST rows only regenerated when someone ran the `strategies`
    // command, so the page sat on numbers from an old build for days ("it's
    // not updating properly" — 21 Aug 2026). If the file is older than 6h,
    // kick off a background refresh (non-blocking — this request still serves
    // the stale rows, the next poll gets fresh ones) and stamp the age so the
    // UI can say how old the backtest section is.
    const ranAt = Date.parse(String(base.ranAt ?? '')) || 0;
    base.backtestAgeHours = ranAt ? Math.round((Date.now() - ranAt) / 3.6e6 * 10) / 10 : null;
    if (Date.now() - ranAt > 6 * 3.6e6 && !stratRefreshInFlight) {
      stratRefreshInFlight = true;
      (async () => {
        try {
          const { strategyReport } = await import('./stratreport');
          const { DEFAULT_CONFIG } = await import('./types');
          await strategyReport({ ...DEFAULT_CONFIG });
        } catch { /* stale rows stay; next request retries */ }
        finally { stratRefreshInFlight = false; }
      })();
      base.refreshing = true;
    }
    try {
      const { liveStratReport } = await import('./stratreport');
      base.live = liveStratReport();
      base.liveNote = 'LIVE section: real broker fills since the 19 Aug 2026 reset. Recomputed on every request.';
    } catch { /* keep whatever the file had */ }
    sendJson(res, 200, base); return;
  }
  // The learning loop's two outputs: per-trade diagnoses and the bounded
  // adjustments derived from them. Read-only; the UI shows them on the
  // strategies page so a wrong lesson is visible rather than silent.
  // Dollar bias — the DXY read that decides which side of every USD pair the
  // bot is allowed to take. Surfaced so the console can show it on the board.
  // THE MARKET LIST — single source of truth for the UI's dropdowns.
  // Added 21 Aug 2026: the console had the 7 original markets hardcoded in two
  // separate <select> blocks, so silver, oil, US30, NAS100 and the new dollar
  // pairs were scanned by the bot but invisible in "Markets" and the Optimiser.
  // The UI now builds both lists from this endpoint, so a market added to
  // WATCHLIST appears everywhere without touching the HTML again.
  if (req.method === 'GET' && url === '/api/markets') {
    try {
      const { WATCHLIST } = await import('./autoscan');
      sendJson(res, 200, {
        markets: WATCHLIST.map((w) => ({
          key: w.key, label: w.label, yahoo: w.yahoo, oanda: w.oanda,
          tradable: w.oanda !== null,
        })),
      });
    } catch (e) { sendJson(res, 500, { error: (e as Error).message }); }
    return;
  }
  if (req.method === 'GET' && url === '/api/dollar') {
    try {
      const { dollarTrend } = await import('./dollarbias');
      sendJson(res, 200, await dollarTrend());
    } catch (e) { sendJson(res, 200, { trend: 'NEUTRAL', pct: 0, note: (e as Error).message }); }
    return;
  }
  if (req.method === 'GET' && url === '/api/lessons') {
    try {
      const { computeLessons } = await import('./learner');
      computeLessons();
    } catch { /* serve whatever is on disk */ }
    sendFile(res, path.join(ROOT, 'data', 'lessons.json'), 'application/json'); return;
  }
  if (req.method === 'GET' && url === '/api/postmortems') {
    try {
      const txt = fs.readFileSync(path.join(ROOT, 'data', 'postmortems.jsonl'), 'utf8');
      const rows = txt.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
      sendJson(res, 200, { rows });
    } catch { sendJson(res, 200, { rows: [] }); }
    return;
  }
  if (req.method === 'GET' && url === '/api/optimize-log') { sendFile(res, path.join(ROOT, 'data', 'optimize-log.json'), 'application/json'); return; }
  if (req.method === 'GET' && url === '/api/optimizer-state') { sendFile(res, path.join(ROOT, 'data', 'optimizer-state.json'), 'application/json'); return; }
  if (req.method === 'GET' && url === '/api/huntloop') {
    // Live view of the background auto-hunt (huntloop pm2 process): heartbeat
    // file + recent [huntloop] lines from learnings.md. Cross-process via disk.
    let status: unknown = null;
    try { status = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'huntloop-status.json'), 'utf8')); } catch { /* not started yet */ }
    let feed: string[] = [];
    try {
      const txt = fs.readFileSync(path.join(ROOT, 'data', 'learnings.md'), 'utf8');
      feed = txt.split('\n').filter((l) => l.includes('[huntloop]')).slice(-15).reverse();
    } catch { /* no learnings yet */ }
    sendJson(res, 200, { status, feed });
    return;
  }
  if (req.method === 'GET' && url === '/api/hunt') { sendFile(res, path.join(ROOT, 'data', 'hunt.json'), 'application/json'); return; }
  if (req.method === 'GET' && url === '/api/gate-scorecard') { sendFile(res, path.join(ROOT, 'data', 'gate-scorecard.json'), 'application/json'); return; }
  if (req.method === 'GET' && url === '/api/hydra') { sendFile(res, path.join(ROOT, 'data', 'hydra.json'), 'application/json'); return; }
  if (req.method === 'GET' && url === '/api/orders-enabled') {
    try { const { ordersEnabled } = await import('./broker'); sendJson(res, 200, ordersEnabled()); }
    catch (e) { sendJson(res, 502, { error: (e as Error).message }); }
    return;
  }
  if (req.method === 'GET' && url.startsWith('/api/sizing')) {
    const q = new URL(url, 'http://x');
    // ?price=abc used to flow through as NaN and poison every number in the
    // ticket (units, margin, risk). Reject it here instead.
    const price = Number(q.searchParams.get('price') ?? 0);
    if (!Number.isFinite(price) || price <= 0) { sendJson(res, 400, { error: 'price must be a finite positive number' }); return; }
    try {
      const { sizingFor } = await import('./broker');
      sendJson(res, 200, await sizingFor(String(q.searchParams.get('symbol') ?? ''), price));
    } catch (e) { sendJson(res, 502, { error: (e as Error).message }); }
    return;
  }
  if (req.method === 'GET' && url === '/api/instruments') {
    try { const { instrumentMeta } = await import('./broker'); sendJson(res, 200, await instrumentMeta()); }
    catch (e) { sendJson(res, 502, { error: (e as Error).message }); }
    return;
  }
  if (req.method === 'GET' && url === '/api/trades') {
    try { const { openTrades } = await import('./broker'); sendJson(res, 200, { trades: await openTrades() }); }
    catch (e) { sendJson(res, 502, { error: (e as Error).message }); }
    return;
  }
  /**
   * Candles for the live-trade charts (19 Aug 2026). Takes the OANDA instrument
   * name straight off an open trade (EUR_USD), maps it back to the watchlist
   * symbol, and returns recent closed candles. Read-only, practice feed.
   */
  if (req.method === 'GET' && url.startsWith('/api/candles')) {
    const q = new URL(url, 'http://x');
    const inst = String(q.searchParams.get('inst') ?? '');
    const interval = String(q.searchParams.get('interval') ?? '15m');
    const limit = Math.max(20, Math.min(300, Number(q.searchParams.get('limit') ?? 96) || 96));
    if (!/^[A-Z0-9]{3,7}_[A-Z]{3}$/.test(inst) || !/^(5m|15m|30m|1h|4h|1d)$/.test(interval)) {
      sendJson(res, 400, { error: 'bad inst or interval' }); return;
    }
    try {
      const { OANDA_MAP } = await import('./oanda');
      const symbol = Object.entries(OANDA_MAP).find(([, v]) => v === inst)?.[0];
      if (!symbol) { sendJson(res, 404, { error: `${inst} not on the watchlist` }); return; }
      const { fetchCandles, closedOnly } = await import('./market');
      const cs = closedOnly((await fetchCandles(symbol, interval, limit + 5)).candles).slice(-limit);
      sendJson(res, 200, { inst, interval, candles: cs.map((c) => ({ t: c.closeTime, o: c.open, h: c.high, l: c.low, c: c.close })) });
    } catch (e) { sendJson(res, 502, { error: (e as Error).message }); }
    return;
  }
  if (req.method === 'POST' && url === '/api/execute') {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 5000) req.destroy(); });
    req.on('end', async () => {
      try {
        const o = JSON.parse(body || '{}');
        if (o.confirm !== 'YES') { sendJson(res, 400, { ok: false, message: 'REFUSED — missing explicit confirmation.' }); return; }
        // Manual clicks may deliberately exceed the autotrade position/day
        // limits — that is the user's call. But HALTED is different: the 10%
        // drawdown breaker exists so a bleeding account stops trading, full
        // stop. Before this check the ticket was a side door around the halt.
        // A halted account must not take new trades from ANY path.
        const AT = await import('./autotrade');
        if (AT.load().halted) {
          sendJson(res, 400, { ok: false, message: 'REFUSED — the account is HALTED (drawdown breaker). Halted accounts must be reset by a human before manual orders.' });
          return;
        }
        const { placeDemoOrder } = await import('./broker');
        const { appendLedger } = await import('./memory');
        const r = await placeDemoOrder({
          symbol: String(o.symbol), side: o.side === 'SELL' ? 'SELL' : 'BUY',
          units: Number(o.units), stopLoss: Number(o.stopLoss),
          takeProfit: o.takeProfit ? Number(o.takeProfit) : undefined,
          reason: String(o.reason ?? 'manual execute from console'),
          dryRun: o.dryRun === true,
        });
        // A dry run validates a payload and sends nothing — it must never be
        // recorded as a position. Writing them created phantom rows at price 0.
        if (o.dryRun === true) { sendJson(res, 200, r); return; }
        appendLedger({
          timestamp: new Date().toISOString(), symbol: String(o.symbol),
          action: o.side === 'SELL' ? 'SELL' : 'BUY',
          price: r.fillPrice ?? Number(o.entry ?? 0), quantity: r.ok ? Math.abs(r.units ?? 0) : 0,
          reason: `DEMO BROKER ORDER (user-clicked): ${r.message}`,
          mode: 'demo-broker', outcome: r.ok ? 'OPEN' : 'VETO', pnl: 0,
          strategy: String(o.strategy ?? 'manual'),
        });
        sendJson(res, r.ok ? 200 : 400, r);
      } catch (e) { sendJson(res, 400, { ok: false, message: (e as Error).message }); }
    });
    return;
  }
  if (req.method === 'POST' && url === '/api/close') {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 3000) req.destroy(); });
    req.on('end', async () => {
      try {
        const o = JSON.parse(body || '{}');
        if (o.confirm !== 'YES') { sendJson(res, 400, { ok: false, message: 'REFUSED — missing explicit confirmation.' }); return; }
        const { closeTrade, syncClosedTrades } = await import('./broker');
        const r = await closeTrade(String(o.tradeId));
        // NO ledger row here. Writing one caused every manual close to be
        // DOUBLE-COUNTED: this row plus the broker-sync "(tx N)" row for the
        // same trade — the scoreboard read +£488 when the real net was −£7
        // (found 21 Aug 2026). syncClosedTrades is the single source of truth;
        // run it now so the card updates immediately instead of on the 60s poll.
        try { await syncClosedTrades(); } catch { /* next /api/ledger poll gets it */ }
        sendJson(res, r.ok ? 200 : 400, r);
      } catch (e) { sendJson(res, 400, { ok: false, message: (e as Error).message }); }
    });
    return;
  }
  if (req.method === 'GET' && url === '/api/account') {
    try { const { fetchAccount } = await import('./oanda'); sendJson(res, 200, await fetchAccount()); }
    catch (e) { sendJson(res, 502, { error: (e as Error).message }); }
    return;
  }
  if (req.method === 'GET' && url === '/api/version') {
    sendJson(res, 200, { version: SERVER_VERSION, commands: [...ALLOWED_CMDS] });
    return;
  }
  if (req.method === 'GET' && url === '/api/status') {
    sendJson(res, 200, {
      version: SERVER_VERSION, commands: [...ALLOWED_CMDS],
      running, lastCommand, paperOnly: true, autoscanEveryMin: AUTOSCAN_MIN,
      lastAutoscan,
      // Was `lastAutoscan ? ... : 0`, and the UI skipped rendering on 0 — so
      // before the very first scan finished (60-120s, longer if it errored)
      // the NEXT SCAN field sat on "—" forever and looked broken. Now it always
      // returns a real time, anchored to server start until a scan lands.
      nextAutoscan: (lastAutoscan || serverStarted) + AUTOSCAN_MIN * 60000,
      scanning: scanInFlight,
      lastAutoscanError,
      serverStarted,
    });
    return;
  }

  if (req.method === 'POST' && url === '/api/run') {
    if (running) {
      sendJson(res, 429, {
        error: `A run is already in progress (${lastCommand}). Wait for it to finish.`,
        busy: true, retryAfterMs: 3000, lastCommand,
      });
      return;
    }
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 10000) req.destroy(); });
    req.on('end', async () => {
      try {
        const { cmd, flags, confirm } = JSON.parse(body || '{}') as { cmd?: string; flags?: Record<string, string>; confirm?: string };
        if (!cmd || !ALLOWED_CMDS.has(cmd)) { sendJson(res, 400, { error: `cmd must be one of: ${[...ALLOWED_CMDS].join(', ')}` }); return; }
        // memory:reset archives first, but it still clears the live scoreboard —
        // a destructive op needs the same explicit consent as placing an order.
        if (cmd === 'memory:reset' && confirm !== 'YES') {
          sendJson(res, 400, { error: 'memory:reset requires confirm:"YES" — it clears the live record (archived first, brain preserved).' }); return;
        }
        running = true; lastCommand = cmd;
        const result = await runBot(cmd, flags ?? {});
        running = false;
        sendJson(res, 200, result);
      } catch (e) {
        running = false;
        sendJson(res, 400, { error: (e as Error).message });
      }
    });
    return;
  }
  // ── HUNT ────────────────────────────────────────────────────────────────
  // Runs IN-PROCESS rather than via spawn: a 1000-step hunt takes minutes and
  // must survive the HTTP request that started it. Start returns a job id
  // immediately; the UI polls /api/hunt/status.
  if (req.method === 'POST' && url === '/api/hunt/start') {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 10000) req.destroy(); });
    req.on('end', async () => {
      try {
        const { market, steps } = JSON.parse(body || '{}') as { market?: string; steps?: number };
        const H = await import('./hunt');
        if (!market || !H.UNIVERSE[market]) {
          sendJson(res, 400, { error: `market must be one of: ${Object.keys(H.UNIVERSE).join(', ')}` });
          return;
        }
        const live = H.listJobs().find((j) => j.running);
        if (live) { sendJson(res, 429, { error: `hunt already running on ${live.market} (${live.done}/${live.requested})`, job: live }); return; }
        // 24 Aug: manual hunts share this process with the console — cap at 1,000.
        const requested = Number(steps) || 100;
        const capped = Math.min(requested, 1000);
        const job = H.startHunt(market, capped);
        sendJson(res, 200, { job, space: H.buildSpace().length });
      } catch (e) { sendJson(res, 400, { error: (e as Error).message }); }
    });
    return;
  }
  if (req.method === 'GET' && url.startsWith('/api/hunt/status')) {
    const q = new URL(url, 'http://x').searchParams;
    const H = await import('./hunt');
    const id = q.get('id');
    const market = q.get('market') ?? 'EURUSD';
    const job = id ? H.getJob(id) : H.listJobs()[0];
    sendJson(res, 200, {
      job: job ?? null,
      state: H.huntState(market),
      space: H.buildSpace().length,
      report: H.renderHunt(market, job),
    });
    return;
  }
  // stop/reset take tiny JSON bodies, but they still get the same armour as
  // every other POST route: a body cap (an uncapped `body += d` accumulates
  // whatever a client streams at it) and a try/catch around JSON.parse — a
  // bare parse throwing inside an async 'end' handler is an unhandled
  // rejection, which kills the whole server, scans, auto-execute and all.
  if (req.method === 'POST' && url === '/api/hunt/stop') {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 4000) req.destroy(); });
    req.on('end', async () => {
      try {
        const { id } = JSON.parse(body || '{}') as { id?: string };
        const H = await import('./hunt');
        const target = id ? id : H.listJobs().find((j) => j.running)?.id;
        sendJson(res, 200, { stopped: target ? H.stopJob(target) : false, id: target ?? null });
      } catch (e) { sendJson(res, 400, { error: (e as Error).message }); }
    });
    return;
  }
  if (req.method === 'POST' && url === '/api/hunt/reset') {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 4000) req.destroy(); });
    req.on('end', async () => {
      try {
        const { market } = JSON.parse(body || '{}') as { market?: string };
        const H = await import('./hunt');
        if (!market || !H.UNIVERSE[market]) { sendJson(res, 400, { error: 'unknown market' }); return; }
        H.resetHunt(market);
        sendJson(res, 200, { reset: market });
      } catch (e) { sendJson(res, 400, { error: (e as Error).message }); }
    });
    return;
  }

  // ── AUTO-EXECUTE ────────────────────────────────────────────────────────
  if (req.method === 'GET' && url === '/api/auto') {
    const AT = await import('./autotrade');
    const s = AT.load();
    sendJson(res, 200, {
      state: s, report: AT.render(s),
      limits: {
        riskPerTrade: AT.RISK_PER_TRADE, maxPositions: AT.MAX_POSITIONS,
        drawdownHalt: AT.DRAWDOWN_HALT, maxTradesPerDay: AT.MAX_TRADES_PER_DAY,
      },
    });
    return;
  }
  if (req.method === 'POST' && url === '/api/auto') {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 4000) req.destroy(); });
    req.on('end', async () => {
      try {
        const { action, hours, confirm } = JSON.parse(body || '{}') as { action?: string; hours?: number };
        const AT = await import('./autotrade');
        if (action === 'arm')       { sendJson(res, 200, await AT.arm(Number(hours) || AT.DEFAULT_HOURS)); return; }
        if (action === 'disarm')    { sendJson(res, 200, { ok: true, message: 'Auto-execute off.', state: AT.disarm() }); return; }
        if (action === 'resetHalt') {
          // 24 Aug audit: breaker was clearable with one unauthenticated call.
          if (confirm !== 'RESET-HALT') { sendJson(res, 400, { ok: false, message: 'resetHalt requires confirm:"RESET-HALT" — the breaker exists so a bleeding account stays stopped.' }); return; }
        }
        if (action === 'resetHalt') { sendJson(res, 200, { ok: true, message: 'Halt cleared. Still disarmed — arm it again when you want it running.', state: AT.resetHalt() }); return; }
        sendJson(res, 400, { error: 'action must be arm, disarm or resetHalt' });
      } catch (e) { sendJson(res, 400, { error: (e as Error).message }); }
    });
    return;
  }

  res.writeHead(404); res.end('not found');
});

// ---------------------------------------------------------------------------
// Built-in auto-scan. Runs every AUTOSCAN_MIN minutes for as long as this
// server is open — no external scheduler, no Windows Task Scheduler needed.
// It only SCANS and writes data/autoscan.json. It never places an order.
// ---------------------------------------------------------------------------
const AUTOSCAN_MIN = 15;
let lastAutoscan = 0;
let autoscanTimer: NodeJS.Timeout | null = null;

async function autoscanTick(): Promise<void> {
  if (running) return;                       // don't collide with a manual run
  running = true; scanInFlight = true; lastCommand = 'autoscan(auto)';
  try {
    const r = await runBot('setups', {});
    void runBot('strategies', {});
    // Resolve blocked-setup shadows against what price actually did, and update
    // the gate scorecard. Fire-and-forget: scoring must never delay a scan.
    void (async () => {
      try { const { resolveShadows } = await import('./shadowresolver'); await resolveShadows(); }
      catch { /* scorecard is best-effort */ }
    })();
    lastAutoscan = Date.now();
    lastAutoscanError = null;
    const m = /(\d+) combinations · (\d+) signalling right now · (\d+) pass/.exec(r.output);
    console.log(`[auto-scan ${new Date().toISOString().slice(11, 19)}] ${m ? `${m[1]} combos · ${m[2]} signalling · ${m[3]} eligible` : 'done'}`);

    // ── auto-execute ──────────────────────────────────────────────────────
    // Only does anything if explicitly armed. Every limit lives in autotrade.ts.
    // Deliberately runs AFTER the scan so it acts on this cycle's rows.
    try {
      const AT = await import('./autotrade');
      /**
       * PROTECTION RUNS WHETHER OR NOT THE BOT IS ARMED — 21 Aug 2026 (audit).
       *
       * cycle() returns immediately when disarmed, and the stop ladder plus the
       * naked-position sweep lived INSIDE it. So the moment the bot auto-
       * disarmed (L6, 24h), was manually disarmed, or ordersEnabled() failed,
       * every open position was abandoned: no trailing, no L4 stop repair, for
       * as long as it stayed open. Disarming must stop NEW risk, never orphan
       * risk already on the book.
       */
      try {
        const moved = await AT.trailStops();
        for (const m of moved) console.log(`[protect] ${m}`);
      } catch (e) {
        console.log(`[protect] stop maintenance failed: ${(e as Error).message}`);
      }
      if (AT.load().armed) {
        await runBot('autoscan', {});                       // refresh data/autoscan.json (powers the Markets tab)
        // A corrupt/half-written autoscan.json used to throw here, outside the
        // inner try, so the whole cycle died: bot showed ARMED, never traded,
        // and logged nothing to autotrade-log.jsonl. Degrade to the setups
        // sweep instead of going silently dead.
        let rows: Array<Record<string, unknown>> = [];
        try {
          const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'autoscan.json'), 'utf8')) as { rows?: unknown[] };
          rows = (raw.rows ?? []) as Array<Record<string, unknown>>;
        } catch (e) {
          console.log(`[auto-execute] autoscan.json unreadable (${(e as Error).message}); relying on the setups sweep`);
        }

        /**
         * FEED THE EXECUTOR THE FULL SWEEP, NOT JUST THE HYDRA PRIMARY.
         *
         * autoscan evaluates ONE strategy per market (the hydra pick, `fvg`
         * everywhere), so cycle() only ever saw fvg rows — 45 of them, all
         * fire:false — while the setups sweep had three eligible 2:1 trades on
         * the board across other strategies. Auto-execute was structurally
         * blind to 962 of the 975 combinations the bot scans. That is why it
         * "wasn't executing trades".
         *
         * The setups scan runs here too, and its ELIGIBLE rows are appended in
         * the shape cycle() consumes. Nothing about the limits changes: every
         * candidate still passes the RR floor, 1% sizing, news blackout, dollar
         * bias, re-entry cooldown, spread minimum and position caps inside
         * cycle(). This widens what the executor can SEE, never what it may do.
         */
        try {
          await runBot('setups', {});                       // refresh data/setups.json
          const { eligibleAsScanRows } = await import('./setupfinder');
          const scan = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'setups.json'), 'utf8'));
          const extra = eligibleAsScanRows(scan);
          /**
           * NO SUPPRESSION — audit fix, 21 Aug 2026. This used to skip any
           * setup whose market already had a firing autoscan row, which meant
           * an fvg row (hydraOosR -0.0252, confluence 0, no RR pre-check)
           * silently beat a measured 2:1 setup with a positive edge. The
           * dedupe was also unnecessary: cycle() sorts candidates by
           * hydraOosR and its own heldInstruments set stops a second position
           * on the same instrument. Append everything and let the executor's
           * ranking decide.
           */
          for (const e of extra) rows.push(e);
          if (extra.length) console.log(`[auto-execute] full sweep contributed ${extra.length} eligible setup(s)`);
        } catch (e) {
          console.log(`[auto-execute] setups sweep unavailable, falling back to autoscan rows: ${(e as Error).message}`);
        }

        await AT.cycle(rows as never);
      }
    } catch (e) {
      console.log(`[auto-execute] cycle failed, nothing placed: ${(e as Error).message}`);
    }
  } catch (e) {
    // A failed scan used to leave lastAutoscan at 0 forever, which froze the
    // countdown and gave no clue why. Now the failure is recorded and shown.
    lastAutoscanError = (e as Error).message;
    lastAutoscan = Date.now();
    console.log(`[auto-scan] failed: ${lastAutoscanError}`);
  } finally { running = false; scanInFlight = false; }
}

server.listen(PORT, process.env.HOST || '127.0.0.1', () => {
  console.log('==============================================================');
  console.log(' MERIDIAN FX — paper bot UI server');
  console.log(` Build: ${SERVER_VERSION}`);
  console.log(` Open:  http://localhost:${PORT}`);
  console.log(' Mode:  PAPER ONLY — whitelist: scan, replay:raw, replay:memory, memory:reset');
  console.log(` Auto:  scanning all 7 markets every ${AUTOSCAN_MIN} min while this window is open`);
  console.log(' Stop:  Ctrl+C (or close this window)');
  void autoscanTick();
  autoscanTimer = setInterval(() => { void autoscanTick(); }, AUTOSCAN_MIN * 60000);
  console.log('==============================================================');
});
