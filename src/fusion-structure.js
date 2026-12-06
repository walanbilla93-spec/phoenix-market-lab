// Phoenix Fusion 0.8.1, pfBreak/pfPivots through pfStructureClose and pf71SRLife.
export const structureSettings = Object.freeze({
  swingLeft: 2, swingRight: 2, majorLeft: 5, majorRight: 5, atrBars: 14,
  equalTolerance: 0.05, fvgAtrMin: 0.15, fvgDisplacement: 1, zoneLimit: 3,
  obBody: false, obDisplacement: 1, obLookback: 8, activeLevels: 2,
  srHalfAtr: 0.2, srAge: 120,
});
const S = structureSettings;

const swing = () => ({bias: 0, hi: null, lo: null, protected: null, lastBreak: null});
export function structureState() {
  return {last: null, close: null, recent: [], major: swing(), minor: swing(), atr: 0, seed: 0,
    run: 0, levels: [], pools: [], zones: [], sr: [], opposite: {}, lastOb: {}, lastFvg: {},
    leg: null, range: null};
}

export function trueRange(b, previous) {
  return Math.max(b.h - b.l, Math.abs(b.h - previous), Math.abs(b.l - previous));
}

// CVD uses strict comparisons in script. Native ta.pivotHigh/Low tie handling needs a native fixture.
export function pivots(bars, left, right) {
  const window = bars.slice(-left-right-1);
  if (window.length !== left+right+1) return {};
  const p = window[left];
  const others = window.filter((_, i) => i !== left);
  return {ts:p.ts, hi:others.every(b => p.h > b.h) ? p.h : null,
    lo:others.every(b => p.l < b.l) ? p.l : null};
}

function cross(previous, close, anchor, side, continuation) {
  return previous != null && anchor && !(continuation && anchor.taken) &&
    side*(previous-anchor.price) <= 0 && side*(close-anchor.price) > 0;
}

export function swingBreak(s, previous, close, at) {
  const reversalUp = s.bias < 0, reversalDown = s.bias > 0;
  const upper = reversalUp ? s.protected : s.hi;
  const lower = reversalDown ? s.protected : s.lo;
  const up = cross(previous, close, upper, 1, !reversalUp);
  if (!up && !cross(previous, close, lower, -1, !reversalDown)) return null;
  const side = up ? 1 : -1;
  const anchor = up ? upper : lower;
  const opposite = up ? s.lo : s.hi;
  const traveling = up ? s.hi : s.lo;
  const stage = s.bias === 0 ? 'initial_break' : s.bias === side ? 'BOS' : 'MSS';
  if (s.bias !== side || s.lastBreak == null || (opposite && opposite.originAt >= s.lastBreak)) {
    s.protected = opposite && {...opposite};
  }
  if (traveling && side*(close-traveling.price) > 0) traveling.taken = true;
  s.bias = side;
  s.lastBreak = at;
  return {stage, side, originAt:anchor.originAt, referenceAt:anchor.confirmedAt,
    lo:anchor.price, hi:anchor.price};
}

function applyPivot(s, key, price, ts, at) {
  if (price != null) s[key] = {price, originAt:ts, confirmedAt:at,
    taken:s[key]?.price === price && s[key].taken};
}

const bounds = e => ({originAt:e.originAt, referenceAt:e.confirmedAt, lo:e.lo, hi:e.hi, side:e.side});
const levelBounds = e => bounds({...e, lo:e.price, hi:e.price});

function addLevel(s, scope, side, price, originAt, at, tick, emit) {
  const same = s.levels.filter(x => x.scope === scope && x.side === side && !x.ended);
  if (same.length >= S.activeLevels) {
    same[0].ended = at;
    emit('structure_level', 'retired', {...levelBounds(same[0]), scope});
  }
  if (s.levels.length === 48) s.levels.shift();
  const anchor = {scope, side, price, originAt, confirmedAt:at, ended:null, consumed:false};
  s.levels.push(anchor);
  emit('structure_level', 'created', {...levelBounds(anchor), scope});
  if (s.atr > 0) {
    const half = Math.max(tick, s.atr*S.srHalfAtr);
    const band = {...anchor, lo:price-half, hi:price+half, inside:false, mitigation:0, touches:0, interactions:0, sweeps:0};
    if (s.sr.length === 48) s.sr.shift();
    s.sr.push(band);
    emit('sr_band', 'created', {...bounds(band), scope});
  }
}

function addPool(s, side, price, originAt, at, tick, emit) {
  const same = s.pools.find(p => !p.ended && p.side === side && Math.abs(price-p.price) <= p.tolerance);
  if (same) {
    same.hits = Math.min(12, same.hits+1);
    if (same.hits === 2) {
      same.equalConfirmedAt = at;
      emit('liquidity_pool', side > 0 ? 'equal_high' : 'equal_low', {...levelBounds(same), tolerance:same.tolerance});
    }
    return;
  }
  if (s.pools.length === 16) s.pools.shift();
  const pool = {price, side, originAt, confirmedAt:at, ended:null, hits:1,
    tolerance:Math.max(tick, s.atr*S.equalTolerance)};
  s.pools.push(pool);
  emit('liquidity_pool', 'created', {...levelBounds(pool), tolerance:pool.tolerance});
}

function addZone(s, family, side, lo, hi, originAt, at, qualified, emit) {
  const same = s.zones.filter(z => z.family === family && !z.ended);
  if (same.length >= S.zoneLimit) {
    same[0].ended = at;
    emit(family, 'retired', bounds(same[0]));
  }
  if (s.zones.length === 24) s.zones.shift();
  const zone = {family, side, lo, hi, originAt, confirmedAt:at, qualified, ended:null, mitigation:0};
  s.zones.push(zone);
  emit(family, 'created', {...bounds(zone), qualified});
}

function updateRanges(s, majorBreak, pivot, b, at, width, emit) {
  if (s.range && (b.c > s.range.hi || b.c < s.range.lo)) {
    emit('dealing_range', 'invalidated', s.range);
    s.range = s.leg = null;
  }
  if (majorBreak) {
    if (s.range) emit('dealing_range', 'replaced', s.range);
    s.range = null;
    s.leg = s.major.protected && {at, anchor:s.major.protected.price, originAt:s.major.protected.originAt,
      close:b.c, side:majorBreak.side};
  }
  const leg = s.leg;
  if (!leg) return;
  if (leg.side*(b.c-leg.anchor) < 0) { s.leg = null; return; }
  if (s.range || pivot.ts == null || pivot.ts <= leg.originAt || pivot.ts+width < leg.at) return;
  const price = leg.side > 0 ? pivot.hi : pivot.lo;
  if (price == null || leg.side*(price-leg.close) < 0 || leg.side*(price-leg.anchor) <= 0 ||
      leg.side*(b.c-price) > 0) return;
  const lo = Math.min(price,leg.anchor), hi = Math.max(price,leg.anchor);
  s.range = {lo, hi, midpoint:(lo+hi)/2, side:leg.side, originAt:leg.originAt, referenceAt:leg.at,
    pivotAt:pivot.ts, rangeConfirmedAt:at};
  emit('dealing_range', 'confirmed', s.range);
}

function srLife(s, b, at, width, gap, emit) {
  for (const band of s.sr) {
    if (band.ended || band.confirmedAt > b.ts) continue;
    const stage = gap ? 'source_gap' : b.ts >= band.confirmedAt+width*S.srAge ? 'expired' : null;
    if (stage) {
      band.ended = b.ts;
      emit('sr_band', stage, {...bounds(band), endedAt:b.ts, scope:band.scope});
      continue;
    }
    const hit = b.l <= band.hi && b.h >= band.lo;
    const beyond = band.side > 0 ? b.c > band.hi : b.c < band.lo;
    if (hit) {
      const depth = band.side > 0 ? b.h-band.lo : band.hi-b.l;
      band.mitigation = Math.max(band.mitigation, Math.min(1, depth/(band.hi-band.lo)));
      band.interactions++;
      if (!band.inside) band.touches++;
      band.lastTouch = at;
      if (!beyond && (band.side > 0 ? b.h > band.hi : b.l < band.lo)) {
        band.sweeps++;
        band.lastSweep = at;
        emit('sr_band', 'swept', {...bounds(band), scope:band.scope});
      }
    }
    band.inside = hit;
    if (beyond) {
      band.ended = at;
      emit('sr_band', 'close_break', {...bounds(band), scope:band.scope});
    }
  }
}

export function structureClose(s, b, width, tick, emit) {
  if (s.last != null && b.ts <= s.last) return;
  const at = b.ts+width, gap = s.last != null && b.ts !== s.last+width;
  if (gap) {
    for (const [family, records] of [['structure_level',s.levels], ['liquidity_pool',s.pools], ['zone',s.zones]]) {
      for (const r of records) if (!r.ended) emit(r.family ?? family, 'source_gap',
        r.price == null ? bounds(r) : {...levelBounds(r), scope:r.scope});
    }
    if (s.range) emit('dealing_range', 'source_gap', s.range);
    srLife(s, b, at, width, true, emit);
    Object.assign(s, structureState());
  }
  const previous = s.close;
  s.last = b.ts;
  s.close = b.c;
  const tr = trueRange(b, previous ?? b.o);
  if (s.run < S.atrBars) {
    s.seed += tr;
    if (++s.run === S.atrBars) s.atr = s.seed/S.atrBars;
  } else s.atr = (s.atr*(S.atrBars-1)+tr)/S.atrBars;

  for (const row of s.levels) {
    if (row.ended) continue;
    const side = row.side;
    const wick = side*((side > 0 ? b.h : b.l)-row.price) > 0;
    const broken = side*(b.c-row.price) > 0;
    if ((wick || broken) && !row.consumed) emit('structure_level', 'consumed', {...levelBounds(row), scope:row.scope});
    row.consumed ||= wick || broken;
    if (broken) {
      row.ended = at;
      emit('structure_level', 'close_break', {...levelBounds(row), scope:row.scope});
    }
  }
  const minor = swingBreak(s.minor,previous,b.c,at), major = swingBreak(s.major,previous,b.c,at);
  if (major) emit('major', major.stage, major);
  if (minor) emit('minor', minor.stage, minor);

  for (const z of s.zones) {
    if (z.ended) continue;
    const penetration = (z.side > 0 ? z.hi-b.l : b.h-z.lo)/(z.hi-z.lo);
    const old = z.mitigation;
    z.mitigation = Math.max(old, Math.min(1, penetration));
    const invalid = z.family === 'order_block' && (z.side > 0 ? b.c < z.lo : b.c > z.hi);
    const stage = invalid ? 'invalidated' : z.mitigation >= 1 ? 'full' : old === 0 && z.mitigation > 0 ? 'partial' : null;
    if (invalid || z.mitigation >= 1) z.ended = at;
    if (stage) emit(z.family, stage, {...bounds(z), mitigation:z.mitigation, qualified:z.qualified});
  }
  srLife(s, b, at, width, false, emit);

  if (s.atr > 0 && s.recent.length >= 2) {
    const older = s.recent.at(-2), middle = s.recent.at(-1);
    for (const [side, lo, hi] of [[1,older.h,b.l],[-1,b.h,older.l]]) {
      if (hi > lo && hi-lo >= s.atr*S.fvgAtrMin) {
        addZone(s,'FVG',side,lo,hi,older.ts,at,side*(middle.c-middle.o) >= s.atr*S.fvgDisplacement,emit);
        s.lastFvg[side] = at;
      }
    }
  }
  for (const p of s.pools) {
    if (p.ended) continue;
    const edge = p.price+p.side*p.tolerance;
    const closed = p.side*(b.c-edge) > 0;
    const swept = !closed && p.side*((p.side > 0 ? b.h : b.l)-edge) > 0 &&
      p.side*((previous ?? b.c)-edge) <= 0;
    if (closed || swept) {
      p.ended = at;
      p.status = closed ? 'close_break' : 'swept';
      emit('liquidity_pool', p.status, {...levelBounds(p), side:swept ? -p.side : p.side,
        poolSide:p.side, hits:p.hits, tolerance:p.tolerance});
    }
  }
  const direction = Math.sign(b.c-b.o);
  const candidate = s.opposite[-direction];
  if (candidate && [minor,major].some(x => x?.side === direction) && s.atr > 0 &&
      Math.abs(b.c-b.o) >= s.atr*S.obDisplacement && candidate.ts !== s.lastOb[direction] &&
      b.ts-candidate.ts <= width*S.obLookback && candidate.hi > candidate.lo &&
      (direction > 0 ? b.c > candidate.hi : b.c < candidate.lo)) {
    const fvg = s.lastFvg[direction];
    addZone(s,'order_block',direction,candidate.lo,candidate.hi,candidate.ts,at,
      fvg > candidate.ts && at-fvg <= width*S.obLookback,emit);
    s.lastOb[direction] = candidate.ts;
  }
  if (direction) s.opposite[direction] = {ts:b.ts, hi:S.obBody ? Math.max(b.o,b.c) : b.h,
    lo:S.obBody ? Math.min(b.o,b.c) : b.l};
  s.recent.push({ts:b.ts,o:b.o,h:b.h,l:b.l,c:b.c});
  if (s.recent.length > Math.max(S.majorLeft+S.majorRight,S.swingLeft+S.swingRight)+1) s.recent.shift();
  const minorPivot = pivots(s.recent,S.swingLeft,S.swingRight), majorPivot = pivots(s.recent,S.majorLeft,S.majorRight);
  updateRanges(s,major,majorPivot,b,at,width,emit);
  for (const [scope,p] of [['minor',minorPivot],['major',majorPivot]]) {
    for (const [key,side] of [['hi',1],['lo',-1]]) {
      if (p[key] == null) continue;
      addLevel(s,scope,side,p[key],p.ts,at,tick,emit);
      if (scope === 'minor' && s.run === S.atrBars) addPool(s,side,p[key],p.ts,at,tick,emit);
      applyPivot(s[scope],key,p[key],p.ts,at);
    }
  }
}
