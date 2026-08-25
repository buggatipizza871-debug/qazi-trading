const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
const M=require(__dirname+'/dist/market.js');
const NEW=require(__dirname+'/dist/replay.js').replay;
const OLD=require(__dirname+'/dist/replay_old.js').replay;
const cfg=(s,iv,p)=>({symbol:'EURUSD=X',strategy:s,interval:iv,fastPeriod:9,slowPeriod:21,quantity:10000,maxPosition:10000,limit:99999,sparams:p});
const STRATS=[['donchian',{p:20}],['macd',{f:12,s:26,g:9}],['keltner_breakout',{p:14,mult:2}],['supertrend',{p:10,mult:3}],['bollinger',{p:20,mult:2}],['rsi',{p:14,os:30,ob:70}],['ema_cross',{fast:20,slow:50}]];
(async()=>{
 console.log(`${'tf'.padEnd(5)}${'trades'.padStart(8)}${'old avgR'.padStart(11)}${'new avgR'.padStart(11)}${'delta'.padStart(10)}${'changed'.padStart(9)}${'worst old'.padStart(11)}${'worst new'.padStart(11)}`);
 for(const iv of (process.argv[2]||'1d').split(',')){
   const cs=M.closedOnly((await M.fetchCandles('EURUSD=X',iv,20000)).candles);
   let o=[],n=[],changed=0;
   for(const [s,p] of STRATS){
     const a=OLD(cs,cfg(s,iv,p),'raw').trades.map(x=>x.r);
     const b=NEW(cs,cfg(s,iv,p),'raw').trades.map(x=>x.r);
     for(let i=0;i<Math.min(a.length,b.length);i++) if(Math.abs(a[i]-b[i])>1e-9) changed++;
     o=o.concat(a); n=n.concat(b);
   }
   const mo=o.reduce((x,y)=>x+y,0)/o.length, mn=n.reduce((x,y)=>x+y,0)/n.length;
   console.log(`${iv.padEnd(5)}${String(n.length).padStart(8)}${mo.toFixed(4).padStart(11)}${mn.toFixed(4).padStart(11)}${(mn-mo).toFixed(4).padStart(10)}${String(changed).padStart(9)}${Math.min(...o).toFixed(2).padStart(11)}${Math.min(...n).toFixed(2).padStart(11)}`);
 }
})();
