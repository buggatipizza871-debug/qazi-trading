const fs=require('fs');
for(const line of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){
  const m=line.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/); if(m) process.env[m[1]]=m[2].trim();
}
const M=require(__dirname+'/dist/market.js');
(async()=>{
  for(const iv of ['15m','30m','1h','4h','1d']){
    for(const lim of [3000,20000]){
      try{ const r=await M.fetchCandles('EURUSD=X',iv,lim); const cs=M.closedOnly(r.candles);
        const a=new Date(cs[0].openTime), b=new Date(cs[cs.length-1].closeTime);
        const days=(b-a)/86400000;
        console.log(`${iv.padEnd(4)} limit=${String(lim).padEnd(6)} bars=${String(cs.length).padEnd(6)} src=${r.source.padEnd(6)} ${a.toISOString().slice(0,10)} -> ${b.toISOString().slice(0,10)}  span=${days.toFixed(0)}d (${(days/365).toFixed(2)}y)`);
      }catch(e){console.log(iv,lim,'FAIL',e.message);}
    }
  }
})();
