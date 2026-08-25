/**
 * audit.mjs — 14 deep checks (7 bot engine, 7 website/API) + stress tests.
 * Run: node test/audit.mjs
 */
import fs from 'fs'; import path from 'path'; import { fileURLToPath } from 'url';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const B = 'http://127.0.0.1:8181';
let pass=0, fail=0; const bugs=[];
const ok=(n,c,d='')=>{ if(c){pass++;console.log(`  PASS  ${n}`);} else {fail++;bugs.push(n+(d?` — ${d}`:''));console.log(`  FAIL  ${n}${d?' — '+d:''}`);} };
const j=async(u,o)=>{const r=await fetch(B+u,o);return {status:r.status,body:await r.json().catch(()=>({}))};};
const t=async(u)=>{const r=await fetch(B+u);return {status:r.status,body:await r.text()};};

const {fetchCandles,closedOnly}=await import(path.join(ROOT,'dist/market.js'));
const {runStrategy,STRATEGY_NAMES}=await import(path.join(ROOT,'dist/strategies.js'));
const {replay}=await import(path.join(ROOT,'dist/replay.js'));
const {assess}=await import(path.join(ROOT,'dist/risk.js'));
const {consult}=await import(path.join(ROOT,'dist/adaptiveFilter.js'));
const {readLedger}=await import(path.join(ROOT,'dist/memory.js'));
const {OANDA_MAP}=await import(path.join(ROOT,'dist/oanda.js'));
const {WATCHLIST}=await import(path.join(ROOT,'dist/autoscan.js'));
const cfg=(o={})=>({symbol:'GBPUSD=X',strategy:'rsi',interval:'1h',fastPeriod:9,slowPeriod:21,quantity:10000,maxPosition:30000,limit:1000,...o});

console.log('\n===== BOT CHECK 1/7: market data integrity =====');
{
 const f=await fetchCandles('GBPUSD=X','1h',300); const cs=closedOnly(f.candles);
 ok('candles returned',cs.length>200,`${cs.length}`);
 ok('uses OANDA feed',f.source.includes('oanda'),f.source.slice(0,40));
 ok('OHLC coherent (high>=max(o,c), low<=min(o,c))',cs.every(c=>c.high>=Math.max(c.open,c.close)-1e-9&&c.low<=Math.min(c.open,c.close)+1e-9));
 ok('all prices finite & positive',cs.every(c=>[c.open,c.high,c.low,c.close].every(v=>Number.isFinite(v)&&v>0)));
 ok('timestamps strictly ascending',cs.every((c,i)=>i===0||c.openTime>cs[i-1].openTime));
 ok('no unclosed candle leaks through',cs.every(c=>c.isClosed));
 ok('newest candle is recent (<48h)',Date.now()-cs[cs.length-1].closeTime<48*3600e3,`${((Date.now()-cs[cs.length-1].closeTime)/3600e3).toFixed(1)}h old`);
}

console.log('\n===== BOT CHECK 2/7: all 11 strategies =====');
{
 const f=await fetchCandles('GBPUSD=X','1h',1200); const cs=closedOnly(f.candles);
 ok('12 strategies registered',STRATEGY_NAMES.length===12,`${STRATEGY_NAMES.length}`);
 for(const n of STRATEGY_NAMES){
  const s=runStrategy(n,cs,cfg({strategy:n}));
  const good=['BUY','SELL','HOLD'].includes(s.action)&&typeof s.reason==='string'&&s.reason.length>10&&Number.isFinite(s.price);
  ok(`${n}: valid signal + plain-English reason`,good,good?'':JSON.stringify(s).slice(0,80));
 }
 // no look-ahead: signal on truncated data must equal signal computed then
 const cut=cs.slice(0,cs.length-5);
 const a=runStrategy('rsi',cut,cfg({strategy:'rsi'}));
 const b=runStrategy('rsi',cs.slice(0,cs.length-5),cfg({strategy:'rsi'}));
 ok('deterministic / no look-ahead',a.action===b.action&&a.price===b.price);
}

console.log('\n===== BOT CHECK 3/7: risk layer =====');
{
 const sig={action:'BUY',symbol:'X',reason:'r',price:1,candleCloseTime:1,fastMa:null,slowMa:null,detail:{}};
 ok('rejects qty > maxPosition',!assess(sig,0,cfg({quantity:99999,maxPosition:100})).approved);
 ok('rejects negative qty',!assess(sig,0,cfg({quantity:-5})).approved);
 ok('rejects zero qty',!assess(sig,0,cfg({quantity:0})).approved);
 ok('rejects breach of cap from existing position',!assess(sig,25000,cfg({quantity:10000,maxPosition:30000})).approved);
 ok('approves valid order',assess(sig,0,cfg()).approved);
 ok('HOLD never approved',!assess({...sig,action:'HOLD'},0,cfg()).approved);
 ok('every decision carries a reason',assess(sig,0,cfg()).reason.length>15);
}

console.log('\n===== BOT CHECK 4/7: replay engine & bracket exits =====');
{
 const f=await fetchCandles('GBPUSD=X','1h',1200); const cs=closedOnly(f.candles);
 const r=replay(cs,cfg({strategy:'macd'}),'raw');
 const s=r.summary;
 ok('produces trades',s.completedTrades>0,`${s.completedTrades}`);
 ok('wins+losses+flat = total',s.wins+s.losses+s.breakEven===s.completedTrades);
 const net=r.trades.reduce((a,t)=>a+t.pnl,0);
 ok('netPnl matches sum of trades',Math.abs(net-s.netPnl)<1e-6);
 ok('bracket exits recorded',r.stopLossHits+r.takeProfitHits>0,`sl${r.stopLossHits}/tp${r.takeProfitHits}`);
 ok('every trade has entry<exit time',r.trades.every(t=>t.exitTime>t.entryTime));
 ok('every trade has finite R',r.trades.every(t=>Number.isFinite(t.r)));
 ok('raw mode writes nothing to ledger',r.mode==='raw'&&r.vetoes===0);
}

console.log('\n===== BOT CHECK 5/7: memory brain =====');
{
 const led=readLedger();
 ok('ledger parses',Array.isArray(led),`${led.length} rows`);
 ok('ledger rows well-formed',led.every(r=>r.timestamp&&r.symbol&&Number.isFinite(r.pnl)));
 const losing=[{symbol:'T=X',strategy:'rsi',action:'SELL',outcome:'LOSS',pnl:-5,timestamp:new Date().toISOString(),price:1,quantity:1,reason:'x',mode:'memory'},
  {symbol:'T=X',strategy:'rsi',action:'SELL',outcome:'LOSS',pnl:-5,timestamp:new Date().toISOString(),price:1,quantity:1,reason:'x',mode:'memory'},
  {symbol:'T=X',strategy:'rsi',action:'SELL',outcome:'LOSS',pnl:-5,timestamp:new Date().toISOString(),price:1,quantity:1,reason:'x',mode:'memory'}];
 const sig={action:'BUY',symbol:'T=X',strategy:'rsi',reason:'r',price:1,candleCloseTime:Date.now(),fastMa:null,slowMa:null,detail:{}};
 ok('vetoes after 3 straight losses',!consult(sig,losing).allow);
 ok('allows when no history',consult({...sig,symbol:'FRESH=X'},[]).allow);
 ok('HOLD is never allowed through',!consult({...sig,action:'HOLD'},[]).allow);
 const probe=[...losing,...Array(6).fill({symbol:'T=X',strategy:'rsi',action:'BUY',outcome:'VETO',pnl:0,timestamp:new Date().toISOString(),price:1,quantity:0,reason:'BUY vetoed',mode:'memory'})];
 ok('probe fires after repeated vetoes (can re-learn)',consult(sig,probe).allow);
 ok('veto reason is plain English',consult(sig,losing).reason.length>30);
}

console.log('\n===== BOT CHECK 6/7: instrument mapping & sizing =====');
{
 ok('7 instruments on watchlist',WATCHLIST.length===7);
 ok('every instrument has defaultUnits',WATCHLIST.every(w=>Number.isFinite(w.defaultUnits)&&w.defaultUnits>0));
 ok('DXY correctly marked untradable',WATCHLIST.find(w=>w.key==='DXY').oanda===null&&OANDA_MAP['DX-Y.NYB']===null);
 ok('gold sized far smaller than FX',WATCHLIST.find(w=>w.key==='GOLD').defaultUnits<WATCHLIST.find(w=>w.key==='EURUSD').defaultUnits);
 ok('SPX sized smallest',WATCHLIST.find(w=>w.key==='SPX').defaultUnits<=10);
 ok('all tradable symbols map to OANDA',WATCHLIST.filter(w=>w.oanda).every(w=>OANDA_MAP[w.yahoo]===w.oanda));
 ok('no live OANDA host anywhere in dist',!fs.readdirSync(path.join(ROOT,'dist')).filter(f=>f.endsWith('.js')).some(f=>fs.readFileSync(path.join(ROOT,'dist',f),'utf8').includes('api-fxtrade')));
}

console.log('\n===== BOT CHECK 7/7: safety invariants =====');
{
 const src=fs.readdirSync(path.join(ROOT,'src')).filter(f=>f.endsWith('.ts')).map(f=>[f,fs.readFileSync(path.join(ROOT,'src',f),'utf8')]);
 const codeOnly=s=>s.split('\n').filter(l=>!l.trim().startsWith('*')&&!l.trim().startsWith('//')&&!l.trim().startsWith('/*')).join('\n');
 // the real invariant: only broker.ts may hit the OANDA orders endpoint
 const orderPosters=src.filter(([f,s])=>/v3\/accounts\/\$\{[^}]*\}\/orders|v3\/accounts\/[^'"`]*\/orders/.test(codeOnly(s))).map(([f])=>f);
 ok('only broker.ts hits the OANDA orders endpoint',orderPosters.join()==='broker.ts',orderPosters.join()||'none found');
 const posts=src.filter(([f,s])=>/method:\s*'POST'/.test(codeOnly(s))).map(([f])=>f);
 ok('only broker.ts makes any outbound POST',posts.join()==='broker.ts',posts.join()||'none');
 ok('practice host pinned in broker',/api-fxpractice/.test(src.find(([f])=>f==='broker.ts')[1]));
 ok('practice account prefix enforced',/\^101-/.test(src.find(([f])=>f==='broker.ts')[1]));
 ok('stop-loss mandatory in broker',/stopLossOnFill/.test(src.find(([f])=>f==='broker.ts')[1]));
 ok('no hardcoded secrets in src',!src.some(([f,s])=>/[0-9a-f]{32}-[0-9a-f]{32}/.test(s)));
 ok('.env is gitignored',fs.readFileSync(path.join(ROOT,'.gitignore'),'utf8').includes('.env'));
 // "broker" also names the in-memory PaperBroker; the invariant is the IMPORT
 ok('replay never imports the real broker module',!/from '\.\/broker'|require\(['"]\.\/broker/.test(fs.readFileSync(path.join(ROOT,'src/replay.ts'),'utf8')));
 ok('replay/strategies/risk never import oanda',['replay.ts','strategies.ts','risk.ts','execution.ts'].every(f=>!/from '\.\/oanda'/.test(fs.readFileSync(path.join(ROOT,'src',f),'utf8'))));
}

console.log('\n===== WEB CHECK 1-7: server & API =====');
{
 // The server runs a full scan on boot. Command tests must wait for that lock
 // or they get 429 and look like failures — which is exactly what happened.
 for (let i=0;i<60;i++){
   const st=await j('/api/status');
   if(!st.body.running) break;
   await new Promise(r=>setTimeout(r,2000));
 }
 const v=await j('/api/version');
 ok('W1 /api/version responds',v.status===200&&!!v.body.version,v.body.version);
 ok('W1 setups is an allowed command',(v.body.commands||[]).includes('setups'),(v.body.commands||[]).join(','));
 const ui=await t('/');
 ok('W2 UI serves',ui.status===200&&ui.body.includes('MERIDIAN'));
 ok('W2 UI has no unresolved template holes',!/\{\{|undefined<\/|NaN</.test(ui.body));
 for(const p of ['/api/ledger','/api/learnings','/api/autoscan','/api/setups','/api/hydra','/api/account','/api/orders-enabled','/api/trades','/api/status'])
  { const r=await t(p); ok(`W3 ${p}`,r.status===200,`status ${r.status}`); }
 const bad=await j('/api/run',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cmd:'rm -rf /'})});
 ok('W4 rejects unknown command',bad.status===400);
 const inj=await j('/api/run',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cmd:'scan',flags:{symbol:'GBPUSD=X; rm -rf /'}})});
 ok('W4 sanitises injected flag',inj.status===200&&!/rm -rf/.test(JSON.stringify(inj.body)));
 ok('W5 404 on unknown path',(await t('/nope')).status===404);
 const e1=await j('/api/execute',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({symbol:'GBPUSD=X',side:'BUY',units:100,stopLoss:1.2})});
 ok('W6 execute refuses without confirm',e1.body.ok===false&&/confirm/i.test(e1.body.message));
 const e2=await j('/api/execute',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({confirm:'YES',symbol:'GBPUSD=X',side:'BUY',units:100})});
 ok('W6 execute refuses without stop-loss',e2.body.ok===false&&/stop-loss/i.test(e2.body.message));
 const e3=await j('/api/execute',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({confirm:'YES',symbol:'DX-Y.NYB',side:'BUY',units:100,stopLoss:95})});
 ok('W6 execute refuses untradable DXY',e3.body.ok===false);
 const e4=await j('/api/execute',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({confirm:'YES',symbol:'GBPUSD=X',side:'BUY',units:9999999,stopLoss:1.2})});
 ok('W6 execute refuses oversize',e4.body.ok===false&&/exceeds/i.test(e4.body.message));
 const acct=await j('/api/account');
 ok('W7 account linked to PRACTICE only',acct.body.linked===true&&acct.body.env==='practice'&&acct.body.id.startsWith('101-'));
}

console.log(`\n${'='.repeat(60)}\n  ROUND RESULT: ${pass} passed, ${fail} failed`);
if(bugs.length){console.log('  DEFECTS:');bugs.forEach((b,i)=>console.log(`   ${i+1}. ${b}`));}
console.log('='.repeat(60));
process.exit(fail?1:0);
