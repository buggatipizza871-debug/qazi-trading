const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
(async()=>{
  const r=await fetch(`https://api-fxpractice.oanda.com/v3/accounts/${process.env.OANDA_ACCOUNT_ID}/transactions/idrange?from=105&to=126`,{headers:{Authorization:`Bearer ${process.env.OANDA_API_TOKEN}`}});
  const j=await r.json();
  for(const t of j.transactions||[]){
    if(t.type==='MARKET_ORDER') console.log(`tx${t.id} MARKET_ORDER ${t.instrument} ${t.units}u  comment="${t.clientExtensions?.comment??''}"`);
  }
})();
