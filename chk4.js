const fs=require('fs');
for(const l of fs.readFileSync(__dirname+'/.env','utf8').split('\n')){const m=l.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);if(m)process.env[m[1]]=m[2].trim();}
(async()=>{
  const r=await fetch(`https://api-fxpractice.oanda.com/v3/accounts/${process.env.OANDA_ACCOUNT_ID}/transactions/sinceid?id=108&type=ORDER_FILL`,{headers:{Authorization:`Bearer ${process.env.OANDA_API_TOKEN}`}});
  const j=await r.json();
  const t=(j.transactions||[]).find(x=>x.tradeOpened);
  console.log(JSON.stringify(t,null,1).slice(0,1200));
})();
