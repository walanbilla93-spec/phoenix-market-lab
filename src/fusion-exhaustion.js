// Phoenix Fusion 0.8.1 pf74Pattern, pf74AdvanceSide and pf74Step.
import {trueRange} from './fusion-structure.js';
import {mean} from './fusion-flow.js';

export const exhaustionSettings = Object.freeze({
  pf76ExhMethod:'Mean', baseline:50, activityBars:100, activityFloor:0.35,
  driveSamples:2, early:3, primary:5, extended:8, decline:0.70, relative:0.85,
  drive:0.55, progress:0.30, location:0.25, confirmBars:3,
});
const S = exhaustionSettings;
export const exhaustionFrames = Object.freeze({'1':['5','15'],'5':['5','15','60'],'15':['15'],'60':['60']});
export const exhaustionState = () => ({last:null,close:null,samples:[],pending:{},marks:{}});
const qty = (b,side) => side > 0 ? b.buy : b.sell;
const norm = (b,side) => side > 0 ? b.buyNorm : b.sellNorm;
const extreme = (b,side) => side > 0 ? b.h : b.l;
const share = (b,side) => side*(b.buy-b.sell)/(b.buy+b.sell);

function pattern(rows,b,side,tick,at,count,strong) {
  if (rows.length < count-1 || b.h-b.l < tick || b.atr <= 0 || side*b.move > S.progress*b.atr) return null;
  let n = 0, volume = 0, normalized = 0, imbalance = 0, fadeCount = 0, fade = 0;
  const price = extreme(b,side), tolerance = Math.max(tick,b.atr*S.location);
  let ref = price, origin = null;
  for (const p of rows.slice(1-count)) {
    const pNorm = norm(p,side), edge = extreme(p,side);
    if (pNorm >= 1.1 && share(p,side) >= .08 && side*p.move >= p.atr*S.drive) {
      origin ??= p.ts;
      ref = n === 0 || side*(edge-ref)>0 ? edge : ref;
      n++; volume += qty(p,side); normalized += pNorm; imbalance += share(p,side);
      fadeCount = fade = 0;
    } else if (n >= S.driveSamples && pNorm >= 0 && pNorm < normalized/n &&
        Math.abs(edge-ref) <= tolerance && side*p.move <= S.progress*b.atr) {
      fadeCount++; fade += pNorm;
    }
  }
  if (n < S.driveSamples || Math.abs(price-ref)>tolerance || norm(b,side)<0) return null;
  if (!(qty(b,side)<=volume/n*S.decline && norm(b,side)<=S.relative && share(b,side)<=imbalance/n-.06)) return null;
  const sustained = strong && fadeCount>0 && norm(b,side)<=fade/fadeCount &&
    side*(price-b.c)>=Math.max(tick,(b.h-b.l)*.20);
  return {originAt:origin,candidateAt:at,exhaustionConfirmedAt:sustained ? at : null,
    reference:ref,pivot:price,close:b.c,atr:b.atr,sampleBars:count,tier:sustained ? 2 : 1};
}

function best(rows,b,side,tick,at) {
  const primary = pattern(rows,b,side,tick,at,S.primary,true);
  if (primary?.tier === 2) return primary;
  const extended = pattern(rows,b,side,tick,at,S.extended,true);
  if (extended?.tier === 2) return extended;
  return pattern(rows,b,side,tick,at,S.early,false) ?? primary;
}

export function exhaustionClose(s,b,width,tick,tape,emit) {
  if (s.last != null && b.ts <= s.last) return;
  const at = b.ts+width;
  const record = (p,side,stage) => {
    const price = stage === 6 ? p.pivot : extreme(b,side);
    emit('exhaustion','stage_'+stage,{...p,side,lo:price,hi:price,
      exhaustionConfirmedAt:stage === 3 ? p.exhaustionConfirmedAt ?? at : p.exhaustionConfirmedAt,
      responseAt:stage === 3 ? at : null,invalidatedAt:stage >= 4 ? at : null});
  };
  const usable = tape.coverage === 'RECONCILED' && tape.buy+tape.sell > 0;
  if (!usable || (s.last != null && b.ts !== s.last+width)) {
    for (const side of [1,-1]) if (s.pending[side]) record(s.pending[side],side,6);
    Object.assign(s,exhaustionState());
  }
  s.last = b.ts;
  if (!usable) return;

  const rows = s.samples, count = rows.length, previous = s.close ?? b.o;
  const direction = rows.slice(-S.baseline);
  const buy = count >= S.baseline ? mean(direction.map(p=>p.buy)) : 0;
  const sell = count >= S.baseline ? mean(direction.map(p=>p.sell)) : 0;
  const bar = {ts:b.ts,h:b.h,l:b.l,c:b.c,move:b.c-previous,range:trueRange(b,previous),
    buy:tape.buy,sell:tape.sell,atr:count >= 14 ? mean(rows.slice(-14).map(p=>p.range)) : 0,
    buyNorm:buy>0 ? tape.buy/buy : 0,sellNorm:sell>0 ? tape.sell/sell : 0};

  if (count >= S.activityBars && bar.atr > 0) {
    const activity = mean(rows.map(p=>p.buy+p.sell));
    const active = bar.buy+bar.sell >= activity*S.activityFloor;
    for (const side of [1,-1]) {
      const p = s.pending[side], price = extreme(bar,side);
      if (p) {
        const renewed = side*(bar.c-p.pivot)>Math.max(tick,p.atr*S.progress);
        const away = -side*(bar.c-p.close)>=Math.max(tick*2,p.atr*.20);
        const response = active && away && share(bar,side)<=-.10 && -side*bar.move>=Math.max(tick,p.atr*.10);
        const deadline = p.candidateAt+width*S.confirmBars;
        if (renewed || at>deadline || (at===deadline && !response) || response) {
          record(p,side,renewed ? 4 : at>deadline || !response ? 5 : 3);
          delete s.pending[side];
        } else if (active && p.tier === 1 && Math.abs(price-p.pivot)<=Math.max(tick,p.atr*S.location)) {
          const stronger = best(rows,bar,side,tick,at);
          if (stronger?.tier === 2) {
            Object.assign(p,{tier:2,exhaustionConfirmedAt:at,sampleBars:stronger.sampleBars});
            record(p,side,2);
          }
        }
      } else if (active && (s.marks[side] == null || at>=s.marks[side]+width*S.extended)) {
        const found = best(rows,bar,side,tick,at);
        if (found) {
          s.pending[side] = found;
          s.marks[side] = at;
          record(found,side,found.tier);
        }
      }
    }
  }
  if (rows.length === S.activityBars) rows.shift();
  rows.push(bar);
  s.close = b.c;
}
