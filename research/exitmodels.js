/**
 * EXIT-MODEL A/B — 19 Aug 2026.
 * Qasim's point: the engine has ONE take-profit. His actual method scales out
 * (50% at 1R -> stop to break-even -> runner), and his chart shows TP1/TP2/TP3.
 * KEY v4 admits this is unmodelled. So: same entries, same stop, same spread —
 * only the exit differs. Whatever this says, it says it on identical signals.
 */
const fs=require('fs'),path=require('path');
const ROOT=path.join(__dirname,'..');
for(const l of fs.readFileSync(path.join(ROOT,'.env'),'utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
const M=require(path.join(ROOT,'dist/market.js'));
const {runStrategy}=require(path.join(ROOT,'dist/strategies.js'));
const SPREAD={'EURUSD=X':0.000160,'GBPUSD=X':0.000190,'USDJPY=X':0.015,'AUDUSD=X':0.000130};
const SL_ATR=1.5, TP_ATR=3.0;

function atr14(cs){const o=Array(cs.length).fill(null);let a=null,s=0;
  for(let i=1;i<cs.length;i++){const tr=Math.max(cs[i].high-cs[i].low,Math.abs(cs[i].high-cs[i-1].close),Math.abs(cs[i].low-cs[i-1].close));
    if(a===null){s+=tr;if(i===14)a=s/14;}else a=(a*13+tr)/14;o[i]=a;}return o;}

/** Walk forward from entry, applying a ladder of partial targets. Returns net R. */
function simulate(cs,i0,dir,entry,stop,risk,legs,beAfter,spreadR){
  let rem=1, tot=0, cur=stop, hit=0;
  for(let k=i0+1;k<cs.length;k++){
    const c=cs[k];
    // stop first (pessimistic), gap-through fills at the open
    const stopped = dir===1 ? c.low<=cur : c.high>=cur;
    if(stopped){
      const px = dir===1 ? Math.min(c.open,cur) : Math.max(c.open,cur);
      tot += rem*((px-entry)*dir/risk); rem=0; break;
    }
    for(let L=hit;L<legs.length;L++){
      const [mult,frac]=legs[L];
      const tp = entry + dir*mult*risk;
      const reached = dir===1 ? c.high>=tp : c.low<=tp;
      if(!reached) break;
      const px = dir===1 ? Math.max(c.open,tp) : Math.min(c.open,tp);
      const take=Math.min(frac,rem);
      tot += take*((px-entry)*dir/risk); rem-=take; hit=L+1;
      if(beAfter!==null && hit>=beAfter) cur=entry;   // stop to break-even
      if(rem<=1e-9) break;
    }
    if(rem<=1e-9) break;
  }
  if(rem>1e-9){ const px=cs[cs.length-1].close; tot += rem*((px-entry)*dir/risk); }
  return tot - spreadR;   // one round-turn of spread, expressed in R
}

const MODELS={
  'A single 3R (current engine)': {legs:[[3,1]],           be:null},
  'B 50% @1R, BE, runner 3R':     {legs:[[1,.5],[3,.5]],   be:1},
  'C TP1/TP2/TP3 thirds + BE':    {legs:[[1,1/3],[2,1/3],[3,1/3]], be:1},
  'D 50% @1R, runner 3R, NO BE':  {legs:[[1,.5],[3,.5]],   be:null},
  'E single 1R (take the money)': {legs:[[1,1]],           be:null},
  'F 50% @1R, BE, runner 2R':     {legs:[[1,.5],[2,.5]],   be:1},
};

async function run(symbol,interval,strats,bars){
  const cs=M.closedOnly((await M.fetchCandles(symbol,interval,bars)).candles);
  const A=atr14(cs);
  const sp=SPREAD[symbol]??0.00016;
  const out={}; for(const k of Object.keys(MODELS)) out[k]=[];
  let n=0;
  for(const [strat,params] of strats){
    let busy=-1;
    for(let i=60;i<cs.length-1;i++){
      if(i<=busy||A[i]==null||A[i]<=0) continue;
      const cfg={symbol,strategy:strat,interval,fastPeriod:9,slowPeriod:21,quantity:10000,maxPosition:10000,limit:cs.length,sparams:params};
      const sig=runStrategy(strat,cs.slice(0,i+1),cfg);
      if(sig.action!=='BUY'&&sig.action!=='SELL') continue;
      const dir=sig.action==='BUY'?1:-1;
      const entry=cs[i].close, risk=SL_ATR*A[i], stop=entry-dir*risk;
      const spreadR=sp/risk;                      // round-turn cost as a fraction of R
      for(const [name,m] of Object.entries(MODELS)) out[name].push(simulate(cs,i,dir,entry,stop,risk,m.legs,m.be,spreadR));
      n++; busy=i+1;
    }
  }
  return {out,n,bars:cs.length};
}

(async()=>{
  const STRATS=[['donchian',{p:20}],['bollinger',{p:20,mult:2}],['rsi',{p:14,os:30,ob:70}],
                ['macd',{f:12,s:26,g:9}],['supertrend',{p:10,mult:3}],['keltner_breakout',{p:14,mult:2}],
                ['fvg',{disp:0.8,trend:50,kz:'BOTH'}],['triple_ema',{fast:10,slow:50,filt:200}]];
  const tf=process.argv[2]||'1h';
  const {out,n,bars}=await run('EURUSD=X',tf,STRATS,20000);
  console.log(`\nEUR/USD ${tf} · ${bars} bars · ${n} entries · 8 strategies · identical signals, identical 1.5xATR stop\n`);
  console.log(`${'exit model'.padEnd(32)}${'avgR'.padStart(9)}${'win%'.padStart(8)}${'total R'.padStart(10)}${'worst'.padStart(8)}${'>0 trades'.padStart(11)}`);
  console.log('-'.repeat(78));
  const rows=[];
  for(const [name,rs] of Object.entries(out)){
    const avg=rs.reduce((a,b)=>a+b,0)/rs.length;
    const wins=rs.filter(r=>r>0.0001).length;
    rows.push([name,avg,100*wins/rs.length,rs.reduce((a,b)=>a+b,0),Math.min(...rs),wins]);
  }
  rows.sort((a,b)=>b[1]-a[1]);
  for(const [name,avg,win,tot,worst,w] of rows)
    console.log(`${name.padEnd(32)}${avg.toFixed(4).padStart(9)}${win.toFixed(1).padStart(8)}${tot.toFixed(1).padStart(10)}${worst.toFixed(2).padStart(8)}${String(w).padStart(11)}`);
})();
