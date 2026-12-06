import {ms,detector} from './config.js';
const CAP=100;
export const fresh=()=>({recent:[],atr:null,bias:'UNCONFIRMED',high:null,low:null,levels:[],zones:[],lastSweep:null,lastMss:null,lastPoi:null,seq:0});
export function advance(st,b,t,flow=null){
 const out=[],at=b.ts+ms(t),prev=st.recent.at(-1),atr=st.atr,body=Math.abs(b.c-b.o),span=b.h-b.l,displacement=atr>0?body/atr:null;
 const emit=(type,side,price,detail={})=>out.push({type,side,price:b.c,detail:{level:price,...detail}});
 const zone=(kind,side,lo,hi,origin)=>{if(!(hi>lo))return;const z={id:`${kind}:${side}:${origin}`,kind,side,lo,hi,origin,confirmed:at,touched:false};if(st.zones.some(x=>x.id===z.id))return;st.zones.push(z);emit(`${kind}_CREATED`,side,side==='UP'?lo:hi,{zone:{...z}});};
 const newLevel=(side,p,origin,kind='SWING')=>{const l={id:`${kind}:${side}:${origin}`,side,p,origin,confirmed:at,swept:false,broken:false};st.levels.push(l);return l;};

 const day=86400000,periods=[['PD',day,0],['PW',7*day,-3*day],['PS',8*3600000,0]].filter(x=>ms(t)<=x[1]);st.periods??={};
 for(const [kind,duration,offset] of periods){const start=Math.floor((b.ts-offset)/duration)*duration+offset;let p=st.periods[kind];if(!p||p.start!==start){if(p&&p.first===p.start&&p.last+ms(t)===start&&p.count===duration/ms(t)){for(const side of ['UP','DOWN']){const value=side==='UP'?p.h:p.l,l=newLevel(side,value,p.start,kind);l.confirmed=start;emit('REFERENCE_LEVEL',side,value,{id:l.id,kind,origin:p.start,knownAt:start});}}p={start,first:b.ts,last:b.ts,h:b.h,l:b.l,count:0};st.periods[kind]=p;}p.h=Math.max(p.h,b.h);p.l=Math.min(p.l,b.l);p.last=b.ts;p.count++;}
 const oldHigh=st.high,oldLow=st.low;
 // Existing known liquidity only. A wick through and close back is a sweep, not a bias change.
 for(const l of st.levels){if(l.broken)continue;const up=l.side==='UP',cross=up?b.h>l.p:b.l<l.p,closed=up?b.c>l.p:b.c<l.p;if(!cross)continue;
  if(closed){l.broken=true;emit('LIQUIDITY_ACCEPTED',l.side,l.p,{id:l.id,origin:l.origin});}
  else if(!l.swept){l.swept=true;const side=up?'DOWN':'UP';st.lastSweep={side,at,level:l.p,close:b.c,extreme:up?b.h:b.l,id:l.id};(st.lastSweeps??={})[side]={...st.lastSweep};emit('SWEEP_RECLAIM',side,l.p,{id:l.id,origin:l.origin,extreme:st.lastSweep.extreme,liquidityKind:l.id.split(':')[0],scope:(l.id===oldHigh?.id||l.id===oldLow?.id)?'CURRENT_SWING':'OLDER_OR_EQUAL'});}
 }
 for(const z of [...st.zones]){if(z.invalid)continue;const hit=b.h>=z.lo&&b.l<=z.hi,invalid=z.side==='UP'?b.c<z.lo:b.c>z.hi;
  if(invalid){z.invalid=true;emit(`${z.kind}_INVALIDATED`,z.side,z.side==='UP'?z.lo:z.hi,{zone:{...z}});if(['OB','FVG'].includes(z.kind))zone(z.kind==='OB'?'BREAKER':'IFVG',z.side==='UP'?'DOWN':'UP',z.lo,z.hi,b.ts);}
  else if(hit&&!z.touched){z.touched=true;st.lastPoi={at,zone:{...z}};emit(`${z.kind}_TOUCH`,z.side,z.side==='UP'?z.hi:z.lo,{zone:{...z}});}
  if(hit&&!invalid&&!z.full&&z.kind==='FVG'&&(z.side==='UP'?b.l<=z.lo:b.h>=z.hi)){z.full=true;emit('FVG_FILLED',z.side,z.side==='UP'?z.lo:z.hi,{zone:{...z}});}
 }
 // Test old pivot references before confirming a new pivot on this candle.
 let breakSide=null,level=null;
 if(oldHigh&&!oldHigh.structBroken&&b.c>oldHigh.p){breakSide='UP';level=oldHigh;}
 else if(oldLow&&!oldLow.structBroken&&b.c<oldLow.p){breakSide='DOWN';level=oldLow;}
 if(breakSide){level.structBroken=true;const previous=st.bias,reverse=['UP','DOWN'].includes(previous)&&previous!==breakSide;const type=reverse?(displacement!==null&&displacement>=detector.mssBodyATR?'MSS':'CHOCH'):previous===breakSide?'BOS':'INITIAL_BREAK';st.bias=breakSide;st.activeBreak={side:breakSide,level:level.p,at,failed:false};if(type==='MSS')st.lastMss={side:breakSide,at,level:level.p,close:b.c};emit(type,breakSide,level.p,{id:level.id,previousBias:previous,displacement,closeDistance:Math.abs(b.c-level.p)});
  const opposite=st.recent.slice(-12).reverse().find(c=>breakSide==='UP'?c.c<c.o:c.c>c.o);if(opposite)zone('OB',breakSide,opposite.l,opposite.h,opposite.ts);
 }
 if(st.activeBreak&&!st.activeBreak.failed&&st.activeBreak.at<at&&(st.activeBreak.side==='UP'?b.c<st.activeBreak.level:b.c>st.activeBreak.level)){st.activeBreak.failed=true;emit('FAILED_BREAK',st.activeBreak.side,st.activeBreak.level,{breakAt:st.activeBreak.at});st.bias='TRANSITION';}
 if(st.recent.length>=2){const a=st.recent.at(-2);if(b.l>a.h)zone('FVG','UP',a.h,b.l,a.ts);if(b.h<a.l)zone('FVG','DOWN',b.h,a.l,a.ts);}
 const n=detector.pivotBars,five=[...st.recent.slice(-2*n),b];if(five.length===2*n+1){const p=five[n],neighbors=five.filter((_,i)=>i!==n);for(const side of ['UP','DOWN']){const high=side==='UP',key=high?'high':'low',value=high?p.h:p.l;if(!neighbors.every(c=>high?value>c.h:value<c.l))continue;const prior=st[key];const l=newLevel(side,value,p.ts);st[key]=l;const cls=prior?(high?(value>prior.p?'HH':'LH'):(value>prior.p?'HL':'LL')):(high?'SWING_HIGH':'SWING_LOW');emit('PIVOT',side,value,{id:l.id,classification:cls,origin:p.ts});
   const tol=atr?atr*detector.eqTolATR:0;if(prior&&Math.abs(value-prior.p)<=tol){const eq=newLevel(side,(value+prior.p)/2,p.ts,high?'EQH':'EQL');emit(high?'EQH':'EQL',side,eq.p,{id:eq.id,origin:p.ts,tolerance:tol});}
   const w=atr?atr*detector.srWidthATR:value*.001;zone('SR',high?'DOWN':'UP',value-w,value+w,p.ts);
 }}
 const range=st.high&&st.low&&st.high.p>st.low.p?{hi:st.high.p,lo:st.low.p,eq:(st.high.p+st.low.p)/2}:null;
 const location=range?(b.c-range.lo)/(range.hi-range.lo):null;
 const active=st.zones.filter(z=>!z.invalid&&!z.full),nearest=side=>active.filter(z=>z.side===side&&(side==='UP'?z.lo<=b.c:z.hi>=b.c)).sort((a,z)=>Math.max(a.lo-b.c,b.c-a.hi,0)-Math.max(z.lo-b.c,b.c-z.hi,0))[0]??null;
 const pools=st.levels.filter(l=>!l.broken&&!l.swept),above=pools.filter(l=>l.p>b.c).sort((a,z)=>a.p-z.p)[0]??null,below=pools.filter(l=>l.p<b.c).sort((a,z)=>z.p-a.p)[0]??null;
 const bullPoi=nearest('UP'),bearPoi=nearest('DOWN');
 const inducement={up:bullPoi&&below&&below.p>bullPoi.hi?{liquidity:below.p,poi:bullPoi.id}:null,down:bearPoi&&above&&above.p<bearPoi.lo?{liquidity:above.p,poi:bearPoi.id}:null};
 for(const [k,side] of [['up','UP'],['down','DOWN']]){const v=inducement[k],prior=st.inducement?.[k];if(v&&(v.poi!==prior?.poi||v.liquidity!==prior?.liquidity))emit('INDUCEMENT_CANDIDATE',side,v.liquidity,v);if(!v&&prior)emit('INDUCEMENT_CLEARED',side,prior.liquidity,{prior,reason:'context_changed_not_proof_of_trap'});}
 st.inducement=inducement;
 if(flow?.quality==='RECONCILED'&&flow.total>0&&atr>0){const ratio=flow.delta/flow.total,nearLow=below&&Math.abs(b.l-below.p)<=atr*.25,nearHigh=above&&Math.abs(b.h-above.p)<=atr*.25;const swept=st.lastSweep?.at===at?st.lastSweep.side:null;
  if(ratio<=-detector.absDeltaRatio&&b.c>=b.o&&body<=atr&&((span>0&&(b.c-b.l)/span>=.65)&&(nearLow||swept==='UP'||(bullPoi&&b.l<=bullPoi.hi&&b.h>=bullPoi.lo))))emit('ABSORPTION_CANDIDATE','UP',b.l,{deltaRatio:ratio,method:'bar-level proxy; not footprint proof'});
  if(ratio>=detector.absDeltaRatio&&b.c<=b.o&&body<=atr&&((span>0&&(b.h-b.c)/span>=.65)&&(nearHigh||swept==='DOWN'||(bearPoi&&b.l<=bearPoi.hi&&b.h>=bearPoi.lo))))emit('ABSORPTION_CANDIDATE','DOWN',b.h,{deltaRatio:ratio,method:'bar-level proxy; not footprint proof'});
  if((b.c>b.o&&ratio<-detector.absDeltaRatio)||(b.c<b.o&&ratio>detector.absDeltaRatio))emit('DELTA_DIVERGENCE',b.c>b.o?'UP':'DOWN',b.c,{deltaRatio:ratio,method:'single-bar price/delta disagreement'});
  const priorFlow=st.priorFlow;if(priorFlow&&priorFlow.at===b.ts&&prev&&((b.h>prev.h&&b.c<b.h-span*.5&&flow.total<priorFlow.total*.65&&ratio>0)||(b.l<prev.l&&b.c>b.l+span*.5&&flow.total<priorFlow.total*.65&&ratio<0)))emit('EXHAUSTION_CANDIDATE',b.h>prev.h?'DOWN':'UP',b.c,{volumeRatio:flow.total/priorFlow.total,method:'relative volume and rejection proxy'});
  for(const side of ['UP','DOWN'])if(flow.imbalance?.[side]?.count>=3)emit('STACKED_IMBALANCE',side,b.c,{stack:flow.imbalance[side],method:'diagonal aggregated trade-price bins; 3 consecutive levels'});
  st.priorFlow={at,total:flow.total};

 }
 const tr=prev?Math.max(span,Math.abs(b.h-prev.c),Math.abs(b.l-prev.c)):span;st.atr=atr===null?tr:(atr*13+tr)/14;st.recent.push(b);if(st.recent.length>32)st.recent.shift();st.seq++;
 const summary={bias:st.bias,range,location,high:st.high?.p??null,low:st.low?.p??null,atr:st.atr,above,below,bullPoi,bearPoi,inducement,lastSweep:st.lastSweep,lastMss:st.lastMss,lastPoi:st.lastPoi,activeZones:active.sort((a,z)=>Math.max(a.lo-b.c,b.c-a.hi,0)-Math.max(z.lo-b.c,b.c-z.hi,0)).slice(0,16).map(z=>({id:z.id,kind:z.kind,side:z.side,lo:z.lo,hi:z.hi,origin:z.origin,confirmed:z.confirmed,touched:z.touched})),warm:st.seq>=30};
 const removed=st.levels.filter(l=>!l.broken).length>CAP||st.zones.filter(z=>!z.invalid&&!z.full).length>CAP;
 st.levels=st.levels.filter(l=>!l.broken).slice(-CAP);st.zones=st.zones.filter(z=>!z.invalid&&!z.full).slice(-CAP);if(removed)emit('ACTIVE_TRACKING_CAP','NEUTRAL',b.c,{cap:CAP});
 return {out,summary};
}
