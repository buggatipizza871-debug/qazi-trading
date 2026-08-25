const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
const M=require(__dirname+'/dist/market.js');
const {runStrategy,STRATEGY_NAMES}=require(__dirname+'/dist/strategies.js');
const MK={EURUSD:'EURUSD=X',GBPUSD:'GBPUSD=X',USDJPY:'USDJPY=X',AUDUSD:'AUDUSD=X',GOLD:'GC=F',SPX:'^GSPC'};
(async()=>{
 let totalSig=0, totalFire=0, days=0;
 console.log(`${'market'.padEnd(9)}${'4h bars'.padStart(9)}${'fvg signals'.padStart(13)}${'+confluence'.padStart(13)}${'days/fire'.padStart(11)}`);
 for(const [k,sym] of Object.entries(MK)){
   const cs=M.closedOnly((await M.fetchCandles(sym,'4h',3000)).candles);
   const span=(cs[cs.length-1].closeTime-cs[0].openTime)/86400000; days=span;
   let sig=0, fire=0;
   for(let i=250;i<cs.length;i++){
     const vis=cs.slice(Math.max(0,i+1-1500),i+1);
     const base={symbol:sym,interval:'4h',fastPeriod:9,slowPeriod:21,quantity:10000,maxPosition:10000,limit:vis.length};
     const p=runStrategy('fvg',vis,{...base,sparams:{disp:0.8,trend:50}});
     if(p.action==='HOLD') continue;
     sig++;
     let agree=0;
     for(const s of STRATEGY_NAMES){
       if(s==='fvg') continue;
       try{ if(runStrategy(s,vis,{...base,sparams:{}}).action===p.action) agree++; }catch(e){}
     }
     if(agree>=1) fire++;
   }
   totalSig+=sig; totalFire+=fire;
   console.log(`${k.padEnd(9)}${String(cs.length).padStart(9)}${String(sig).padStart(13)}${String(fire).padStart(13)}${(fire?(span/fire).toFixed(1):'never').padStart(11)}`);
 }
 console.log('-'.repeat(55));
 console.log(`${'ALL 6'.padEnd(9)}${''.padStart(9)}${String(totalSig).padStart(13)}${String(totalFire).padStart(13)}${(totalFire?(days/totalFire).toFixed(1):'never').padStart(11)}`);
 console.log(`\nAcross the whole watchlist that is one FIRE every ${(days/Math.max(totalFire,1)).toFixed(1)} days.`);
})();
