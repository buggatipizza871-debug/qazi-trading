/**
 * bot.ts
 * Orchestration. Wires market -> strategy -> risk -> paper execution.
 *
 * Two entry points:
 *   runScan   — one scan cycle on the latest real candles.
 *   runReplay — raw replay over the lookback window of real candles.
 *
 * The bot holds no state between processes. There is no ledger file, no
 * learnings file, and no cache. Every run starts from a flat position.
 */

import { BotConfig, DecisionRecord } from './types';
import { fetchCandles, closedOnly, MarketDataError } from './market';
import { runStrategy, StrategyName } from './strategies';
import { assess } from './risk';
import { PaperBroker } from './execution';
import { replay, ReplayResult, ReplayMode } from './replay';
import { resetMemory, LEDGER_PATH, LEARNINGS_PATH } from './memory';
import { autoscan, renderAutoscan } from './autoscan';
import { findSetups, renderSetups } from './setupfinder';
import { strategyReport } from './stratreport';
import { step, renderStep } from './stepper';
import { optimise, renderOptimise, optimiseAndAdopt, renderAdopt, hunt, renderHunt } from './optimizer';
import { renderScan, renderReplay, renderMarketError } from './report';

export async function runScan(cfg: BotConfig, userGaveStrategy = true, userGaveQty = true): Promise<number> {
  cfg = applyHydra(cfg, userGaveStrategy, userGaveQty);
  let fetched;
  try {
    fetched = await fetchCandles(cfg.symbol, cfg.interval, cfg.limit);
  } catch (err) {
    if (err instanceof MarketDataError) {
      console.log(renderMarketError(err, cfg));
      return 1;
    }
    throw err;
  }

  const candles = closedOnly(fetched.candles);
  const signal = runStrategy(cfg.strategy as StrategyName, candles, cfg);

  // A fresh process always starts flat. v1 has no memory of prior runs.
  const broker = new PaperBroker();
  const decision = assess(signal, broker.getPosition(), cfg);

  let record: DecisionRecord;
  if (decision.approved) {
    const order = broker.simulate(signal, decision);
    record = {
      timestamp: order.timestamp,
      symbol: order.symbol,
      action: order.side,
      outcome: 'ORDER',
      reason: order.reason,
      price: order.price,
      quantity: order.quantity,
      positionAfter: order.positionAfter,
    };
  } else {
    record = {
      timestamp: signal.candleCloseTime,
      symbol: signal.symbol,
      action: signal.action,
      outcome: signal.action === 'HOLD' ? 'HOLD' : 'SKIP',
      reason: signal.action === 'HOLD' ? signal.reason : `${signal.reason} ${decision.reason}`,
      price: signal.price,
      quantity: 0,
      positionAfter: broker.getPosition(),
    };
  }

  console.log(renderScan(cfg, fetched, candles, signal, decision, record));
  return 0;
}

export async function runAutoscan(cfg: BotConfig): Promise<number> {
  const rows = await autoscan(cfg);
  console.log(renderAutoscan(rows));
  return rows.some(r => r.error) ? 1 : 0;
}

export async function runSetups(cfg: BotConfig): Promise<number> {
  const s = await findSetups(cfg);
  console.log(renderSetups(s));
  return 0;
}

export async function runStrategyReport(cfg: BotConfig): Promise<number> {
  const r = await strategyReport(cfg);
  console.log(`Strategy report (${r.timeframe}, all 7 markets):`);
  console.log(`  ${'STRATEGY'.padEnd(18)}${'TRADES'.padStart(7)}${'WIN%'.padStart(7)}${'AVG R'.padStart(8)}${'NET USD'.padStart(11)}`);
  for (const x of r.rows) console.log(`  ${x.strategy.padEnd(18)}${String(x.trades).padStart(7)}${x.winPct.toFixed(0).padStart(7)}${x.avgR.toFixed(3).padStart(8)}${x.netUsd.toFixed(2).padStart(11)}`);
  return 0;
}

export async function runOptimise(cfg: BotConfig): Promise<number> {
  const o = await optimise(cfg.symbol, cfg.strategy as never, cfg.interval, cfg.limit);
  console.log(renderOptimise(o));
  return 0;
}

export async function runAdopt(cfg: BotConfig): Promise<number> {
  const a = await optimiseAndAdopt(cfg.symbol, cfg.strategy as never, cfg.interval, cfg.limit);
  console.log(renderAdopt(a));
  return a.adopted ? 0 : 1;
}

export async function runHunt(cfg: BotConfig): Promise<number> {
  const h = await hunt(cfg.symbol, cfg.interval, cfg.limit);
  console.log(renderHunt(h));
  return 0;
}

export async function runStep(cfg: BotConfig): Promise<number> {
  const r = await step(cfg.symbol, cfg.strategy as never, cfg.interval, cfg.limit);
  console.log(renderStep(r));
  return 0;
}

export function runMemoryReset(): number {
  const { ledgerRows, learningLines } = resetMemory();
  console.log(`Memory wiped. Removed ${ledgerRows} ledger row(s) and ${learningLines} learning(s).`);
  console.log(`Fresh files: ${LEDGER_PATH} and ${LEARNINGS_PATH}`);
  return 0;
}

/** Apply the validated hydra pick for this symbol when the user didn't override it. */
function applyHydra(cfg: BotConfig, userGaveStrategy: boolean, userGaveQty = false): BotConfig {
  try {
    const fs = require('fs'), path = require('path');
    const hy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'hydra.json'), 'utf8'));
    const { WATCHLIST } = require('./autoscan');
    const inst = WATCHLIST.find((w: { yahoo: string }) => w.yahoo === cfg.symbol) as { yahoo: string; key: string; defaultUnits: number } | undefined;
    const h = inst ? hy[inst.key] : null;
    const sized = inst && !userGaveQty
      ? { ...cfg, quantity: inst.defaultUnits, maxPosition: inst.defaultUnits * 3 }
      : cfg;
    if (!h) return sized;
    if (!userGaveStrategy) return { ...sized, strategy: h.strategy, sparams: h.params, interval: h.tf };
    if (h.strategy === sized.strategy) return { ...sized, sparams: h.params };
    return sized;
  } catch { /* no hydra file — carry on with defaults */ }
  return cfg;
}

export async function runReplay(cfg: BotConfig, mode: ReplayMode, userGaveStrategy = true, userGaveQty = true): Promise<number> {
  cfg = applyHydra(cfg, userGaveStrategy, userGaveQty);
  let fetched;
  try {
    fetched = await fetchCandles(cfg.symbol, cfg.interval, cfg.limit);
  } catch (err) {
    if (err instanceof MarketDataError) {
      console.log(renderMarketError(err, cfg));
      return 1;
    }
    throw err;
  }

  const candles = closedOnly(fetched.candles);
  const result: ReplayResult = replay(candles, cfg, mode);
  console.log(renderReplay(cfg, fetched, candles, result));
  return 0;
}
