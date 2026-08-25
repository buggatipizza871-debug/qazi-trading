#!/usr/bin/env python3
"""Final head-to-head on 2 years of real bid/ask M15. Wide grid, per-config stats,
   plus an in-sample / out-of-sample split on every config."""
import sys,json,statistics as st
sys.path.insert(0,'/tmp/m1')
from fvg_duel import load,old_fvg,new_fvg,stats
PAIRS=["EUR_USD","GBP_USD","USD_JPY","AUD_USD"]
old_cells=[];new_cells=[];OLD=[];NEW=[]
for p in PAIRS:
    D=load(p,"M15")
    n=len(D[0]);split=int(n*0.7)
    Dtr=tuple(x[:split] for x in D); Dte=tuple(x[split:] for x in D)
    for disp in (0.6,1.0,1.6):
        for tr in (20,50):
            a=old_fvg(Dtr,disp=disp,trend=tr); b=old_fvg(Dte,disp=disp,trend=tr)
            if a or b:
                old_cells.append((f"{p}/d{disp}/t{tr}",stats(a+b),stats(a),stats(b))); OLD+=a+b
    for disp in (0.5,1.0,1.5):
        for buf in (0.1,0.5):
            for sess in ("BOTH","LON","NY"):
                for tth in (False,True):
                    a=new_fvg(Dtr,disp=disp,buf=buf,sess=sess,tth=tth)
                    b=new_fvg(Dte,disp=disp,buf=buf,sess=sess,tth=tth)
                    if a or b:
                        new_cells.append((f"{p}/d{disp}/b{buf}/{sess}/{'TTh' if tth else 'all'}",stats(a+b),stats(a),stats(b))); NEW+=a+b
    print(f"  {p}: old {len(OLD):,}  new {len(NEW):,}",flush=True)

def summarise(rs,cells,name):
    s=stats(rs)
    ok=[c for c in cells if c[1]['n']>=10]
    avgs=[c[1]['avgR'] for c in ok]
    nets=[c[1]['net'] for c in ok]; dds=[c[1]['dd'] for c in ok]
    # OOS persistence: of configs positive in-sample, how many stay positive out-of-sample?
    isp=[c for c in cells if c[2]['n']>=10 and c[3]['n']>=5 and c[2]['avgR']>0]
    stay=[c for c in isp if c[3]['avgR']>0]
    return dict(name=name,n=s['n'],cells=len(cells),usable=len(ok),win=s['win'],avgR=s['avgR'],pf=s['pf'],
      med_net=st.median(nets) if nets else 0, med_dd=st.median(dds) if dds else 0,
      pct_pos=100*sum(1 for a in avgs if a>0)/len(avgs) if avgs else 0,
      best=max(avgs) if avgs else 0, worst=min(avgs) if avgs else 0,
      oos_n=len(isp), oos_stay=len(stay), oos_pct=100*len(stay)/len(isp) if isp else 0)
o=summarise(OLD,old_cells,"OLD FVG"); nw=summarise(NEW,new_cells,"NEW FVG")
json.dump({"old":o,"new":nw,"old_r":OLD,"new_r":NEW,
  "old_cells":[[c[0],c[1],c[2],c[3]] for c in old_cells],
  "new_cells":[[c[0],c[1],c[2],c[3]] for c in new_cells]},open("/tmp/m1/duel3.json","w"))
print("\n"+"="*112)
print(f"{'':<10}{'TRADES':>9}{'CONFIGS':>9}{'WIN%':>7}{'AVG R':>9}{'PF':>7}{'MED NET%':>10}{'MED DD%':>9}{'%CFG +':>8}{'BEST R':>9}{'WORST R':>9}{'OOS HELD':>11}")
print("="*112)
for x in (o,nw):
    print(f"{x['name']:<10}{x['n']:>9,}{x['cells']:>9}{x['win']:>7.1f}{x['avgR']:>9.4f}{x['pf']:>7.2f}{x['med_net']:>10.2f}{x['med_dd']:>9.2f}{x['pct_pos']:>8.1f}{x['best']:>9.3f}{x['worst']:>9.3f}{str(x['oos_stay'])+'/'+str(x['oos_n']):>11}")
