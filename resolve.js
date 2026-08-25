const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
const M=require(__dirname+'/dist/market.js');
(async()=>{
  const j=fs.readFileSync(__dirname+'/data/setup-journal.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);
  const blocked=j.filter(x=>x.shadow);
  // de-duplicate: same market/tf/entry re-logged each cycle is ONE setup
  const seen=new Set(), setups=[];
  for(const x of blocked){ const k=`${x.market}|${x.tf}|${x.shadow.entry}|${x.shadow.stop}`; if(seen.has(k))continue; seen.add(k); setups.push(x); }
  console.log(`blocked rows: ${blocked.length}  ->  distinct setups: ${setups.length}\n`);
  for(const s of setups){
    const sh=s.shadow, dir=sh.side==='BUY'?1:-1;
    const cs=M.closedOnly((await M.fetchCandles(s.market==='AUDUSD'?'AUDUSD=X':s.market,s.tf,900)).candles);
    const t0=Date.parse(s.at);
    const after=cs.filter(c=>c.openTime>t0);
    const risk=Math.abs(sh.entry-sh.stop);
    let out='still open', R=null;
    for(const c of after){
      const hitStop = dir===1 ? c.low<=sh.stop : c.high>=sh.stop;
      const hitTgt  = dir===1 ? c.high>=sh.target : c.low<=sh.target;
      if(hitStop){ out='STOPPED'; R=-1; break; }
      if(hitTgt){ out='TARGET'; R=Math.abs(sh.target-sh.entry)/risk; break; }
    }
    if(R===null && after.length){ const px=after[after.length-1].close; R=((px-sh.entry)*dir)/risk; }
    console.log(`${s.at.slice(11,16)} ${s.market} ${s.tf} ${sh.side}  blockedBy=${sh.blockedBy}`);
    console.log(`   entry ${sh.entry.toFixed(5)}  stop ${sh.stop.toFixed(5)}  target ${sh.target.toFixed(5)}  (rr ${s.rr})`);
    console.log(`   ${after.length} bars since  ->  ${out}   shadow R = ${R===null?'n/a':(R>=0?'+':'')+R.toFixed(2)}`);
    console.log(`   VERDICT: the memory gate ${R>0?'*** COST YOU *** this trade would have WON':'was RIGHT — this would have lost'}\n`);
  }
})();
