const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
(async()=>{
  const tok=process.env.OANDA_API_TOKEN, acct=process.env.OANDA_ACCOUNT_ID;
  const r=await fetch(`https://api-fxpractice.oanda.com/v3/accounts/${acct}/trades?state=CLOSED&count=10`,{headers:{Authorization:`Bearer ${tok}`}});
  const j=await r.json();
  for(const t of j.trades||[]){
    console.log(`#${t.id} ${t.instrument} ${t.initialUnits}u  open ${String(t.openTime).slice(0,16)}  close ${String(t.closeTime).slice(0,16)}  PL ${t.realizedPL}`);
  }
})();
