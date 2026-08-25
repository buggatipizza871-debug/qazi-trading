#!/usr/bin/env node
/**
 * index.ts
 * CLI entry point.
 *
 *   npm run scan
 *   npm run replay:raw
 *
 * Optional overrides (append after `--`):
 *   --symbol=ETHUSDT --interval=15m --fast=9 --slow=21
 *   --qty=0.01 --max=0.03 --limit=1000
 *
 * Safety: this binary has no live-trading command and no --live flag. But the
 * old claim that "no broker endpoint exists anywhere in the source tree" has
 * been false since broker.ts was built: the project DOES place, modify and
 * close orders on the OANDA PRACTICE account — autotrade.ts does it on its
 * own every 15-minute cycle while armed, and manual orders come from the
 * console. Credentials are read from .env. What keeps this safe is not the
 * absence of a write path but its pinning: every broker call is hard-coded to
 * api-fxpractice.oanda.com and refuses any account that does not match the
 * ^101- practice prefix. The live host appears nowhere in this project.
 */

import { DEFAULT_CONFIG, BotConfig } from './types';
import { runScan, runReplay, runMemoryReset, runAutoscan, runSetups, runStrategyReport, runOptimise, runAdopt, runHunt, runStep } from './bot';
import { STRATEGY_NAMES } from './strategies';

function parseArgs(argv: string[]): { command: string; cfg: BotConfig; userGaveStrategy: boolean; userGaveQty: boolean; steps: number; market: string } {
  const command = argv[0] ?? '';
  const cfg: BotConfig = { ...DEFAULT_CONFIG };
  let userGaveStrategy = false; let userGaveQty = false;
  let steps = 100; let market = 'EURUSD';

  for (const arg of argv.slice(1)) {
    const m = /^--([a-zA-Z]+)=(.+)$/.exec(arg);
    if (!m) continue;
    const key = m[1]!;
    const val = m[2]!;
    switch (key) {
      case 'symbol': cfg.symbol = /[a-z^=-]/.test(val) && /=x|=f|\^|dx-y/i.test(val) ? val : val.toUpperCase(); break;
      case 'strategy': cfg.strategy = val; userGaveStrategy = true; break;
      case 'interval': cfg.interval = val; break;
      case 'fast': cfg.fastPeriod = Number(val); break;
      case 'slow': cfg.slowPeriod = Number(val); break;
      case 'qty': cfg.quantity = Number(val); userGaveQty = true; break;
      case 'max': cfg.maxPosition = Number(val); break;
      // 1000 bars is right for a single scan but starves a hunt — 1000 × 15m
      // is ten days of history, which cannot validate anything. Hunts get the
      // full pull; everything else stays capped.
      case 'limit': cfg.limit = Math.min(20000, Math.max(1, Number(val))); break;
      case 'steps': steps = Math.min(5000, Math.max(1, Number(val))); break;
      case 'market': market = val.toUpperCase(); break;
      default: break;
    }
  }
  return { command, cfg, userGaveStrategy, userGaveQty, steps, market };
}

function usage(): void {
  console.log(
    [
      'Paper trading bot — PAPER ONLY, no memory in this version.',
      '',
      'Commands:',
      '  npm run scan            One scan cycle on the latest closed candle.',
      '  npm run autoscan        Scan the whole 7-instrument watchlist, auto-pick the',
      '                          best strategy per market, check confluence + memory.',
      '  npm run replay:raw      Honest baseline replay — IGNORES memory entirely.',
      '  npm run replay:memory   Memory-enabled replay — consults ledger + learnings,',
      '                          vetoes recorded weak setups, writes both files.',
      '  npm run memory:reset    Wipe data/ledger.csv and data/learnings.md.',
      '',
      `Strategies (--strategy=...): ${STRATEGY_NAMES.join(', ')}`,
      '',
      'Overrides (append after --):',
      '  --symbol=BTCUSDT --interval=5m --fast=9 --slow=21',
      '  --qty=0.01 --max=0.03 --limit=500',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const { command, cfg, userGaveStrategy, userGaveQty, steps, market } = parseArgs(process.argv.slice(2));

  if (cfg.fastPeriod >= cfg.slowPeriod) {
    console.error(
      `Refusing to run: fast period (${cfg.fastPeriod}) must be smaller than ` +
      `slow period (${cfg.slowPeriod}), otherwise the crossover is meaningless.`,
    );
    process.exit(2);
  }

  let code = 0;
  if (!(STRATEGY_NAMES as readonly string[]).includes(cfg.strategy)) {
    console.error(`Unknown strategy '${cfg.strategy}'. Valid: ${STRATEGY_NAMES.join(', ')}`);
    process.exit(2);
  }
  switch (command) {
    case 'scan': code = await runScan(cfg, userGaveStrategy, userGaveQty); break;
    case 'autoscan': code = await runAutoscan(cfg); break;
    case 'setups': code = await runSetups(cfg); break;
    case 'strategies': code = await runStrategyReport(cfg); break;
    case 'optimize': code = await runStep(cfg); break;
    case 'optimize:full': code = await runOptimise(cfg); break;
    case 'adopt': code = await runAdopt(cfg); break;
    case 'hunt': code = await runHunt(cfg); break;
    case 'hunt:go': {
      const H = await import('./hunt');
      if (!H.UNIVERSE[market]) { console.error(`--market must be one of: ${Object.keys(H.UNIVERSE).join(', ')}`); code = 2; break; }
      const job = H.startHunt(market, steps, cfg.limit);
      console.log(`Hunting ${market}: ${steps} new variations out of ${H.buildSpace().length} possible. Ctrl-C stops it; progress is checkpointed every 25 steps.\n`);
      let shown = 0;
      while (job.running) {
        await new Promise((r) => setTimeout(r, 1000));
        if (job.done !== shown) {
          shown = job.done;
          process.stdout.write(`\r  ${job.done}/${job.requested} tested · ${job.promotions} promoted   `);
        }
      }
      console.log('\n');
      console.log(H.renderHunt(market, job));
      if (job.error) console.error(`\n${job.error}`);
      code = 0; break;
    }
    case 'hunt:warm': {
      const H = await import('./hunt');
      console.log(`Warming the candle cache: ${Object.keys(H.UNIVERSE).length} markets x ${H.TIMEFRAMES.length} timeframes,`);
      console.log(`a common ${H.WINDOW_DAYS}-day window for every one. Run this ONCE before hunting.\n`);
      const t0 = Date.now();
      const { ok, failed } = await H.warmCache();
      console.log(`\nCached ${ok} series in ${((Date.now() - t0) / 1000).toFixed(0)}s.`);
      if (failed.length) {
        console.log(`\n${failed.length} could not be fetched — the hunt will still run, it just cannot`);
        console.log(`cross-check against these:`);
        for (const f of failed) console.log(`  ${f.series}: ${f.why}`);
      }
      console.log(`\nNow run:  node dist/index.js hunt:go --market=EURUSD --steps=500`);
      code = failed.length && ok === 0 ? 1 : 0; break;
    }
    case 'hunt:report': {
      const H = await import('./hunt');
      if (!H.UNIVERSE[market]) { console.error(`--market must be one of: ${Object.keys(H.UNIVERSE).join(', ')}`); code = 2; break; }
      console.log(H.renderHunt(market));
      code = 0; break;
    }
    case 'hunt:reset': {
      const H = await import('./hunt');
      H.resetHunt(market);
      console.log(`Hunt memory for ${market} wiped. The full space is searchable again.`);
      code = 0; break;
    }
    case 'replay:raw': code = await runReplay(cfg, 'raw', userGaveStrategy, userGaveQty); break;
    case 'replay:memory': code = await runReplay(cfg, 'memory', userGaveStrategy, userGaveQty); break;
    case 'memory:reset': code = runMemoryReset(); break;
    default: usage(); code = 2; break;
  }
  process.exit(code);
}

main().catch((err) => {
  console.error('Unhandled error:', err);
  process.exit(1);
});
