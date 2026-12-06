// Phoenix Fusion 0.8.1 pf71 local sequence, with the shared Bybit histogram as row authority.
import {bandQty} from './fusion-flow.js';

export const localSettings = Object.freeze({multiple:1.75, dominance:62, progress:0.35,
  srAge:120, history:12, sequenceBars:4, monitorBars:5});
const S = localSettings;
export const localState = () => ({last:null,pending:null,lastUncertain:null,status:null});
const dominant = (a,o) => a > o && a*100 >= (a+o)*S.dominance;

function chooseZone(zones,b,side,atr) {
  let best = null, rank = Infinity;
  const edge = side > 0 ? b.h : b.l;
  for (const z of zones) {
    if (z.confirmedAt > b.ts || z.hi <= z.lo || b.h < z.lo || b.l > z.hi ||
        (z.side !== 0 && z.side !== side)) continue;
    const distance = Math.max(0,side*(edge-(side>0 ? z.hi : z.lo)));
    if (distance > atr*S.progress) continue;
    const score = distance+(z.hi-z.lo)*.1+z.priority*atr*.01;
    if (score < rank) {best=z; rank=score;}
  }
  return best;
}

function emerging(tape,b,side,tick,atr) {
  const span = tape.step <= tick*1.000001 ? 0 : tape.step;
  const own = side > 0 ? 1 : 2;
  let peak = null, max = 0;
  for (const row of tape.rows) {
    const price = row[0]*tape.step;
    if (price >= b.l-span && price <= b.h && row[own] > max) {
      peak = price+span*.5;
      max = row[own];
    }
  }
  if (peak == null || Math.abs(peak-(side>0 ? b.h : b.l)) > atr*.25+span) return null;
  const half = Math.max(tick*2,atr*.2);
  return {kind:'Emerging', lo:peak-half,hi:peak+half,originAt:b.ts,side};
}

function pressure(tape,z,side,tick) {
  const a = bandQty(tape,z.lo,z.hi,tick,side);
  const o = bandQty(tape,z.lo,z.hi,tick,-side);
  return {a,o};
}

function probe(z,b,side,tape,tick,atr,history) {
  const {a,o} = pressure(tape,z,side,tick);
  if (!dominant(a.outer,o.inner)) return null;
  const width = z.hi-z.lo, range = b.h-b.l;
  const distance = Math.abs(side > 0 ? b.h-z.hi : b.l-z.lo);
  const totals = [0,0,0], counts = [0,0,0];
  for (const {bar,prior} of history()) {
    const here = pressure(prior,z,side,tick);
    if (here.a.inner+here.o.inner > 0) { counts[0]++; totals[0] += here.a.outer; }
    const r = bar.h-bar.l;
    if (r < width || r <= 0) continue;
    if ((counts[0]<3 || totals[0]<=0) && distance<=atr*.35 && r>=range*.5 && r<=range*2) {
      const edgeBand = side > 0 ? {lo:bar.h-width,hi:bar.h} : {lo:bar.l,hi:bar.l+width};
      const edge = pressure(prior,edgeBand,side,tick);
      if (edge.a.inner+edge.o.inner>0) { counts[1]++; totals[1]+=edge.a.outer; }
    }
    counts[2]++;
    totals[2] += (side>0 ? prior.buy : prior.sell)*width/r;
  }
  const i = counts.findIndex((n,i)=>n>=3 && totals[i]>0);
  const baseline = i<0 ? 0 : totals[i]/counts[i];
  if (baseline>0 && a.outer<baseline*S.multiple) return null;
  const resolution = tape.step<=atr*.25 && width>=a.span;
  const exact = baseline>0 && resolution && dominant(a.inner,o.outer) && a.inner>=baseline*S.multiple;
  return {zone:z,side,atr,bin:tape.step,baseline,tier:i<0 ? 4 : i+1,samples:i<0 ? 0 : counts[i],
    attempts:exact ? 1 : 0,score:baseline ? (exact ? a.inner : a.outer)/baseline : 0,
    initialAttack:a.inner,initialOpposingCeiling:o.outer,exact,
    reason:exact ? 'Awaiting repeat and rejection' : !resolution ? 'Coarse footprint' :
      !baseline ? 'Insufficient prior flow' : 'Boundary rows can change pressure result'};
}

export function localClose(s,b,width,tick,tape,structure,profiles,loadHistory,emit) {
  const at = b.ts+width, gap = s.last != null && b.ts !== s.last+width;
  s.last = b.ts;
  const record = (p,stage,reason) => emit('local_absorption',stage,{side:-p.side,attackSide:p.side,
    originAt:p.originAt,referenceAt:p.zone.confirmedAt ?? p.started,referenceOriginAt:p.zone.originAt,
    lo:p.zone.lo,hi:p.zone.hi,poi:p.zone.kind,startedAt:p.started,supportedAt:p.supported,
    attempts:p.attempts,baseline:p.baseline,tier:p.tier,samples:p.samples,binSize:p.bin,
    initialAttack:p.initialAttack,initialOpposingCeiling:p.initialOpposingCeiling,reason});
  const p = s.pending, atr = structure.atr;
  const profileRolled = p?.zone.kind.startsWith('Prev D ') && p.zone.originAt !== profiles.daily?.start;
  if (gap || !tape.rows?.length || !(atr>0) || profileRolled || (p && p.bin !== tape.step)) {
    if (p) record(p,'uncertain',gap ? 'Candle gap' : profileRolled ? 'Profile rolled over' : 'Footprint unavailable or changed');
    s.pending = null;
    s.status = 'UNAVAILABLE';
    return;
  }
  s.status = 'READY';
  if (p) {
    const z = p.zone, side = p.side, outer = side>0 ? z.hi : z.lo;
    const excess = side*(b.c-outer), buffer = Math.max(tick,p.atr*.1);
    p.outside = excess>buffer ? p.outside+1 : 0;
    if (excess>p.atr*S.progress || p.outside>=2 || (!p.supported && side*(b.c-p.startPrice)>p.atr*S.progress)) {
      const outside = side>0 ? {lo:outer+tick,hi:b.h} : {lo:b.l,hi:outer-tick};
      const whole = side>0 ? tape.buy : tape.sell, other = side>0 ? tape.sell : tape.buy;
      let overrun = false;
      if (p.supported && excess>buffer && outside.hi>=outside.lo && dominant(whole,other)) {
        const {a,o} = pressure(tape,outside,side,tick);
        overrun = dominant(a.inner,o.outer) && a.inner>=p.baseline;
      }
      record(p,overrun ? 'overrun' : 'invalidated','Close beyond frozen band');
      s.pending = null;
    } else if (p.supported ? at>=p.supported+width*S.monitorBars : at>p.started+width*S.sequenceBars) {
      record(p,'expired',p.supported ? 'Monitoring ended' : 'No confirmed response');
      s.pending = null;
    } else if (!p.supported && b.h>=z.lo && b.l<=z.hi) {
      const {a,o} = pressure(tape,z,side,tick);
      const threshold = p.baseline*S.multiple;
      const repeat = dominant(a.inner,o.outer) && a.inner>=threshold;
      if (!repeat && dominant(a.outer,o.inner) && a.outer>=threshold) {
        record(p,'uncertain','Repeat depends on boundary rows');
        s.pending = null;
        return;
      }
      if (repeat && excess<=0) p.attempts++;
      if (p.attempts >= (p.tier===3 ? 3 : 2) &&
          side*((z.lo+z.hi)*.5-b.c)>=Math.max(tick,p.atr*.1,a.span)) {
        p.supported = at;
        record(p,'supported','Repeated executed pressure and confirmed rejection');
      }
    }
    return;
  }

  const zones = [
    ...structure.sr.filter(x=>!x.ended && b.ts<x.confirmedAt+width*S.srAge).map(x=>({...x,kind:x.scope+' S/R',priority:x.scope==='major' ? 0 : 1})),
    ...structure.zones.filter(x=>!x.ended).map(x=>({...x,kind:x.family,side:-x.side,priority:x.family==='FVG' ? 3 : 2})),
    ...structure.pools.filter(x=>!x.ended && x.hits>=2).map(x=>({...x,kind:'Liquidity',priority:4,
      confirmedAt:x.equalConfirmedAt,lo:x.price-x.tolerance,hi:x.price+x.tolerance})),
  ];
  if (profiles.daily) {
    const d = profiles.daily, half = Math.max(tick,tape.step,atr*.2);
    for (const [key,side] of [['poc',0],['vah',1],['val',-1]]) zones.push({kind:'Prev D '+key.toUpperCase(),side,
      lo:d[key]-half,hi:d[key]+half,originAt:d.start,confirmedAt:d.at,priority:5});
  }
  let material;
  const history = () => material ??= loadHistory(S.history);
  let best = null;
  for (const side of [1,-1]) {
    if (side*(b.c-b.o)>atr*S.progress) continue;
    const z = chooseZone(zones,b,side,atr);
    const within = x => x && side*(b.c-(side>0 ? x.hi : x.lo))<=0;
    let found = within(z) ? probe(z,b,side,tape,tick,atr,history) : null;
    if (!found) {
      const e = emerging(tape,b,side,tick,atr);
      if (within(e) && (!z || e.lo>z.hi || e.hi<z.lo)) found = probe(e,b,side,tape,tick,atr,history);
    }
    if (found && (!best || (found.exact !== best.exact ? found.exact : found.score>best.score))) best = found;
  }
  if (!best) return;
  const start = {...best,originAt:b.ts,started:at,startPrice:b.o,supported:null,outside:0};
  if (best.exact) { record(start,'candidate',best.reason); s.pending = start; }
  else if (s.lastUncertain == null || b.ts>=s.lastUncertain+width*S.sequenceBars) {
    record(start,'uncertain',best.reason);
    s.lastUncertain = at;
  }
}
