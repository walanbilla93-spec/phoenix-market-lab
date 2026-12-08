// Deterministic accelerated replay against the real RC1 Flow and Research classes.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {cfg,TF,MIN,ms,floor} from '../src/config.js';
import {Store} from '../src/db.js';
import {Research} from '../src/research.js';
import {Flow} from '../src/flow.js';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {retention,decode} from '../src/fusion-journal.js';
import {prune} from '../src/selective.js';

const [checkout='.',duration='2880',tradeCount='120',evidenceFile,baselineForPairedAudit]=process.argv.slice(2);
const minutes=Number(duration), trades=Number(tradeCount);
const {FusionShadow,ENGINE}=await import(pathToFileURL(resolve(checkout,'src/fusion-shadow.js')).href);
const mode='on', revision=ENGINE.split('.').at(-1);
if (!Number.isSafeInteger(minutes)||minutes<1||minutes>10080||!Number.isSafeInteger(trades)||trades<10||trades>3000) {
  throw Error('Invalid replay settings');
}
const options={...cfg,fusionShadow:mode==='on',demo:false};
const root=mkdtempSync(join(tmpdir(),'fusion-replay-')), db=new Store(root), r=new Research(db,options);
const f=new Flow(db,options), shadow=new FusionShadow(db,options);
shadow.budget=512*1048576; // Observe growth before either release stops recording.
let peer=null;
if (baselineForPairedAudit) {
  const {FusionShadow:Shadow1,ENGINE:version}=await import(
    pathToFileURL(resolve(baselineForPairedAudit,'src/fusion-shadow.js')).href);
  if (version===ENGINE) throw Error('Paired audit needs two different engine versions');
  const engine=new Shadow1(db,options);
  engine.budget=shadow.budget;
  peer={engine,version,comparisons:0};
}
const frameHashes=new Map();
const observeState=(s)=>{
  for (const row of db.all('SELECT frame,last,data FROM fusion_shadow_state WHERE version=? AND symbol=? ORDER BY frame',ENGINE,s)) {
    const key=s+':'+row.frame;
    if (!frameHashes.has(key)) frameHashes.set(key,{last:null,hash:createHash('sha256'),points:0});
    const item=frameHashes.get(key);
    if (row.last===item.last) continue;
    item.last=row.last;
    item.points++;
    item.hash.update(JSON.stringify(row)+'\n');
  }
};
const realNow=Date.now, start=Date.UTC(2026,11,6), cpu=process.cpuUsage(), wall=performance.now();
let now=start, peakRss=0, shadowMs=0, shadowCpuUs=0, shadowCalls=0, eligible=0, reconcile=0;
let maxShadowTickMs=0;
const minuteCosts=[];
Date.now=()=>now;
const price=(i,j)=>[100000,3300,150,2,4,35,1][i]*(1+.012*Math.sin(j/17+i)+.003*Math.sin(j/2.7+i));
function make(i,ts,t) {
  const j=(ts-start)/MIN, o=price(i,j), c=price(i,j+ms(t)/MIN);
  const wick=t==='1' && j>=0 && (j+i*3)%19===0 ? .0024 : .001;
  return {ts,o,h:Math.max(o,c)*(1+wick),l:Math.min(o,c)*(1-wick),c,v:0,q:0};
}
const newFrame=()=>({open:null,o:0,h:0,l:0,c:0,v:0,q:0});
const rss=()=>{peakRss=Math.max(peakRss,process.memoryUsage().rss,process.resourceUsage().maxRSS*1024);};
const flushShadow=(s,cutoff,all=false,warm=false)=>{
  if (mode==='off') return;
  if (peer) {
    const instrument=db.meta('instrument:'+s);
    for (const t of TF) {
      if (!warm&&cutoff!==floor(cutoff,t)) continue;
      for (const engine of [peer.engine,shadow]) {
        if (warm) while(engine.processFrame(s,t,cutoff,now,instrument)){}
        else engine.processFrame(s,t,cutoff,now,instrument);
      }
      const read=version=>db.get('SELECT last,data FROM fusion_shadow_state WHERE version=? AND symbol=? AND frame=?',
        version,s,t);
      const old=read(peer.version), current=read(ENGINE);
      assert.deepEqual(current,old,`Analytical checkpoint mismatch for ${s} ${t} at ${cutoff}`);
      peer.comparisons++;
    }
    return;
  }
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
  peer?.engine.start(start);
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
    if (!peer) while(r.batch(s,start,160)){}
    flushShadow(s,start,true,true);
    if (!peer) observeState(s);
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
        const fraction=(k+.5)/trades, p=b.l+(b.h-b.l)*fraction;
        const burst=(j+i*5)%41, side=(j+i)%2;
        const v=(1+(k%7)*.15)*(burst<5&&(side ? fraction<.25 : fraction>.75) ? 5 : 1);
        const T=ts+Math.floor(k*MIN/trades);
        b.v+=v; b.q+=p*v;
        f.trade(s,{T,p,v,S:(burst<5 ? (side ? k%9===0 : k%9!==0) : (j+k+i)%3!==0)?'Buy':'Sell',i:j+'-'+k},T);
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
      if (!peer) while(r.batch(s,end,160)){}
      flushShadow(s,end,true);
      if (!peer) observeState(s);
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
  const audit=db.get('SELECT count(*) rows FROM fusion_shadow_events WHERE version=?',ENGINE).rows;
  const checkpointFrames=db.get('SELECT count(*) n FROM fusion_shadow_state WHERE version=?',ENGINE).n;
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
  const journal=Object.create(null), required=[], observed=[];
  const contexts=revision==='2' ? new Map() : null;
  let archiveRawBytes=0, causalityViolations=0;
  for (const row of db.stmt('SELECT * FROM fusion_shadow_events WHERE version=? ORDER BY symbol,frame,confirmed_at,id').iterate(ENGINE)) {
    const packed=typeof row.data!=='string';
    const [family,stage,fields,provenance]=packed ? decode(row.data) : (()=>{
      const {family,stage,engine,settingsId,provenance,candleSource,...fields}=JSON.parse(row.data);
      return [family,stage,fields,provenance];
    })();
    const bytes=packed ? row.data.length : Buffer.byteLength(row.data);
    const category=family+'.'+stage, width=ms(row.frame);
    journal[category]??={rows:0,payloadBytes:0,chargedBytes:0};
    journal[category].rows++;
    journal[category].payloadBytes+=bytes;
    journal[category].chargedBytes+=bytes+(packed?128:512);
    const identity=[row.symbol,row.frame,row.confirmed_at,row.id].join('/');
    // Shadow.1 flattened stage into the event envelope. Strip that redundant field and the added S/R annotation.
    const {stage:embeddedStage,priorSweepAt,...decisionFields}=fields;
    const payloadHash=createHash('sha256').update(JSON.stringify([family,stage,provenance,decisionFields])).digest('hex');
    if (!packed&&retention(family,stage,fields,row.confirmed_at,width)&&stage!=='retired') required.push([identity,payloadHash]);
    if (packed) {
      observed.push([identity,payloadHash]);
      const contextKey=[row.symbol,row.frame,row.candle_open].join('/');
      if (!contexts.has(contextKey)) {
        const data=db.get('SELECT data FROM fusion_shadow_context WHERE symbol=? AND frame=? AND candle_open=?',
          row.symbol,row.frame,row.candle_open).data;
        contexts.set(contextKey,{bytes:data.length,asOf:decode(data).prior?.asOf??null});
      }
      if (contexts.get(contextKey).asOf>row.candle_open) causalityViolations++;
    }
    archiveRawBytes+=bytes;
    const knowable=[fields.originAt,fields.referenceAt,fields.candidateAt,fields.exhaustionConfirmedAt,
      fields.startedAt,fields.startAt,fields.supportedAt,fields.responseAt,fields.invalidatedAt];
    if (row.confirmed_at!==row.candle_open+width || row.detected_at<row.confirmed_at ||
        knowable.some(ts=>ts!=null&&ts>row.confirmed_at)) causalityViolations++;
  }
  if (contexts) {
    const payloadBytes=[...contexts.values()].reduce((sum,c)=>sum+c.bytes,0);
    journal['@context']={rows:contexts.size,payloadBytes,chargedBytes:payloadBytes+contexts.size*48};
    archiveRawBytes+=payloadBytes;
  }
  db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const footprint=db.get('SELECT sum(pgsize) bytes FROM dbstat WHERE name LIKE ?','fusion_shadow_%').bytes;
  const checkpoints=db.get('SELECT sum(length(CAST(data AS BLOB))) bytes FROM fusion_shadow_state WHERE version=?',ENGINE).bytes;
  const stateSeries=Object.fromEntries([...frameHashes.entries()].sort().map(([key,x])=>[key,{last:x.last,points:x.points,sha256:x.hash.digest('hex')}]));
  Object.assign(out,{revision,journal,archiveRawBytes,auditPhysicalShadowBytes:footprint,
    checkpointPayloadBytes:checkpoints,causalityViolations,stateSeries,checkpointedDbBytes:db.size()});
  if (peer) out.pairedAudit={baseline:peer.version,exactCheckpointComparisons:peer.comparisons,
    scheduling:'same closed candle and timestamp',primaryResearch:'omitted in paired audit'};
  if (evidenceFile) writeFileSync(evidenceFile,JSON.stringify({required,observed}));
  console.log(JSON.stringify(out));
  if(causalityViolations || reconcile!==eligible || (mode==='on' && (audit===0 || checkpointFrames!==options.symbols.length*TF.length || shadow.status!=='ACTIVE')) ||
     out.peakRssMiB>=512 || out.estimatedReplayVcpu>=.2) process.exitCode=1;
} finally {
  Date.now=realNow;
  db.close();
  rmSync(root,{recursive:true,force:true});
}
