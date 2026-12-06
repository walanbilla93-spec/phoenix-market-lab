import {pivots, trueRange} from './fusion-structure.js';

export const flowSettings = Object.freeze({
  v4Baseline:50, v4Band:25, v4Moderate:1.5, v4Strong:2.5, v4Extreme:4,
  v4Progress:0.30, v4Rejection:60, v4Wick:20, v4Concentration:35, v4DeltaShare:8,
  pf76RawMethod:'Mean', v5TrapSame:true, v5TrapDelayed:true, v5TrapLife:5,
  v5TrapPenetration:0.10, v5TrapAllowance:0.45, v5TrapRatio:1.5, v5TrapShare:0.25, v5TrapMinQty:0,
  v5DivLeft:2, v5DivRight:2, v5DivMin:3, v5DivMax:40, vpOffset:0, pfCvdLength:20,
  v5AuctionDeveloping:false, v5AuctionTicks:2, v5AuctionCloses:1, v5AuctionLife:8,
  v5AuctionOutsideLimit:4, v5AuctionInside:2, v5ImbRatio:3, v5ImbRows:3,
  v5ImbMin:0, v5ImbDiagonal:true, v5ImbAllowZero:false,
});
const S = flowSettings;
const day = 86400000;
export const rawFrames = ['5','15','60'];
export const flowState = () => ({last:null, close:null, ranges:[], sessions:null, deltas:[],
  cvdBars:[], swings:[], traps:{}, auction:null, accepts:[], raw:null, status:null});

const push = (list,value,max) => { if (list.length === max) list.shift(); list.push(value); };
export const mean = rows => rows.reduce((a,b)=>a+b,0)/rows.length || 0;

function refCandidate(references, close, side) {
  let best = null;
  for (const row of references) {
    if (side*(row.price-close) >= 0 && (!best || side*(row.price-best.price) < 0)) best = row;
  }
  return best;
}

function traps(s,b,at,previous,atr,tick,tape,references,emit) {
  for (const attack of [1,-1]) {
    const p = s.traps[attack];
    if (p) {
      p.age++;
      if (p.age > S.v5TrapLife || attack*(b.c-p.extreme) > p.allowance) {
        delete s.traps[attack];
        continue;
      }
      const reclaimed = attack*(b.c-p.price) < 0;
      if (!p.failureAt && (reclaimed || attack*(b.c-p.last) <= 0)) p.failureAt = at;
      if (reclaimed) {
        emit('trapped_trader','delayed',{...p,side:-attack,lo:p.price,hi:p.price});
        delete s.traps[attack];
      } else {
        if (attack*(b.c-p.price) > 0) p.outside++;
        p.last = b.c;
      }
      continue;
    }
    const ref = refCandidate(references,previous,attack);
    if (!ref || !tape.rows?.length || ref.at > b.ts) continue;
    const extreme = attack > 0 ? b.h : b.l;
    if (attack*(extreme-ref.price) < Math.max(tick,atr*S.v5TrapPenetration)) continue;
    const own = attack > 0 ? 1 : 2, opposite = 3-own;
    let qty = 0, opposing = 0;
    for (const row of tape.rows) {
      if (attack*(row[0]*tape.step-ref.price) > 0) {
        qty += row[own]; opposing += row[opposite];
      }
    }
    const total = attack > 0 ? tape.buy : tape.sell;
    const share = total > 0 ? qty/total : 0;
    if (qty <= 0 || qty < S.v5TrapMinQty || qty < opposing*S.v5TrapRatio || share < S.v5TrapShare) continue;
    const next = {originAt:b.ts, referenceAt:ref.at, referenceSource:ref.source, startAt:at, price:ref.price,
      last:b.c, extreme, allowance:Math.max(tick,atr*S.v5TrapAllowance), strength:share,
      age:0, failureAt:null, outside:attack*(b.c-ref.price) > 0 ? 1 : 0};
    if (attack*(b.c-ref.price) < 0) {
      emit('trapped_trader','same_candle',{...next,failureAt:at,side:-attack,lo:next.price,hi:next.price});
    } else s.traps[attack] = next;
  }
}

const inside = (value, price) => price > value.lo && price < value.hi;
function auction(s,b,at,previous,tick,value,emit) {
  function finish(p,stage) {
    const f = p.frozen;
    const fields = {originAt:p.originAt, referenceAt:f.at, startAt:p.startAt, failureAt:at,
      side:-p.attack, lo:f.lo, hi:f.hi, strength:p.depth, outside:p.outside};
    emit('auction',stage,fields);
    push(s.accepts,{...fields, remaining:S.v5AuctionInside},12);
  }
  s.accepts = s.accepts.filter(p => {
    if (at <= p.failureAt || !inside(p,b.c)) return false;
    if (--p.remaining > 0) return true;
    emit('auction','inside_acceptance',p);
    return false;
  });
  const p = s.auction;
  if (p) {
    const f = p.frozen, attack = p.attack;
    p.age++;
    const opposite = attack > 0 ? b.c <= f.lo : b.c >= f.hi;
    if (opposite || p.age > S.v5AuctionLife) s.auction = null;
    else if (inside(f,b.c)) {
      if (p.outside >= S.v5AuctionCloses) finish(p,'failed');
      s.auction = null;
    } else {
      const edge = attack > 0 ? f.hi : f.lo;
      if (attack*(b.c-edge) > 0) p.outside++;
      p.depth = Math.max(p.depth, attack*((attack > 0 ? b.h : b.l)-edge)/tick);
      if (p.outside >= Math.max(S.v5AuctionCloses+1,S.v5AuctionOutsideLimit)) s.auction = null;
    }
    return;
  }
  if (!value || value.at > b.ts || value.hi <= value.lo || previous < value.lo || previous > value.hi) return;
  const above = b.h-value.hi, below = value.lo-b.l, distance = S.v5AuctionTicks*tick;
  if ((above >= distance) === (below >= distance)) return;
  const attack = above >= distance ? 1 : -1;
  const next = {originAt:b.ts,startAt:at,frozen:value,attack,age:0,
    depth:Math.max(above,below)/tick, outside:attack*(b.c-(attack>0 ? value.hi : value.lo)) > 0 ? 1 : 0};
  if (inside(value,b.c)) finish(next,'value_rejection');
  else if (attack > 0 ? b.c > value.lo : b.c < value.hi) s.auction = next;
}

function cvd(s,b,width,at,tape,emit) {
  const start = Math.floor(b.ts/day)*day;
  if (s.sessions?.start !== start) {
    s.sessions = {start,total:0,known:b.ts === start};
    s.cvdBars = []; s.swings = [];
  }
  if (tape.coverage !== 'RECONCILED') {
    s.sessions.known = false;
    s.cvdBars = []; s.swings = []; s.deltas = [];
    return;
  }
  const delta = tape.buy-tape.sell;
  push(s.deltas,delta,S.pfCvdLength);
  if (!s.sessions.known) return;
  s.sessions.total += delta;
  push(s.cvdBars,{ts:b.ts,h:b.h,l:b.l,cvd:s.sessions.total},S.v5DivLeft+S.v5DivRight+1);
  const p = pivots(s.cvdBars,S.v5DivLeft,S.v5DivRight);
  if (p.ts == null) return;
  for (const [side,price] of [[-1,p.hi],[1,p.lo]]) {
    if (price == null) continue;
    const value = s.cvdBars[S.v5DivLeft].cvd;
    const prior = s.swings.findLast(a => a.side === side && p.ts-a.ts >= width*S.v5DivMin &&
      p.ts-a.ts <= width*S.v5DivMax);
    if (prior && side*(prior.price-price) > 0 && side*(value-prior.value) > 0) {
      emit('cvd_divergence','confirmed',{side,originAt:p.ts,referenceAt:prior.ts,
        lo:Math.min(price,prior.price),hi:Math.max(price,prior.price),strength:value-prior.value});
    }
    push(s.swings,{ts:p.ts,side,price,value},48);
  }
}

export function stacked(tape,b,emit) {
  const rows = tape.rows;
  if (!rows?.length) return;
  for (const side of [1,-1]) {
    let best = null, run = null;
    for (let i=0; i<rows.length; i++) {
      const [bin,buy,sell] = rows[i];
      const diagonal = rows[i-side];
      const qty = side > 0 ? buy : sell;
      const opposing = diagonal?.[0] === bin-side ? diagonal[side > 0 ? 2 : 1] : 0;
      if (!(qty > 0 && qty >= S.v5ImbMin && opposing > 0 && qty/opposing >= S.v5ImbRatio)) {
        run = null;
        continue;
      }
      const ratio = qty/opposing;
      if (run?.hi === bin-1) { run.hi = bin; run.count++; run.minimum = Math.min(run.minimum,ratio); }
      else run = {lo:bin,hi:bin,count:1,minimum:ratio};
      if (!best || run.count > best.count) best = {...run};
    }
    if (best?.count >= S.v5ImbRows) emit('stacked_imbalance','diagonal',{
      side,originAt:b.ts,lo:best.lo*tape.step,hi:best.hi*tape.step,
      rows:best.count,minimumRatio:best.minimum,binSize:tape.step});
  }
}

export function bandQty(tape,lo,hi,tick,attack) {
  const span = tape.step <= tick*1.000001 ? 0 : tape.step, eps = tick*1e-6;
  const own = attack > 0 ? 1 : 2, opposite = 3-own;
  const anyLo = span === 0 ? lo-eps : lo-span+eps;
  let inner = 0, outer = 0, opposing = 0, peak = null, max = 0, count = 0;
  for (const row of tape.rows) {
    const price = row[0]*tape.step;
    if (price >= anyLo && price <= hi+eps) { outer += row[own]; opposing += row[opposite]; }
    if (price >= lo-eps && price <= hi-span+eps && hi-span >= lo) {
      count++; inner += row[own];
      if (row[own] > max) { max = row[own]; peak = price+span*0.5; }
    }
  }
  return {span,inner,outer,opposing,peak,count};
}

const rawState = () => ({ranges:[],buy:[],sell:[],top:[],bottom:[],buyRun:0,sellRun:0,close:null});
function raw(s,b,tick,tape,emit) {
  if (!tape.rows?.length || tape.buy+tape.sell <= 0) { s.raw = null; return 'UNAVAILABLE'; }
  const x = s.raw ??= rawState();
  const range = b.h-b.l, tr = trueRange(b,x.close ?? b.o), atr = mean(x.ranges);
  const buyMean = x.buy.length === S.v4Baseline ? mean(x.buy) : 0;
  const sellMean = x.sell.length === S.v4Baseline ? mean(x.sell) : 0;
  const ready = buyMean > 0 && sellMean > 0 && x.ranges.length === 14 && atr > 0 &&
    x.top.length === S.v4Baseline && x.bottom.length === S.v4Baseline;
  if (range > 0) {
    const size = range*S.v4Band/100, clv = 100*(b.c-b.l)/range;
    for (const attack of [-1,1]) {
      const lo = attack > 0 ? b.h-size : b.l, hi = attack > 0 ? b.h : b.l+size;
      const band = bandQty(tape,lo,hi,tick,attack);
      const series = attack > 0 ? x.top : x.bottom;
      const baseline = mean(series);
      const ratio = baseline > 0 ? band.inner/baseline : 0;
      const progress = atr > 0 ? Math.max(0,attack*(b.c-b.o),attack*(b.c-(x.close ?? b.o)))/atr : Infinity;
      const away = attack > 0 ? 100-clv : clv;
      const wick = 100*(attack > 0 ? b.h-Math.max(b.o,b.c) : Math.min(b.o,b.c)-b.l)/range;
      const delta = band.inner-band.opposing;
      const total = band.inner+band.opposing, whole = attack > 0 ? tape.buy : tape.sell;
      const concentration = whole > 0 ? 100*band.inner/whole : 0;
      if (ready && band.peak != null && size >= band.span && ratio >= S.v4Moderate &&
          progress <= S.v4Progress && delta > 0 && 100*delta >= S.v4DeltaShare*total &&
          away >= S.v4Rejection && wick >= S.v4Wick && concentration >= S.v4Concentration) {
        emit('raw_absorption','confirmed',{side:-attack,originAt:b.ts,lo:band.peak,hi:band.peak,
          bandLo:lo,bandHi:hi,grade:ratio >= S.v4Extreme ? 3 : ratio >= S.v4Strong ? 2 : 1,
          ratio,concentration,progress,clv,binSize:tape.step,edgeRows:band.count,edgeQty:band.inner,
          opposingCeiling:band.opposing,deltaLowerBound:delta,repeat:attack>0 ? x.buyRun : x.sellRun});
      }
      push(series,band.outer,S.v4Baseline);
    }
  } else { x.top = []; x.bottom = []; }
  x.buyRun = buyMean > 0 && tape.buy >= buyMean*1.1 && tape.buy > tape.sell ? Math.min(x.buyRun+1,20) : 0;
  x.sellRun = sellMean > 0 && tape.sell >= sellMean*1.1 && tape.sell > tape.buy ? Math.min(x.sellRun+1,20) : 0;
  push(x.buy,tape.buy,S.v4Baseline); push(x.sell,tape.sell,S.v4Baseline); push(x.ranges,tr,14);
  x.close = b.c;
  return ready && range > 0 ? 'READY' : 'WARMUP';
}

export function flowClose(s,b,width,t,tick,tape,refs,emit) {
  if (s.last != null && b.ts <= s.last) return;
  const contiguous = s.last != null && b.ts === s.last+width;
  if (!contiguous) Object.assign(s,flowState());
  const at = b.ts+width, previous = s.close ?? b.o;
  const atr = s.ranges.length ? mean(s.ranges) : Math.max(tick,b.h-b.l);
  if (contiguous) traps(s,b,at,previous,atr,tick,tape,refs.references,emit);
  auction(s,b,at,previous,tick,contiguous ? refs.value : null,emit);
  cvd(s,b,width,at,tape,emit);
  stacked(tape,b,emit);
  const rawStatus = rawFrames.includes(t) ? raw(s,b,tick,tape,emit) : 'OUTSIDE_MMT_RAW_FRAMES';
  s.status = {at,coverage:tape.coverage,reason:tape.reason ?? null,footprint:tape.footprint,
    minuteCount:tape.minuteCount,binSize:tape.step ?? null,rawAbsorption:rawStatus,auctionReference:refs.value?.at ?? null,
    delta:tape.coverage === 'RECONCILED' ? tape.buy-tape.sell : null,
    rollingCvd:s.deltas.length ? s.deltas.reduce((a,v)=>a+v,0) : null,
    sessionCvd:s.sessions?.known ? s.sessions.total : null};
  push(s.ranges,trueRange(b,previous),14);
  s.last = b.ts;
  s.close = b.c;
}
