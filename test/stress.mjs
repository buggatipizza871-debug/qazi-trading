/** stress.mjs — hammer the server the way a confused user would. */
const B='http://127.0.0.1:8181'; let pass=0,fail=0; const bugs=[];
const ok=(n,c,d='')=>{c?(pass++,console.log(`  PASS  ${n}`)):(fail++,bugs.push(n+(d?` — ${d}`:'')),console.log(`  FAIL  ${n} ${d}`))};
const post=(cmd,flags={})=>fetch(B+'/api/run',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cmd,flags})}).then(r=>r.json()).catch(e=>({error:e.message}));

console.log('\n--- S1: 12 simultaneous scans (rage-clicking) ---');
{
 const rs=await Promise.all(Array.from({length:12},()=>post('scan',{symbol:'GBPUSD=X',limit:'300'})));
 const okCount=rs.filter(r=>r.output).length, busy=rs.filter(r=>r.error&&/in progress/i.test(r.error)).length;
 ok('server survives 12 concurrent requests',okCount+busy===12,`${okCount} ran, ${busy} queued, ${12-okCount-busy} broke`);
 ok('no crash — server still answers',(await fetch(B+'/api/status')).status===200);
}
console.log('\n--- S2: malformed and hostile input ---');
{
 const cases=[['null body','null'],['empty','{}'],['array','[]'],['huge string',JSON.stringify({cmd:'scan',flags:{symbol:'A'.repeat(5000)}})],
  ['nested',JSON.stringify({cmd:'scan',flags:{symbol:{a:{b:{c:1}}}}})],['bad json','{oops']];
 for(const [name,body] of cases){
  try{const r=await fetch(B+'/api/run',{method:'POST',headers:{'Content-Type':'application/json'},body});
   ok(`handles ${name} without 5xx`,r.status<500,`status ${r.status}`);}
  catch(e){ok(`handles ${name} without 5xx`,false,e.message)}
 }
 ok('server alive after hostile input',(await fetch(B+'/api/status')).status===200);
}
console.log('\n--- S3: bad market symbols ---');
{
 for(const s of ['NOTREAL=X','','../../etc/passwd','GBPUSD=X']){
  const r=await post('scan',{symbol:s,limit:'200'});
  const handled=!!(r.output||r.error);
  ok(`symbol "${s.slice(0,20)}" handled cleanly`,handled&&!/ECONNREFUSED|Unhandled/.test(JSON.stringify(r)));
 }
}
console.log('\n--- S4: rapid execute attempts (must all refuse) ---');
{
 const rs=await Promise.all(Array.from({length:6},()=>fetch(B+'/api/execute',{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({confirm:'YES',symbol:'GBPUSD=X',side:'BUY',units:99999999,stopLoss:1.2})}).then(r=>r.json())));
 ok('all oversize executes refused',rs.every(r=>r.ok===false),`${rs.filter(r=>r.ok).length} got through`);
 const noSl=await fetch(B+'/api/execute',{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({confirm:'YES',symbol:'GBPUSD=X',side:'BUY',units:1})}).then(r=>r.json());
 ok('no-stop execute refused',noSl.ok===false);
}
console.log('\n--- S5: back-to-back full setup sweeps ---');
{
 // retry both, exactly as the UI does — the boot auto-scan may hold the lock
 const t=Date.now();
 const withRetry=async()=>{let r=await post('setups'),n=0;
  while(r.error&&/in progress/i.test(r.error)&&n++<40){await new Promise(x=>setTimeout(x,2000));r=await post('setups');}return r;};
 const a=await withRetry(); const b=await withRetry();
 ok('two full 385-combo sweeps complete',!!a.output&&!!b.output,`${((Date.now()-t)/1000).toFixed(0)}s total`);
 const s=await fetch(B+'/api/setups').then(r=>r.json());
 ok('setups.json valid after repeated runs',s.combinationsChecked===420,`${s.combinationsChecked} (7 markets x 5 tf x 12 strategies)`);
 ok('no duplicate setups leaked',new Set(s.allSetups.map(x=>x.market+x.tf+x.strategy)).size===s.allSetups.length);
}
console.log(`\n  STRESS RESULT: ${pass} passed, ${fail} failed`);
bugs.forEach((b,i)=>console.log(`   ${i+1}. ${b}`));
process.exit(fail?1:0);
