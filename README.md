# paper-bot

ICT/FVG forex paper-trading bot connected to OANDA's practice API.

Scans multiple forex pairs for ICT Smart Money Concept setups (FVG, Asia sweeps, killzone confluences), simulates order execution at OANDA demo prices, tracks a live P&L ledger, and serves a local dashboard. **No real money is ever moved.**

---

## Stack

| Layer | Technology |
|---|---|
| Language | TypeScript 5 (compiled to CommonJS via `tsc`) |
| Runtime | Node.js ≥ 18 |
| Broker API | OANDA v3 REST (practice environment) |
| Process manager | PM2 (`ecosystem.config.js`) |
| Dashboard | HTTP server (`src/server.ts`) served on localhost |

---

## Project structure

```
src/
  bot.ts           — main loop: scan → signal → risk → execute
  oanda.ts         — OANDA REST client (reads creds from env)
  broker.ts        — order routing & position management
  market.ts        — candle fetching & caching
  strategies.ts    — strategy registry
  strategy.ts      — base strategy types
  setupfinder.ts   — ICT setup detection (FVG, sweeps, killzones)
  risk.ts          — position sizing & max-loss guards
  execution.ts     — trade lifecycle
  memory.ts        — learning / performance memory
  learner.ts       — adaptive parameter tuning
  adaptiveFilter.ts— regime filter
  newsguard.ts     — news-event blackout
  server.ts        — local web dashboard
  report.ts        — trade reporting
  stratreport.ts   — per-strategy reporting
  autoscan.ts      — scheduled scan runner
  autotrade.ts     — automated trade execution
  optimizer.ts     — parameter optimisation
  replay.ts        — candle replay / simulation
  stepper.ts       — step-through backtester
  shadowresolver.ts— shadow position reconciliation
  dollarbias.ts    — DXY bias filter
  hunt.ts          — setup hunting across pairs
  types.ts         — shared type definitions
  index.ts         — CLI entry point
```

---

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

Open `.env` and fill in:

| Variable | Description |
|---|---|
| `OANDA_ENV` | `practice` or `live` |
| `OANDA_API_TOKEN` | Your OANDA API token |
| `OANDA_ACCOUNT_ID` | Your OANDA account ID |
| `OANDA_ALLOW_DEMO_ORDERS` | `true` to place demo orders, `false` for signal-only |
| `SIZING_MODE` | `fixed` or `risk_pct` |
| `ACCOUNT_NOTIONAL_TARGET` | Account size used for risk-pct sizing |
| `MAX_UNITS_PER_ORDER` | Hard cap on units per order |
| `MAX_NOTIONAL_MULTIPLE` | Max notional as multiple of balance |
| `CONFLUENCE_MIN` | Minimum confluence score to trade (0–100) |

### 3. Build

```bash
npm run build
```

---

## Running

| Command | What it does |
|---|---|
| `npm run scan` | One-shot scan across all pairs for setups |
| `npm run autoscan` | Continuous scheduled scan loop |
| `npm run ui` | Start local dashboard at http://localhost:3000 |
| `npm run replay:raw` | Replay candles without memory |
| `npm run replay:memory` | Replay candles with adaptive memory |
| `npm run optimize` | Run parameter optimisation pass |

Via PM2 (keeps bot alive):
```bash
pm2 start ecosystem.config.js
pm2 logs paper-trading-bot
```

---

## Current state

**Working (as of Aug 2026):** signal detection, OANDA candle fetching, paper order placement, P&L ledger, live dashboard, backtesting engine (`mechanism_backtest.py`), walk-forward validation.

Strategy backtests across 14 markets × 12 strategies × 5 timeframes have been completed — see `FULL MATRIX — 12 Strategies x 5 TFs x 14 Markets (22 Aug 2026).md` in the parent `trading/` folder.

**Not implemented:** live (real-money) execution is intentionally blocked by `OANDA_ALLOW_DEMO_ORDERS` guard.

---

## Data

`data/` is gitignored. It contains:
- `candle-cache/` — 169 MB of OANDA OHLCV candles (auto-refetched if missing)
- `autotrade-log.jsonl` — live trade journal
- `ledger.csv` — P&L ledger
- `hydra.json` — strategy memory state
- `archive/` — pre-reset snapshots

---

## Notes

- `meridian_key` / `meridian_key.pub` are SSH keys for the Meridian VPS deployment — gitignored, never commit them.
- Diagnostic scripts (`chk*.js`, `diag.js`, etc.) in the root read `.env` at runtime; no hardcoded credentials.
- `ICT-Bot-PC-Transfer/bot/config.json` (sibling folder, outside this repo) contains a hardcoded OANDA API key — consider rotating that key and moving to env vars.
