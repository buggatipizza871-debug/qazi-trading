const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
const B=require(__dirname+'/dist/broker.js');
(async()=>{
  const t=await B.openTrades();
  let tot=0;
  console.log('OPEN TRADES — close these from the Dashboard (CLOSE THIS TRADE NOW):');
  for(const x of t){ tot+=x.unrealizedPL; console.log(`  #${x.id}  ${x.instrument.padEnd(11)} ${String(x.units).padStart(9)}u @ ${x.price}  ·  P&L ${x.unrealizedPL>=0?'+':''}${x.unrealizedPL.toFixed(2)}`); }
  console.log(`\n  TOTAL unrealised: ${tot>=0?'+':''}${tot.toFixed(2)} (account currency, GBP)`);
})();
