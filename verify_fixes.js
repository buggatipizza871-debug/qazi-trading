const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
const M=require(__dirname+'/dist/market.js');
const {replay}=require(__dirname+'/dist/replay.js');
const cfgOf=(strat,iv,p,maxPos)=>({symbol:'EURUSD=X',strategy:strat,interval:iv,fastPeriod:9,slowPeriod:21,quantity:10000,maxPosition:maxPos,limit:99999,sparams:p});
(async()=>{
 console.log('=== FIX 1: killzone aliasing — can fvg/ict trade on 4h and 1d now? ===');
 for(const iv of ['4h','1d']){
   const cs=M.closedOnly((await M.fetchCandles('EURUSD=X',iv,3000)).candles);
   for(const [s,p] of [['fvg',{disp:0.8,trend:50}],['ict',{disp:1.0,bos:12,look:30}]]){
     const t=replay(cs,cfgOf(s,iv,p,10000),'raw').trades;
     console.log(`  ${s}|${iv}: ${t.length} trades  (was 0 — structurally impossible)`);
   }
 }
 console.log('\n=== FIX 2: gap-through fills — is the left tail back? ===');
 const cs=M.closedOnly((await M.fetchCandles('EURUSD=X','1d',3000)).candles);
 let worst=0,below=0,tot=0;
 for(const [s,p] of [['donchian',{p:20}],['macd',{f:12,s:26,g:9}],['supertrend',{p:10,mult:3}],['ema_cross',{fast:20,slow:50}]]){
   const t=replay(cs,cfgOf(s,'1d',p,10000),'raw').trades;
   for(const x of t){tot++; if(x.r<-1.06){below++;} if(x.r<worst)worst=x.r;}
 }
 console.log(`  ${tot} trades  ·  worst single loss: ${worst.toFixed(2)}R  ·  losses beyond -1.06R: ${below}`);
 console.log(`  (before the fix every loss was capped at exactly -1.05R)`);
 console.log('\n=== FIX 3: pyramiding — one signal, one trade ===');
 for(const [s,p] of [['donchian',{p:20}],['bollinger',{p:20,mult:2}],['rsi',{p:14,os:30,ob:70}]]){
   const a=replay(cs,cfgOf(s,'1d',p,30000),'raw').trades.length;
   const b=replay(cs,cfgOf(s,'1d',p,10000),'raw').trades.length;
   console.log(`  ${s.padEnd(11)} 3-lot: ${String(a).padStart(4)}   1-lot: ${String(b).padStart(4)}   inflation ${(a/b).toFixed(2)}x`);
 }
})();
