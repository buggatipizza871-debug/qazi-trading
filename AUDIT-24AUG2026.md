# Meridian FX — 8-agent stress audit, 24 Aug 2026

8 parallel agents attacked the codebase (hunt engine, strategies/backtester,
server/API, broker/risk, scanners, memory/learning, console UI, ops/deploy).
This file records what was **fixed and deployed tonight** and what remains
**open**, ranked. The open items are real — do not lose them.

## Fixed & deployed tonight (verified live)

| # | Fix | Where |
|---|---|---|
| 1 | **Meltdown root cause**: `meridian-hunter` was a one-shot script relaunched by pm2 every 5s forever (and its scan duplicates what the UI server already runs every 15 min). Process deleted. | ecosystem.config.js |
| 2 | Memory guards: `max_memory_restart` + node heap caps + `min_uptime` + exponential backoff on both remaining processes. OOM now recycles one process instead of freezing the box. | ecosystem.config.js |
| 3 | **Bad-tick sanitizer** on all Yahoo candles: non-finite/incoherent OHLC, dead weekend bars, duplicate timestamps, one-bar spikes >6% that revert <3% — all dropped, with a counted log line. (Research side had independently found 94 corrupt daily bars; one fake tick = one fake breakout.) | market.ts/js |
| 4 | **Order idempotency**: deterministic OANDA `clientExtensions.id` per (instrument, side, units, minute) — double-clicks/retries now reject instead of double-filling (the 20 Aug duplicate EURUSD fill). | broker.ts/js |
| 5 | **`positionFill: REDUCE_FIRST`** — opposing long+short EURUSD positions (21 Aug) can no longer stack; an opposite order reduces first. | broker.ts/js |
| 6 | **Confluence ≥ 2 gate on auto-execute** — confluence-1 signals (WTI ema_cross, US30 keltner, both losers) no longer trade. | autotrade.ts/js |
| 7 | **Drawdown-breaker reset now requires `confirm:"RESET-HALT"`** — was clearable with one unauthenticated call. Verified: refuses without, works with. | server.ts/js |
| 8 | **XSS closed** in the auto-hunt feed (learnings lines were innerHTML'd raw next to a live order API). | FX-Bot-Console.html |
| 9 | Console polling in-flight guard + pause when tab hidden; manual-trade button no longer sticks after network errors (and warns the order may have reached the broker); iOS select `change` listener. | FX-Bot-Console.html |
| 10 | **Search space widened ~9×**: 3,640 → **33,413 candidates per market** (~500k total). Dedupe fingerprints carry over — nothing already tried is retried. | optimizer.ts/js |
| 11 | Huntloop cycle floor raised to half a cycle (no more back-to-back cycles when overrunning); heartbeat unchanged. | huntloop.js |
| 12 | `update-server.bat` now builds TypeScript before shipping (stale-dist bug) and duplicate copy line removed. | update-server.bat |
| 13 | Server resized $6 → **$12/mo, 2GB RAM** (storage kept at 25GB = downscalable anytime), 2GB swap retained. | DigitalOcean |

## Open findings — ranked, not yet fixed

### High (distort results or money-path behaviour)

1. **Hunt statistics are weaker than they look** (hunt.ts):
   - The rising promotion bar divides by pooled cross-market trades, so pooling *lowers* the bar as the search widens — the deflation is largely decorative; and the gate-2 slice that selected a candidate is included in the gate-3 statistic.
   - Cross-market breadth needs only 4-of-14 positive, but the 14 markets are ~3 independent bets (USD pairs + index cluster), so noise passes.
   - Champion comparison mixes timeframes: one lucky 1d champion blocks all intraday candidates for that market.
   - **Meaning: treat any PROMOTION as a lead, not a validated edge, until these gates are rebuilt.**
2. **Two processes can hunt the same market simultaneously** (UI + huntloop) — per-market one-hunt lock exists only in-process; both walk the same candidate order and can duplicate work / undercount `oosTests` on merge (counter merge uses max, not sum). Needs a lockfile.
3. **hunt-state/hydra writes are not atomic** — a crash mid-`writeFileSync` can wipe every market's `seen` history (loadState silently returns `{}` on parse error). Needs tmp+rename.
4. **No auth on any endpoint** — anyone on the tailnet (currently: the friend) can place manual trades, close positions, wipe memory. A shared bearer token from .env is the fix; PIN idea already discussed with Qasim.
5. **Zero spread cost for ~half the universe** in replay (CL, BZ, SI, ^DJI, ^NDX, USDCAD, USDCHF, NZDUSD missing from the SPREAD map → cost 0) — hunts on those markets are frictionless fantasy. Add per-symbol defaults.
6. **Adaptive filter counts scale-in legs as independent lessons** (3 legs of one trade = "3 losses" → veto), REFUSED risk-rejections pollute the veto/probe state (CL=F ema_cross SHORT is sitting in permanent-probe right now), and one lucky dollar-win reopens a bad bucket. Needs group-dedupe + R-based scoring.
7. **`optimise()` (the Optimiser tab's engine) selects params purely in-sample** — its SUCCESS verdicts are not evidence. Route through the hunt's holdout or label as exploratory.

### Medium

8. `asia_sweep` session windows hardcode broker GMT+2 — off by an hour ~7 months/year (the DST class of bug, reintroduced). 
9. asia_sweep's own stop/target are computed then overwritten by generic ATR brackets — backtest measures a different strategy than the reason string claims.
10. Holdout slices restart indicator warmup (ATR null for 14 bars, SMA200 dead for 200) — understates OOS trades.
11. Manual trades and bot trades are learned from identically — a human tilt session teaches the bot false lessons. Tag and separate.
12. Broker-side closes reconcile into the ledger, but OPEN rows never get settled/linked — currently 6 stale OPEN rows, 2 from the (now-fixed) double-click.
13. Units floor rounds indices to whole units (US30 1.23 → 1 = 19% under-risk); no minimum-risk floor lets 1-unit strays through.
14. In-memory candle caches (hunt + huntloop) have no TTL/eviction — the huntloop process ages its data until restart; `max_memory_restart` now bounds the damage but doesn't fix staleness.
15. No log rotation (`pm2 install pm2-logrotate`), learnings.md/ledger grow forever; fine for months, not years.

### Housekeeping

16. DEPLOY.md still says Hetzner in places; says two processes (now two again, but different two). Rewrite when things settle.
17. `meridian_key` private key lives inside the project folder that gets scp'd to the server; move it out of the tree.
18. `.gitignore` ignores `dist/` while pm2 runs only `dist/` — a git-clone deploy would ship no runnable code.

## Standing caveat (unchanged by any of this)

The hunt searches variations of 12 indicator strategies with ~730k prior
simulated trades of negative evidence. The gates exist to say "no" almost
always. 0 promotions is the system working. A promotion is a *lead* for the
preregistered research process (trading/research/), not a green light.
