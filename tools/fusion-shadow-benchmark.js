// Deterministic accelerated replay against the real RC1 Flow and Research classes.
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {cfg,TF,MIN,ms,floor} from '../src/config.js';
import {Store} from '../src/db.js';
import {Research} from '../src/research.js';
import {Flow} from '../src/flow.js';
import {FusionShadow} from '../src/fusion-shadow.js';
import {prune} from '../src/selective.js';

const mode=process.argv[2]??'on', minutes=Number(process.argv[3]??240), trades=Number(process.argv[4]??300);
if (!['on','off'].includes(mode) || !Number.isSafeInteger(minutes) || minutes<1 || minutes>1440 ||
    !Number.isSafeInteger(trades) || trades<1 || trades>3000) throw Error('Invalid replay settings');
const options={...cfg,fusionShadow:mode==='on',demo:false};
const root=mkdtempSync(join(tmpdir(),'fusion-replay-')), db=new Store(root), r=new Research(db,options);
const f=new Flow(db,options), shadow=new FusionShadow(db,options);
const realNow=Date.now, start=Date.UTC(2026,11,6), cpu=process.cpuUsage(), wall=performance.now();
let now=start, peakRss=0, shadowMs=0, shadowCpuUs=0, shadowCalls=0, eligible=0, reconcile=0;
let maxShadowTickMs=0;
const minuteCosts=[];
Date.now=()=>now;
const price=(i,j)=>[100000,3300,150,2,4,35,1][i]*(1+.012*Math.sin(j/17+i)+.003*Math.sin(j/2.7+i));
function make(i,ts,t) {
  const j=(ts-start)/MIN, o=price(i,j), c=price(i,j+ms(t)/MIN);
  return {ts,o,h:Math.max(o,c)*1.001,l:Math.min(o,c)*.999,c,v:0,q:0};
}
const newFrame=()=>({open:null,o:0,h:0,l:0,c:0,v:0,q:0});
const rss=()=>{peakRss=Math.max(peakRss,process.memoryUsage().rss,process.resourceUsage().maxRSS*1024);};
const flushShadow=(s,cutoff,all=false)=>{
  if (mode==='off') return;
  const t=performance.now(), c=process.cpuUsage();
  let processed;
  do {
    shadowCalls++;
    const tick=performance.now();
    processed=shadow.tick(s,cutoff,now);
    maxShadowTickMs=Math.max(maxShadowTickMs,performance.now()-tick);
  } while(processed && all);
  const d=process.cpuUsage(c);
  shadowCpuUs+=d.user+d.system; shadowMs+=performance.now()-t;
};
try {
  shadow.start(start);
  const frames=new Map();
  for(const [i,s] of options.symbols.entries()){
    const step=price(i,0)*.00025;
    db.setMeta('instrument:'+s,{tick:step/10,step});
    f.init(s,step);f.setReady(s,start);f.liqReady.set(s,start);
    frames.set(s,TF.slice(1).map(t=>[t,newFrame()]));
    for(const t of TF){
      const count=t==='1'?options.minuteBackfill:options.backfill;
      db.tx(()=>{for(let age=count;age>0;age--) {
        const ts=floor(start,t)-age*ms(t);db.putBar(s,t,make(i,ts,t),start,'REST');
      }});
    }
    while(r.batch(s,start,160)){}
    flushShadow(s,start,true);
    rss();
  }
  const warmCPU=process.cpuUsage(cpu), warmWall=performance.now()-wall, warmPeak=peakRss, warmBytes=db.size();
  const liveCPU=process.cpuUsage(), liveWall=performance.now();
  shadowCpuUs=shadowMs=shadowCalls=0;
  maxShadowTickMs=0;
  for(let j=0;j<minutes;j++){
    const thisMinute=process.cpuUsage();
    const ts=start+j*MIN,end=ts+MIN;
    now=end+options.grace+2*MIN;
    for(const [i,s] of options.symbols.entries()){
      const b=make(i,ts,'1');
      for(let k=0;k<trades;k++){
        const p=b.l+(b.h-b.l)*(k+.5)/trades, v=1+(k%7)*.15, T=ts+Math.floor(k*MIN/trades);
        b.v+=v; b.q+=p*v;
        f.trade(s,{T,p,v,S:(j+k+i)%3?'Buy':'Sell',i:j+'-'+k},T);
      }
      if(j%43===i) f.liquidation(s,{T:ts+1234,p:b.c,v:30000/b.c,S:j%2?'Buy':'Sell'});
      db.tx(()=>{
        db.putBar(s,'1',b,now,'WS'); f.finalize(s,b,now);
        for(const [t,a] of frames.get(s)){
          const width=ms(t), open=floor(ts,t);
          if(a.open!==open) Object.assign(a,{open,o:b.o,h:b.h,l:b.l,v:0,q:0});
          a.h=Math.max(a.h,b.h);a.l=Math.min(a.l,b.l);a.c=b.c;a.v+=b.v;a.q+=b.q;
          if(end===open+width) db.putBar(s,t,{...a,ts:open},now,'WS');
        }
      });
      while(r.batch(s,end,160)){}
      flushShadow(s,end,true);
      eligible++;
      if(db.get("SELECT quality FROM flow WHERE s=? AND ts=?",s,ts).quality==='RECONCILED') reconcile++;
      rss();
    }
    if((j+1)%60===0) prune(db,options,now);
    const {user,system}=process.cpuUsage(thisMinute);
    minuteCosts.push((user+system)/1e6);
  }
  const active=process.cpuUsage(liveCPU), total=process.cpuUsage(cpu);
  const legacy=db.get(`SELECT (SELECT count(*) FROM events) events,
    (SELECT count(*) FROM outcomes) outcomes,(SELECT count(*) FROM flow) flow,
    (SELECT count(*) FROM evidence_minutes) evidenceMinutes,
    (SELECT count(*) FROM evidence_footprints) footprintMinutes`);
  const hash=createHash('sha256');
  for(const sql of ['SELECT * FROM events ORDER BY id','SELECT * FROM outcomes ORDER BY id,horizon',
      'SELECT * FROM flow ORDER BY s,ts','SELECT * FROM evidence_minutes ORDER BY s,ts',
      'SELECT * FROM evidence_footprints ORDER BY s,ts','SELECT * FROM liquidation_archive ORDER BY s,ts']) {
    for(const row of db.stmt(sql).iterate()) hash.update(JSON.stringify(row)+'\n');
  }
  const legacySha256=hash.digest('hex');
  const sorted=minuteCosts.toSorted((a,b)=>a-b);
  const audit=mode==='on' ? db.get('SELECT count(*) rows FROM fusion_shadow_events').rows : 0;
  const checkpointFrames=mode==='on' ? db.get('SELECT count(*) n FROM fusion_shadow_state').n : 0;
  const out={mode,minutes,trades,markets:options.symbols.length,reconcile,eligible,legacy,legacySha256,
    runtime:process.version,warmRssMiB:warmPeak/1048576,peakRssMiB:peakRss/1048576,
    warmSeconds:warmWall/1000,warmCpuSeconds:(warmCPU.user+warmCPU.system)/1e6,
    replaySeconds:(performance.now()-liveWall)/1000,replayCpuSeconds:(active.user+active.system)/1e6,
    totalCpuSeconds:(total.user+total.system)/1e6,estimatedReplayVcpu:(active.user+active.system)/1e6/(minutes*60),
    shadowBatchCpuSeconds:shadowCpuUs/1e6,shadowBatchWallSeconds:shadowMs/1000,shadowCalls,
    maxShadowTickMs,p95CpuSecondsPerReplayMinute:sorted[Math.ceil(sorted.length*.95)-1],
    maxCpuSecondsPerReplayMinute:sorted.at(-1),
    warmMiB:warmBytes/1048576,finalMiB:db.size()/1048576,shadowRows:audit,checkpointFrames,
    shadowStatus:shadow.status,shadowChargedBytes:shadow.run?.budget_used ?? 0};
  console.log(JSON.stringify(out));
  if(reconcile!==eligible || (mode==='on' && (audit===0 || checkpointFrames!==options.symbols.length*TF.length || shadow.status!=='ACTIVE')) ||
     out.peakRssMiB>=512 || out.estimatedReplayVcpu>=.2) process.exitCode=1;
} finally {
  Date.now=realNow;
  db.close();
  rmSync(root,{recursive:true,force:true});
}
