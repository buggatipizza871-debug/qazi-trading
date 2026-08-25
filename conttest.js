const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
const M=require(__dirname+'/dist/market.js');
const {replay}=require(__dirname+'/dist/replay.js');
const {sessionApplies}=require(__dirname+'/dist/strategies.js');
console.log('sessionApplies: 15m',sessionApplies('15m'),'| 30m',sessionApplies('30m'),'| 1h',sessionApplies('1h'),'(1h should now be FALSE)');
(async()=>{
 console.log('\n=== fvg_cont — first honest look, EURUSD + GBPUSD, common data ===');
 console.log(`${'tf'.padEnd(5)}${'pair'.padEnd(8)}${'disp'.padStart(5)}${'trades'.padStart(8)}${'win%'.padStart(7)}${'avgR'.padStart(9)}`);
 for(const sym of ['EURUSD=X','GBPUSD=X']){
  for(const iv of ['15m','1h','4h']){
   const cs=M.closedOnly((await M.fetchCandles(sym,iv,20000)).candles);
   for(const disp of [1.0,1.5]){
    const cfg={symbol:sym,strategy:'fvg_cont',interval:iv,fastPeriod:9,slowPeriod:21,quantity:10000,maxPosition:10000,limit:cs.length,sparams:{disp,trend:50}};
    const t=replay(cs,cfg,'raw').trades.map(x=>x.r);
    const avg=t.length?t.reduce((a,b)=>a+b,0)/t.length:NaN;
    const win=t.length?100*t.filter(r=>r>0).length/t.length:0;
    console.log(`${iv.padEnd(5)}${sym.slice(0,6).padEnd(8)}${String(disp).padStart(5)}${String(t.length).padStart(8)}${win.toFixed(1).padStart(7)}${(isNaN(avg)?'  —':(avg>=0?'+':'')+avg.toFixed(3)).padStart(9)}`);
   }
  }
 }
})();
