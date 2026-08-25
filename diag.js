const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
const B=require(__dirname+'/dist/broker.js');
const AT=require(__dirname+'/dist/autotrade.js');
(async()=>{
  const s=AT.load();
  console.log('=== ARM STATE ===');
  console.log(' armed',s.armed,'| halted',s.halted,'| expires',s.expiresAt,'| tradesToday',s.tradesToday,'/',AT.MAX_TRADES_PER_DAY);
  console.log(' lastCycle',s.lastCycle,'|',s.lastCycleSummary);
  console.log(' MAX_POSITIONS =',AT.MAX_POSITIONS,' RISK =',(AT.RISK_PER_TRADE*100).toFixed(2)+'%');
  const g=B.ordersEnabled(); console.log(' ordersEnabled:',g.enabled,'-',g.reason);
  const t=await B.openTrades();
  console.log('\n=== OPEN TRADES AT BROKER:',t.length,'===');
  for(const x of t) console.log(`  #${x.id} ${x.instrument.padEnd(11)} ${String(x.units).padStart(9)} u @ ${x.price} · SL ${x.stopLoss} · TP ${x.takeProfit} · uPL ${x.unrealizedPL}`);
  console.log('\n>>> L2 gate: openTrades('+t.length+') >= MAX_POSITIONS('+AT.MAX_POSITIONS+')?',t.length>=AT.MAX_POSITIONS?'*** YES — EVERY CYCLE SHORT-CIRCUITS, NOTHING CAN EVER PLACE ***':'no, room available');
  const inst=new Set(t.map(x=>x.instrument));
  console.log('>>> L8 gate: instruments already held:',[...inst].join(', ')||'none');
  const a=JSON.parse(fs.readFileSync(__dirname+'/data/autoscan.json','utf8'));
  console.log('\n=== LAST SCAN — why nothing fired ===');
  for(const r of a.rows) console.log(`  ${String(r.key).padEnd(8)} ${String(r.signal).padEnd(5)} fire=${String(r.fire).padEnd(5)} conf=${r.confluence} primary=${r.primary} · ${String(r.reason).slice(0,60)}`);
  console.log('\n  rows with fire=true:',a.rows.filter(r=>r.fire).length,'  (L10 requires fire=true)');
})();
