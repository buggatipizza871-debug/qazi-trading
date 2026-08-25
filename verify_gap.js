const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
const M=require(__dirname+'/dist/market.js');
const {replay}=require(__dirname+'/dist/replay.js');
const cfg=(s,iv,p)=>({symbol:'EURUSD=X',strategy:s,interval:iv,fastPeriod:9,slowPeriod:21,quantity:10000,maxPosition:10000,limit:99999,sparams:p});
(async()=>{
  const base=M.closedOnly((await M.fetchCandles('EURUSD=X','1d',3000)).candles);

  console.log('=== A. INJECTED GAP (proves the code path fires) ===');
  // clone and blow a hole in it: every 200th bar opens 3% below the prior close
  const holed=base.map(c=>({...c}));
  for(let i=200;i<holed.length;i+=200){
    const prev=holed[i-1], g=prev.close*0.97;
    holed[i].open=g; holed[i].high=Math.max(g,prev.close*0.975);
    holed[i].low=Math.min(g,prev.close*0.965); holed[i].close=g*1.001;
  }
  for(const [s,p] of [['donchian',{p:20}],['ema_cross',{fast:20,slow:50}]]){
    const t=replay(holed,cfg(s,'1d',p),'raw').trades;
    const rs=t.map(x=>x.r).sort((a,b)=>a-b);
    const beyond=rs.filter(r=>r<-1.06).length;
    console.log(`  ${s.padEnd(11)} ${String(t.length).padStart(4)} trades · worst ${rs[0]?.toFixed(2)}R · losses beyond -1.06R: ${beyond}`);
  }

  console.log('\n=== B. REAL WEEKEND GAPS on 15m (where a 1.5xATR stop is small) ===');
  const m15=M.closedOnly((await M.fetchCandles('EURUSD=X','15m',20000)).candles);
  let all=[];
  for(const [s,p] of [['donchian',{p:20}],['macd',{f:12,s:26,g:9}],['keltner_breakout',{p:14,mult:2}],['supertrend',{p:10,mult:3}],['bollinger',{p:20,mult:2}]]){
    all=all.concat(replay(m15,cfg(s,'15m',p),'raw').trades.map(x=>x.r));
  }
  all.sort((a,b)=>a-b);
  const beyond=all.filter(r=>r<-1.06);
  console.log(`  ${all.length} trades across 5 strategies`);
  console.log(`  worst 6 losses: ${all.slice(0,6).map(r=>r.toFixed(2)+'R').join(', ')}`);
  console.log(`  losses beyond -1.06R: ${beyond.length} (${(100*beyond.length/all.length).toFixed(1)}%) — these were ALL capped at -1.05R before the fix`);
  const mean=all.reduce((a,b)=>a+b,0)/all.length;
  const capped=all.map(r=>Math.max(r,-1.05));
  const meanCapped=capped.reduce((a,b)=>a+b,0)/capped.length;
  console.log(`  mean avgR honest: ${mean.toFixed(4)}   ·   mean avgR with the old cap: ${meanCapped.toFixed(4)}`);
  console.log(`  the old bug was flattering every result by ${(meanCapped-mean).toFixed(4)}R per trade`);
})();
