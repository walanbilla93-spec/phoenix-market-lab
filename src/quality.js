import {ext,ms,MIN} from './config.js';
// Only POIs known before the execution candle opened can be called a prior contact.
export function updatePoiContacts(db,s,t,b,st,summary,context){
 const at=b.ts+ms(t),old=st.externalContacts||{},next={};
 for(const h of ext(t)){
  const c=db.context(s,h,b.ts);if(!c?.warm||c.asof!==Math.floor(b.ts/ms(h))*ms(h))continue;
  for(const z of c.activeZones||[]){if(z.confirmed>b.ts)continue;const k=`${h}:${z.id}`,v=old[k];
   if(v&&at-v.at<=12*ms(t))next[k]=v;
   if(b.h>=z.lo&&b.l<=z.hi)next[k]={at,price:b.c,previousAt:v?.at??null,firstAt:v&&v.at===b.ts?v.firstAt:at};
  }
 }
 // Keep earlier contacts for zones that are still active in the close-as-of context.
 st.externalContacts=next;
 const result={};for(const side of ['UP','DOWN']){
  const candidates=ext(t).flatMap(h=>{const c=context[h];if(!c?.fresh||!c.warm||c.bias!==side)return [];return (c.activeZones||[]).filter(z=>z.side===side).map(z=>{const hit=next[`${h}:${z.id}`];return {tf:h,id:z.id,kind:z.kind,lo:z.lo,hi:z.hi,distanceATR:summary.atr>0?Math.max(z.lo-b.c,b.c-z.hi,0)/summary.atr:null,contactAt:hit?.at??null,contactAge:hit?(at-hit.at)/ms(t):null,priorAt:hit?(hit.at<at?hit.at:hit.previousAt??null):null};});});
  const nearest=candidates.filter(z=>z.distanceATR!=null).sort((a,b)=>a.distanceATR-b.distanceATR)[0]??null;
  const prior=candidates.filter(z=>z.priorAt!=null&&z.priorAt<at&&at-z.priorAt<=12*ms(t)).sort((a,b)=>b.priorAt-a.priorAt)[0]??null;const recent=prior?{...prior,contactAt:prior.priorAt,contactAge:(at-prior.priorAt)/ms(t)}:null;
  result[side]={aligned:ext(t).some(h=>context[h]?.fresh&&context[h]?.warm&&context[h].bias===side),nearest,recent};
 }return result;
}
// Known candle conflicts are retained independently of the bounded diagnostic log.
// This is not a proof that legacy observations are free of unrecorded gaps.
export const knownConflictSQL=(e='e',h='o.horizon')=>`EXISTS (SELECT 1 FROM candle_conflicts cc WHERE cc.s=${e}.s AND cc.t=${e}.t AND cc.ts BETWEEN ${e}.ts-30*(CASE WHEN ${e}.t='D' THEN 86400000 ELSE CAST(${e}.t AS INTEGER)*60000 END) AND ${e}.ts+${h}*(CASE WHEN ${e}.t='D' THEN 86400000 ELSE CAST(${e}.t AS INTEGER)*60000 END))`;
export function eventConflict(db,e,h=0){return Boolean(db.get('SELECT 1 FROM candle_conflicts WHERE s=? AND t=? AND ts BETWEEN ? AND ? LIMIT 1',e.s,e.t,e.ts-30*ms(e.t),e.ts+h*ms(e.t)));}
export function dailyDigest(db,from,to){const close="(ts+CASE WHEN t='D' THEN 86400000 ELSE CAST(t AS INTEGER)*60000 END)";
 const totals=db.all(`SELECT type,count(*) n FROM events WHERE ${close}>=? AND ${close}<? GROUP BY type ORDER BY n DESC`,from,to);
 const episodes=db.all(`SELECT s,CAST(${close}/900000 AS INTEGER)*900000 AS start,count(*) n,sum(type='MSS') mss,sum(type='LIQUIDATION_BURST') liquidation,sum(type='ABSORPTION_CANDIDATE') absorption,sum(type='SWEEP_RECLAIM') sweep FROM events WHERE ${close}>=? AND ${close}<? GROUP BY s,start HAVING mss+liquidation+absorption>0 ORDER BY mss+liquidation+absorption DESC,n DESC LIMIT 30`,from,to);
 return {from,to,totals,episodes,episodeDefinition:'Fixed UTC 15-minute symbol buckets; not statistically independent',liquidationMinutes:db.get('SELECT count(*) n FROM liquidation_archive WHERE ts>=? AND ts<?',from,to).n};}
