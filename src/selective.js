import {gzipSync,gunzipSync} from 'node:zlib';
import {MIN,ms,TF} from './config.js';
const core=new Set(['MSS','CHOCH','BOS','INITIAL_BREAK','FAILED_BREAK','SWEEP_RECLAIM','ABSORPTION_CANDIDATE','VALUE_AREA_RECLAIM','VALUE_AREA_REJECTION','NAKED_POC_TOUCH','LIQUIDATION_BURST','CONTROL_SAMPLE']);
const routine=/^(OB|FVG|IFVG|BREAKER|SR)_(CREATED|TOUCH|INVALIDATED|FILLED)$|^(INDUCEMENT_CANDIDATE|INDUCEMENT_CLEARED|PROFILE_CONTACT|DELTA_DIVERGENCE|EXHAUSTION_CANDIDATE|STACKED_IMBALANCE|ZONE_TRANSITION|OI_SHOCK|POC_MIGRATION|EQH|EQL)$/;
// Journal policy is not a trade gate: every detector still updates state. This only selects durable observations.
export function selectEvents(out,st,b,t,summary,config){
 const groups=new Map(),at=b.ts+ms(t),last=st.journalLast??={};let suppressed=0;
 const micro=['1','3'].includes(t),entry=['5','15'].includes(t),flowEvent=/^(ABSORPTION_CANDIDATE|DELTA_DIVERGENCE|EXHAUSTION_CANDIDATE|STACKED_IMBALANCE|VALUE_AREA_RECLAIM|VALUE_AREA_REJECTION|PROFILE_CONTACT|POC_MIGRATION)$/;
 for(const e of out){const key=e.type+':'+e.side,major=core.has(e.type),flowLike=flowEvent.test(e.type),z=e.detail.zone;let keep=major||routine.test(e.type);
  // Routine pivots and raw S/R creation are state, not research incidents.
  if(e.type==='SR_CREATED'||e.type==='EQH'||e.type==='EQL')keep=false;
  // Microstructure: retain structural shifts and sweeps, important absorption only. Other micro features remain available as event context.
  if(micro&&!['MSS','CHOCH','BOS','INITIAL_BREAK','FAILED_BREAK','SWEEP_RECLAIM','ABSORPTION_CANDIDATE','NAKED_POC_TOUCH','LIQUIDATION_BURST','CONTROL_SAMPLE','INDUCEMENT_CANDIDATE','INDUCEMENT_CLEARED'].includes(e.type))keep=false;
  if(micro&&e.type==='ABSORPTION_CANDIDATE'&&Math.abs(e.detail.deltaRatio??0)<.35)keep=false;
  if(e.type==='DELTA_DIVERGENCE'&&(!entry||Math.abs(e.detail.deltaRatio??0)<.35))keep=false;
  if(['STACKED_IMBALANCE','EXHAUSTION_CANDIDATE'].includes(e.type)&&!entry)keep=false;
  if(e.type==='PROFILE_CONTACT'&&!(entry&&String(e.detail.kind).startsWith('PREV_')))keep=false;
  if(['VALUE_AREA_RECLAIM','VALUE_AREA_REJECTION'].includes(e.type)&&!['DAY','PREV_DAY','PREV_WEEK','PREV_SESSION'].includes(e.detail.kind))keep=false;
  if(e.type==='POC_MIGRATION'&&t!=='15')keep=false;
  if(e.type==='ZONE_TRANSITION'&&!['15','30','60','240','D'].includes(t))keep=false;
  if(z&&e.type.endsWith('_CREATED')&&summary.atr>0&&(z.hi-z.lo)<.25*summary.atr)keep=false;
  // Coalesce repeated proxy/lifecycle observations into a time episode; never veto a new MSS or a sweep.
  const routineMicro=config.captureRevision===2&&micro&&['BOS','INITIAL_BREAK','FAILED_BREAK'].includes(e.type);
  const cooldown=routineMicro?10*MIN:flowLike?Math.max(30*MIN,2*ms(t)):!major?Math.max(30*MIN,2*ms(t)):0;
  if(cooldown&&last[key]!=null&&at-last[key]<cooldown)keep=false;
  if(!keep){suppressed++;continue;}
  const g=groups.get(key);if(g){g.detail.relatedCount++;if(g.detail.related.length<8)g.detail.related.push(e.detail);suppressed++;}else groups.set(key,{...e,detail:{...e.detail,relatedCount:1,related:[]}});
 }
 for(const k of groups.keys())last[k]=at;
 return {events:[...groups.values()],suppressed};
}
export function packFlow(row){return gzipSync(JSON.stringify(row),{level:3}).toString('base64');}
export function unpackFlow(payload){return JSON.parse(gunzipSync(Buffer.from(payload,'base64')).toString());}
export function saveEvidence(db,s,from,to){const rows=db.all('SELECT * FROM flow WHERE s=? AND ts>=? AND ts<? AND NOT EXISTS(SELECT 1 FROM evidence_minutes e WHERE e.s=flow.s AND e.ts=flow.ts) ORDER BY ts',s,from,to);for(const row of rows){const meta=JSON.parse(row.meta);meta.profiles=Object.fromEntries(Object.entries(meta.profiles||{}).filter(([k,p])=>['DAY','WEEK','SESSION'].includes(k)&&p).map(([k,p])=>[k,{poc:p.poc,val:p.val,vah:p.vah,coverage:p.coverage,start:p.start,asof:p.asof,step:p.step}]));meta.footprintRetention='SUMMARY_ONLY';db.run('INSERT OR IGNORE INTO evidence_minutes VALUES(?,?,?)',s,row.ts,packFlow({...row,bins:'[]',meta:JSON.stringify(meta)}));}return rows.length;}
export function registerWindow(db,e,config){if(config.captureRevision===2)return registerSelectiveV2(db,e);const at=e.data.confirmedAt,major=['MSS','CHOCH','FAILED_BREAK','SWEEP_RECLAIM','LIQUIDATION_BURST'].includes(e.type),abs=e.type==='ABSORPTION_CANDIDATE',from=at-(major?config.preMinutes:abs?10:e.type==='CONTROL_SAMPLE'?2:3)*MIN,to=at+(major?config.postMinutes:abs?15:e.type==='CONTROL_SAMPLE'?2:5)*MIN;db.run('INSERT OR IGNORE INTO evidence_windows VALUES(?,?,?,?)',e.id,e.s,from,to);saveEvidence(db,e.s,from,to);
 // Retain true price bins only for the triggering closed candle (up to 15 minutes).
 if(['MSS','CHOCH','SWEEP_RECLAIM','ABSORPTION_CANDIDATE','LIQUIDATION_BURST','STACKED_IMBALANCE'].includes(e.type)){
  const begin=at-Math.min(5,ms(e.t)/MIN)*MIN;for(const r of db.all("SELECT ts,bins FROM flow WHERE s=? AND ts>=? AND ts<? AND quality='RECONCILED' AND bins!='[]'",e.s,begin,at))db.run('INSERT OR IGNORE INTO evidence_footprints VALUES(?,?,?)',e.s,r.ts,packFlow(JSON.parse(r.bins)));
 }}

// V2 keeps events searchable, but only selected anchors get durable minute evidence.
// All captured nonzero liquidation minutes are archived independently (see flow.js).
export function evidencePlan(e){
 const micro=['1','3'].includes(e.t),near=e.data.externalPois?.some(z=>z.distanceATR!=null&&z.distanceATR<=.5||z.touch),type=e.type;
 if(type==='LIQUIDATION_BURST')return {pre:3,post:5,bins:false};
 if(type==='MSS')return {pre:3,post:5,bins:true};
 if(type==='ABSORPTION_CANDIDATE')return {pre:2,post:3,bins:true};
 if(type==='CONTROL_SAMPLE')return {pre:1,post:1,bins:false};
 if(type==='SWEEP_RECLAIM'&&(!micro||near))return {pre:1,post:2,bins:false};
 if(['EXHAUSTION_CANDIDATE','FAILED_BREAK','CHOCH','INDUCEMENT_CANDIDATE','OI_SHOCK','VALUE_AREA_REJECTION','VALUE_AREA_RECLAIM'].includes(type)&&(!micro||near))return {pre:1,post:2,bins:false};
 return null;
}
function registerSelectiveV2(db,e){const plan=evidencePlan(e);if(!plan)return;const at=e.data.confirmedAt,from=at-plan.pre*MIN,to=at+plan.post*MIN;db.run('INSERT OR IGNORE INTO evidence_windows VALUES(?,?,?,?)',e.id,e.s,from,to);saveEvidence(db,e.s,from,to);
 if(plan.bins)for(const r of db.all("SELECT ts,bins FROM flow WHERE s=? AND ts>=? AND ts<? AND quality='RECONCILED' AND bins!='[]'",e.s,at-Math.min(3,ms(e.t)/MIN)*MIN,at))db.run('INSERT OR IGNORE INTO evidence_footprints VALUES(?,?,?)',e.s,r.ts,packFlow(JSON.parse(r.bins)));
}
export function archiveLiquidations(db,s,ts,lm){if(!lm||!(lm.count>0))return;db.run('INSERT OR IGNORE INTO liquidation_archive VALUES(?,?,?)',s,ts,packFlow(lm));}

export function captureLiquidation(db,s,b,meta,config,detected=Date.now()){
 const lm=meta.liquidation;if(!lm||lm.coverage!=='SUBSCRIBED_NOT_RECONCILED'||lm.notional<config.liqMinUSD)return false;
 const prior=db.all('SELECT meta FROM flow WHERE s=? AND ts>=? AND ts<?',s,b.ts-60*MIN,b.ts).map(r=>JSON.parse(r.meta).liquidation).filter(x=>x?.coverage==='SUBSCRIBED_NOT_RECONCILED').map(x=>x.notional).sort((a,b)=>a-b),median=prior.length?prior[Math.floor(prior.length/2)]:null;
 if(prior.length>=20&&lm.notional<Math.max(config.liqMinUSD,5*median))return false;
 const at=b.ts+MIN,context={};for(const t of ['15','30','60','240','D']){const c=db.context(s,t,at);context[t]=c?{bias:c.bias,location:c.location,warm:c.warm,asof:c.asof,fresh:c.asof===Math.floor(at/ms(t))*ms(t)}:null;}
 const {seconds,secondColumns,...liquidation}=lm;const row=db.get('SELECT quality,buy,sell,oi,funding,book FROM flow WHERE s=? AND ts=?',s,b.ts),priorState=db.state(s,'1'),known=priorState&&priorState.last<b.ts&&priorState.data.seq>=30?{bias:priorState.data.bias,location:null,asof:priorState.last+MIN,method:'previous processed 1m state, not current candle'}:{bias:'UNCONFIRMED',location:null};const event={id:`liq:${s}:${b.ts}`,s,t:'1',ts:b.ts,detected,type:'LIQUIDATION_BURST',side:'NEUTRAL',price:b.c,source:'LIVE',data:{level:b.c,originAt:b.ts,confirmedAt:at,detectedAt:detected,liquidation,baselineMedian:median,baselineN:prior.length,bar:{o:b.o,h:b.h,l:b.l,c:b.c,v:b.v},warm:false,context,structure:known,flow:{quality:row?.quality,delta:row?.quality==='RECONCILED'?row.buy-row.sell:null,oi:row?.oi??null,funding:row?.funding??null,book:row?.book??null,liquidationLastMinute:liquidation,profiles:meta.profiles,cvd:meta.cvd},maturity:{},note:'Independent live liquidation observation; structural context may not yet be warmed.'}};
 db.addEvent(event,config.telegramToken&&config.telegramChat&&config.telegramTypes.includes(event.type)&&config.telegramSymbols.includes(s),config);return true;
}
export function preserveMinute(db,s,ts){if(db.get('SELECT 1 FROM evidence_windows WHERE s=? AND start<=? AND end>? LIMIT 1',s,ts,ts))saveEvidence(db,s,ts,ts+MIN);}
export function archivedFlow(db,s,ts){const a=db.get('SELECT payload FROM evidence_minutes WHERE s=? AND ts=?',s,ts);if(!a)return null;const row=unpackFlow(a.payload),bins=db.get('SELECT payload FROM evidence_footprints WHERE s=? AND ts=?',s,ts);if(bins){row.bins=JSON.stringify(unpackFlow(bins.payload));const meta=JSON.parse(row.meta);meta.footprintRetention='EVENT_CANDLE';row.meta=JSON.stringify(meta);}return row;}
export function evidenceFor(db,id,includeRows=true){const w=db.get('SELECT * FROM evidence_windows WHERE id=?',id);if(!w)return null;const rows=db.all('SELECT ts,payload FROM evidence_minutes WHERE s=? AND ts>=? AND ts<? ORDER BY ts',w.s,w.start,w.end).map(r=>includeRows?archivedFlow(db,w.s,r.ts):{ts:r.ts});const last=db.meta(`flowLast:${w.s}`)??db.get('SELECT max(ts) ts FROM flow WHERE s=?',w.s)?.ts;const completeThrough=Math.min(w.end,Math.max(w.start,(last??w.start-MIN)+MIN));return {...w,status:completeThrough>=w.end?'WINDOW_ELAPSED':'PENDING',expectedMinutes:(w.end-w.start)/MIN,capturedMinutes:rows.length,missingElapsedMinutes:Math.max(0,(completeThrough-w.start)/MIN-rows.filter(r=>r.ts<completeThrough).length),...(includeRows?{rows}:{})};}
export function prune(db,config,now=Date.now()){
 db.tx(()=>{for(const t of TF){const count=t==='1'?config.minuteBackfill:config.backfill;const cutoff=Math.floor(now/ms(t))*ms(t)-count*ms(t);db.run('DELETE FROM candles WHERE t=? AND ts<? AND EXISTS(SELECT 1 FROM state st WHERE st.s=candles.s AND st.t=candles.t AND st.last>=candles.ts) AND NOT EXISTS(SELECT 1 FROM pending p WHERE p.s=candles.s AND p.t=candles.t AND candles.ts>p.ts AND candles.ts<=p.due)',t,cutoff);db.run('DELETE FROM context WHERE t=? AND ts<?',t,cutoff);}
 // Two days permit 1D context computation; event evidence survives in a separate deduplicated table.
 // Older rolling minutes still retain delta/OI/liq and profile levels for HTF aggregation.
 db.run("UPDATE flow SET bins='[]' WHERE ts<? AND bins!='[]'",now-2*3600000);
 db.run('DELETE FROM flow WHERE ts<?',now-config.flowHours*3600000);
 db.run('DELETE FROM profiles WHERE start<(SELECT max(p.start) FROM profiles p WHERE p.s=profiles.s AND p.kind=profiles.kind)-CASE kind WHEN \'WEEK\' THEN 604800000 WHEN \'DAY\' THEN 86400000 ELSE 28800000 END');
 db.run('DELETE FROM issues WHERE id NOT IN (SELECT id FROM issues ORDER BY id DESC LIMIT 500)');
 db.run("DELETE FROM alerts WHERE status!='pending' AND next<?",now-86400000);
 });db.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum(128)');
}
