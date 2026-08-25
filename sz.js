const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
const B=require(__dirname+'/dist/broker.js');
const {RISK_PER_TRADE}=require(__dirname+'/dist/autotrade.js');
(async()=>{
 console.log('RISK_PER_TRADE =',(RISK_PER_TRADE*100).toFixed(2)+'%');
 for(const [sym,px,stopPips,pip] of [['EURUSD=X',1.15772,7.8,0.0001],['USDJPY=X',159.45,7.8,0.01],['^GSPC',7696.6,7.61,1]]){
   const sz=await B.sizingFor(sym,px);
   if('error' in sz){console.log(sym,'ERR',sz.error);continue;}
   const stopDist=stopPips*pip;
   const perUnit=stopDist*(sz.usdPerUnit/px);
   const want=Math.floor(sz.navUsd*RISK_PER_TRADE/perUnit);
   const units=Math.min(want,sz.maxUnits);
   const gbp=u=>(u*perUnit)/(sz.navUsd/sz.navNative);
   console.log(`${sym.padEnd(10)} wanted ${want.toLocaleString().padStart(10)} · capped ${units.toLocaleString().padStart(10)} · risk £${gbp(units).toFixed(0).padStart(5)} (${(100*gbp(units)/sz.navNative).toFixed(3)}%) · notional $${(units*sz.usdPerUnit).toLocaleString(undefined,{maximumFractionDigits:0}).padStart(11)} = ${(units*sz.usdPerUnit/sz.navUsd).toFixed(1)}x NAV`);
 }
})();
