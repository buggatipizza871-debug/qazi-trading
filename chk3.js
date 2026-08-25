const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
(async()=>{
  const tok=process.env.OANDA_API_TOKEN, acct=process.env.OANDA_ACCOUNT_ID;
  const H={headers:{Authorization:`Bearer ${tok}`}};
  const r=await fetch(`https://api-fxpractice.oanda.com/v3/accounts/${acct}/transactions/sinceid?id=1&type=ORDER_FILL`,H);
  const j=await r.json();
  for(const t of j.transactions||[]){
    const closed=(t.tradesClosed||[]).map(c=>`#${c.tradeID} pl ${c.realizedPL}`).join(' ');
    console.log(`tx${t.id} ${String(t.time).slice(5,16)} ${t.instrument} ${t.units}u @${t.price} reason=${t.reason} pl=${t.pl}${closed?'  CLOSED: '+closed:''}${t.tradeOpened?'  OPENED #'+t.tradeOpened.tradeID:''}`);
  }
})().catch(e=>console.log('ERR',e.message));
