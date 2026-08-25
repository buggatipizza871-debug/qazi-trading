#!/usr/bin/env python3
"""Head-to-head with PER-CONFIG stats (pooling equity curves across configs is meaningless)."""
import sys,json,statistics as st
sys.path.insert(0,'/tmp/m1')
from fvg_duel import load,old_fvg,new_fvg,stats
PAIRS=["EUR_USD","GBP_USD","USD_JPY","AUD_USD"]
GRANS=["M5","M15"]
old_cells=[];new_cells=[];OLD=[];NEW=[]
for g in GRANS:
    for p in PAIRS:
        try: D=load(p,g)
        except Exception as e: print("skip",p,g,e); continue
        for disp in (0.6,1.0,1.6):
            for tr in (20,50):
                r=old_fvg(D,disp=disp,trend=tr)
                if r: old_cells.append((f"{p}/{g}/d{disp}/t{tr}",stats(r))); OLD+=r
        for disp in (0.5,1.0,1.5):
            for buf in (0.1,0.5):
                for sess in ("BOTH","LON","NY"):
                    for tth in (False,True):
                        for run_r in (2.5,):
                            r=new_fvg(D,disp=disp,buf=buf,sess=sess,tth=tth,runner=run_r)
                            if r: new_cells.append((f"{p}/{g}/d{disp}/b{buf}/{sess}/{'TTh' if tth else 'all'}/r{run_r}",stats(r))); NEW+=r
        print(f"  {p} {g} done — old {len(OLD):,} new {len(NEW):,}",flush=True)
def pooled(rs,cells,name):
    s=stats(rs)
    nets=[c[1]['net'] for c in cells if c[1]['n']>=10]
    dds=[c[1]['dd'] for c in cells if c[1]['n']>=10]
    avgs=[c[1]['avgR'] for c in cells if c[1]['n']>=10]
    pos=sum(1 for a in avgs if a>0)
    return dict(name=name,n=s['n'],cells=len(cells),win=s['win'],avgR=s['avgR'],pf=s['pf'],
        med_net=st.median(nets) if nets else 0, med_dd=st.median(dds) if dds else 0,
        pct_pos=100*pos/len(avgs) if avgs else 0, best=max(avgs) if avgs else 0, worst=min(avgs) if avgs else 0)
o=pooled(OLD,old_cells,"OLD FVG");n=pooled(NEW,new_cells,"NEW FVG")
json.dump({"old":o,"new":n,"old_r":OLD,"new_r":NEW},open("/tmp/m1/duel2.json","w"))
print("\n"+"="*104)
print(f"{'':<10}{'TRADES':>9}{'CONFIGS':>9}{'WIN%':>7}{'AVG R':>9}{'PF':>7}{'MED NET%':>10}{'MED DD%':>9}{'% CFG +':>9}{'BEST R':>9}{'WORST R':>9}")
print("="*104)
for x in (o,n):
    print(f"{x['name']:<10}{x['n']:>9,}{x['cells']:>9}{x['win']:>7.1f}{x['avgR']:>9.4f}{x['pf']:>7.2f}{x['med_net']:>10.2f}{x['med_dd']:>9.2f}{x['pct_pos']:>9.1f}{x['best']:>9.3f}{x['worst']:>9.3f}")
