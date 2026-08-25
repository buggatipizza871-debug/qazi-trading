const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
(async()=>{
  const H={headers:{Authorization:`Bearer ${process.env.OANDA_API_TOKEN}`}};
  // M1 bid/ask since the trade opened at 18:02 UTC
  const r=await fetch(`https://api-fxpractice.oanda.com/v3/instruments/GBP_USD/candles?granularity=M1&price=BA&from=2026-08-19T18:00:00Z&count=500`,H);
  const j=await r.json();
  const cs=(j.candles||[]).filter(c=>c.complete);
  let maxBid=-1,maxBidT='',maxMid=-1,maxMidT='';
  for(const c of cs){
    const bh=+c.bid.h, ah=+c.ask.h, mh=(bh+ah)/2;
    if(bh>maxBid){maxBid=bh;maxBidT=c.time.slice(11,16);}
    if(mh>maxMid){maxMid=mh;maxMidT=c.time.slice(11,16);}
  }
  const TP1=1.36319;
  console.log(`bars since 18:00Z: ${cs.length}`);
  console.log(`highest MID  : ${maxMid.toFixed(5)} at ${maxMidT}  (what the chart draws)`);
  console.log(`highest BID  : ${maxBid.toFixed(5)} at ${maxBidT}  (what fills a long's TP)`);
  console.log(`TP1 level    : ${TP1.toFixed(5)}`);
  console.log(`bid shortfall: ${((TP1-maxBid)*10000).toFixed(1)} pips ${maxBid>=TP1?'— TP1 WAS reachable, investigate the order':'— bid never reached TP1, no fill possible'}`);
  // and check OANDA's view of the TP orders on the open trades
  const t=await fetch(`https://api-fxpractice.oanda.com/v3/accounts/${process.env.OANDA_ACCOUNT_ID}/trades?state=OPEN`,H);
  const tj=await t.json();
  for(const tr of tj.trades||[]){
    if(tr.instrument!=='GBP_USD')continue;
    console.log(`#${tr.id} ${tr.currentUnits}u @${tr.price} · TP order: ${tr.takeProfitOrder?tr.takeProfitOrder.price+' ('+tr.takeProfitOrder.state+')':'none'} · SL: ${tr.stopLossOrder?tr.stopLossOrder.price:'none'}`);
  }
})();
