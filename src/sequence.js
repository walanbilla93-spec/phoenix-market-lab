// Bounded descriptive sequence queries. No detector or journal writes.
import {ms,TF} from './config.js';
import {eventConflict,knownConflictSQL} from './quality.js';
export function findSequences(db,{s='ALL',t='5',priorT='ALL',priorType='SWEEP_RECLAIM',type='MSS',source='LIVE',from,to,minutes=60,direction='compatible',horizon=10,limit=100}){
 if(!Number.isFinite(from)||!Number.isFinite(to)||to<from||to-from>90*86400000||!Number.isInteger(minutes)||minutes<1||minutes>1440||!['ALL',...TF].includes(t)||!['ALL',...TF].includes(priorT)||!['ALL','LIVE','RECONSTRUCTED'].includes(source)||!['compatible','any'].includes(direction)||![5,10,20].includes(horizon)||!Number.isInteger(limit)||limit<1||limit>200||!priorType||!type||priorType.length>80||type.length>80)throw Error('Invalid sequence filters');
 const close="(ts+CASE WHEN t='D' THEN 86400000 ELSE CAST(t AS INTEGER)*60000 END)";
 const filters=['type=?','ts>=?','ts<=?',`${close}>=?`,`${close}<=?`],args=[type,from-86400000,to,from,to];
 for(const [k,v] of [['s',s],['t',t],['source',source]])if(v!=='ALL'){filters.push(`${k}=?`);args.push(v);}
 const anchors=db.all(`SELECT id,s,t,ts,detected,type,side,source,price FROM events WHERE ${filters.join(' AND ')} ORDER BY ${close} DESC,id LIMIT 2001`,...args);
 const truncated=anchors.length>2000, rows=[];let matched=0,complete=0,positive=0,sum=0;
 for(const b of anchors.slice(0,2000)){
  if(eventConflict(db,b,horizon))continue;
  const end=b.ts+ms(b.t),begin=end-minutes*60000;
  const f=['s=?','source=?','type=?','ts>=?','ts<=?',`${close}>=?`,`${close}<?`],p=[b.s,b.source,priorType,begin-86400000,end,begin,end];
  if(priorT!=='ALL'){f.push('t=?');p.push(priorT);}
  if(direction==='compatible'&&b.side!=='NEUTRAL'){f.push("side IN (?, 'NEUTRAL')");p.push(b.side);}
  // The preceding event must actually have been known at the anchor detection.
  if(b.source==='LIVE'){f.push('detected<=?');p.push(b.detected);}
  const a=db.get(`SELECT id,s,t,ts,detected,type,side,source,price FROM events e WHERE ${f.join(' AND ')} AND NOT (${knownConflictSQL('e','0')}) ORDER BY ${close} DESC,id LIMIT 1`,...p);
  if(!a||eventConflict(db,a))continue;matched++;
  const o=db.get('SELECT status,data FROM outcomes WHERE id=? AND horizon=?',b.id,horizon),d=o?JSON.parse(o.data):null,ret=d?.directionalReturnPct;
  if(o?.status==='COMPLETE'&&Number.isFinite(ret)){complete++;positive+=ret>0?1:0;sum+=ret;}
  if(rows.length<limit)rows.push({prior:{...a,confirmedAt:a.ts+ms(a.t)},anchor:{...b,confirmedAt:end},minutesApart:(end-a.ts-ms(a.t))/60000,moveBeforeAnchorPct:b.side==='UP'?(b.price/a.price-1)*100:b.side==='DOWN'?(1-b.price/a.price)*100:null,outcome:o?{status:o.status,returnPct:ret,mfePct:d?.mfePct,maePct:d?.maePct,firstHit:d?.firstHit}:null});
 }
 return {rows,scanned:Math.min(anchors.length,2000),truncated,matched,complete,positive,meanReturn:complete?sum/complete:null,warning:'Known same-frame candle conflicts excluded. Recorded observations only; strictly earlier confirmation, same symbol and source, live predecessor known at anchor detection. Nearest prior match per anchor. Missing/suppressed events are not proof of absence. Overlapping observations are not independent trades.'};
}
