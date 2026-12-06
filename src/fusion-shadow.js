import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {TF,MIN,ms,validBar} from './config.js';
import {profileStarts} from './flow.js';
import {structureState,structureSettings,structureClose} from './fusion-structure.js';
import {flowState,flowClose,flowSettings,rawFrames} from './fusion-flow.js';
import {exhaustionState,exhaustionClose,exhaustionFrames,exhaustionSettings} from './fusion-exhaustion.js';
import {localState,localClose,localSettings} from './fusion-absorption.js';

export const ENGINE = 'phoenix-fusion-0.8.1-shadow.1';
const SCRIPT_SHA = 'b17f203589524d0de664689344cfd481174b854b4de77f7fafb9f44f80eb2dee';
const MAX_FOOTPRINT_ROWS = 2048;
const FRAME_LOOKBACK = 400;
export const SHADOW_SETTINGS = Object.freeze({structure:structureSettings,flow:flowSettings,
  exhaustion:exhaustionSettings,localAbsorption:localSettings,
  warmupBars:{minute:1500,other:FRAME_LOOKBACK},settingsOrigin:'Uploaded script defaults'});
const SETTINGS_ID = createHash('sha256').update(JSON.stringify(SHADOW_SETTINGS)).digest('hex');
const LIMITS = {
  prices:'Closed Bybit candles. MMT native ta.pivotHigh/Low ties are unverified, so the port uses strict extrema.',
  footprint:'Bybit trade bins reconciled with RC1 volume and turnover. MMT native rows and independent native range summaries are unavailable.',
  profiles:'Shared RC1 completed UTC daily and weekly value areas. MMT binning, native profile parity, HVN/LVN and custom sessions are unsupported.',
  localAbsorption:'Shared Bybit price rows and frozen bands. MMT native row-to-range equivalence and experimental X68 persistence are unsupported.',
  derivatives:'Existing Bybit close-aligned context only. MMT walls, native liquidation and OI/funding classifications are unsupported.',
  settings:'Frozen source defaults. MMT user overrides, display options, recorder alerts and A-D strategy are unsupported.',
};
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS fusion_shadow_runs(
    version TEXT PRIMARY KEY, settings TEXT NOT NULL, capture_from INTEGER NOT NULL,
    budget_used INTEGER NOT NULL DEFAULT 0, budget_stop INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS fusion_shadow_state(
    version TEXT NOT NULL, symbol TEXT NOT NULL, frame TEXT NOT NULL,
    last INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(version,symbol,frame)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS fusion_shadow_events(
    version TEXT NOT NULL, symbol TEXT NOT NULL, frame TEXT NOT NULL,
    confirmed_at INTEGER NOT NULL, id TEXT NOT NULL, detected_at INTEGER NOT NULL,
    candle_open INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(version,symbol,frame,confirmed_at,id)
  ) WITHOUT ROWID;
`;
const budgetBytes = (cfg) => Math.floor(Math.min(64,cfg.diskMB*.08)*1048576);

const WINDOW_SQL = `SELECT ts,buy,sell,turnover,quality,reason,bins
  FROM flow WHERE s=? AND ts>=? AND ts<? ORDER BY ts LIMIT 60`;

export function aggregateFlow(db,s,b,width,step,includeBins=true) {
  const end = b.ts+width;
  // Aggression-only frames use the same reconciled evidence without reading bin JSON.
  const sql=includeBins ? WINDOW_SQL : WINDOW_SQL.replace(',bins','');
  const rows = db.all(sql,s,b.ts,end);
  const missing = reason => ({coverage:'UNAVAILABLE',reason,footprint:'UNAVAILABLE',minuteCount:rows.length});
  if (rows.length !== width/MIN || rows.some((r,i)=>r.ts !== b.ts+i*MIN)) return missing('missing_finalized_minutes');
  const bad = rows.find(r=>r.quality!=='RECONCILED');
  if (bad) return missing(bad.reason || 'partial_minute');
  if (db.get("SELECT ts FROM candle_conflicts WHERE s=? AND t='1' AND ts>=? AND ts<? LIMIT 1",s,b.ts,end)) {
    return missing('minute_candle_conflict');
  }
  const buy = rows.reduce((v,r)=>v+r.buy,0), sell = rows.reduce((v,r)=>v+r.sell,0);
  if (![buy,sell].every(v=>Number.isFinite(v)&&v>=0)) return missing('invalid_shared_aggression');
  const turnover = rows.reduce((v,r)=>v+r.turnover,0);
  if (!Number.isFinite(turnover) || turnover<0 || Math.abs(buy+sell-b.v)>Math.max(1e-7,b.v*.0001) ||
      Math.abs(turnover-b.q)>Math.max(.001,b.q*.0002)) return missing('frame_volume_or_turnover_mismatch');
  const result = {coverage:'RECONCILED',footprint:'UNAVAILABLE',minuteCount:rows.length,buy,sell,step};
  if (!includeBins) return {...result,footprint:'NOT_USED_ON_SOURCE_FRAME'};
  if (!(step > 0)) return {...result,reason:'bin_size_missing'};
  if (!(buy+sell > 0)) return {...result,reason:'no_executed_volume'};
  const bins = new Map();
  for (const row of rows) {
    const minute = JSON.parse(row.bins);
    for (const [bin,buy,sell] of minute) {
      if (!Number.isSafeInteger(bin) || !Number.isFinite(buy) || !Number.isFinite(sell) || buy<0 || sell<0) {
        return {...result,reason:'invalid_shared_rows'};
      }
      if (!bins.has(bin) && bins.size===MAX_FOOTPRINT_ROWS) return {...result,reason:'footprint_row_cap'};
      const qty = bins.get(bin) ?? [0,0];
      qty[0] += buy; qty[1] += sell;
      bins.set(bin,qty);
    }
  }
  const sorted = [...bins].sort((a,b)=>a[0]-b[0]).map(([bin,qty])=>[bin,...qty]);
  const buySum = sorted.reduce((v,r)=>v+r[1],0), sellSum = sorted.reduce((v,r)=>v+r[2],0);
  if (Math.abs(buySum-buy)>Math.max(1e-8,buy*1e-9) ||
      Math.abs(sellSum-sell)>Math.max(1e-8,sell*1e-9)) return {...result,reason:'shared_rows_do_not_conserve_sides'};
  return {...result,rows:sorted,footprint:'BYBIT_RECONCILED_ROWS'};
}

function profileRefs(db,s,ts) {
  const starts = profileStarts(ts);
  function completed(kind,width) {
    const row = db.get(`SELECT asof,json_extract(data,'$.levels') levels
      FROM profiles WHERE s=? AND kind=? AND start=? AND asof=? AND json_extract(data,'$.complete')=1`,
      s,kind,starts[kind]-width,starts[kind]);
    if (row && db.get("SELECT ts FROM candle_conflicts WHERE s=? AND t='1' AND ts>=? AND ts<? LIMIT 1",
      s,starts[kind]-width,starts[kind])) return null;
    const levels = row?.levels ? JSON.parse(row.levels) : null;
    return levels && [levels.val,levels.vah,levels.poc].every(Number.isFinite) ?
      {...levels,start:starts[kind]-width,at:row.asof} : null;
  }
  return {daily:completed('DAY',1440*MIN),weekly:completed('WEEK',10080*MIN)};
}

function flowReferences(structure,profiles,b,previous) {
  const references = [];
  if (previous == null) return {references,value:null};
  for (const l of structure.levels) {
    if (!l.ended && l.confirmedAt<=b.ts) references.push({price:l.price,at:l.confirmedAt,source:'fusion_structure'});
  }
  for (const p of [profiles.daily,profiles.weekly]) {
    if (p && p.at<=b.ts) for (const key of ['val','poc','vah']) {
      references.push({price:p[key],at:p.at,source:'rc1_completed_profile'});
    }
  }
  const daily = profiles.daily;
  return {references,value:daily ? {lo:daily.val,hi:daily.vah,at:daily.at} : null};
}

function snapshot(s) {
  const x = s.structure;
  return {last:x.last,close:x.close,atr:x.atr,major:x.major,minor:x.minor,range:x.range,
    rangePosition:x.range ? (x.close-x.range.lo)/(x.range.hi-x.range.lo) : null,
    levels:x.levels.filter(v=>!v.ended),pools:x.pools.filter(v=>!v.ended),
    zones:x.zones.filter(v=>!v.ended),sr:x.sr.filter(v=>!v.ended),
    flow:s.flow?.status ?? null,localAbsorption:s.local?.status ?? null,
    exhaustion:s.exhaustion ? {priorSamples:s.exhaustion.samples.length,last:s.exhaustion.last,
      chartFrames:exhaustionFrames[s.frame],coverage:s.exhaustion.coverage ?? null} : null,
    quarantine:s.quarantine ?? null};
}

function initial(t) {
  return {frame:t,structure:structureState(),flow:rawFrames.includes(t) ? flowState() : null,
    local:rawFrames.includes(t) ? localState() : null,
    exhaustion:exhaustionFrames[t] ? exhaustionState() : null};
}

export class FusionShadow {
  constructor(db,cfg) {
    this.db=db; this.cfg=cfg; this.status='DISABLED'; this.error=null; this.throttle=null; this.nextFrame=new Map();
    this.budget=budgetBytes(cfg);
  }

  start(now=Date.now()) {
    try {
      if (this.cfg.fusionShadow) {
        this.db.db.exec(SCHEMA);
        this.db.run('INSERT OR IGNORE INTO fusion_shadow_runs(version,settings,capture_from) VALUES(?,?,?)',
          ENGINE,SETTINGS_ID,now);
      } else if (!this.db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='fusion_shadow_runs'")) return;
      this.run = this.db.get('SELECT * FROM fusion_shadow_runs WHERE version=?',ENGINE);
      if (this.run && this.run.settings !== SETTINGS_ID) throw Error('Shadow settings differ from the stored revision');
      if (this.cfg.fusionShadow) this.status = this.run.budget_stop ? 'BUDGET_REACHED' : 'ACTIVE';
    } catch (e) {
      this.fail(e);
    }
  }

  fail(e) {
    this.status='PAUSED_AFTER_ERROR';
    this.error=String(e.message).slice(0,240);
    console.error('Fusion shadow paused:',this.error);
  }

  health() {
    return {engine:ENGINE,sourceScriptSha256:SCRIPT_SHA,settingsId:SETTINGS_ID,
      status:this.status,error:this.error,throttle:this.throttle,captureFrom:this.run?.capture_from ?? null,
      budgetBytes:this.budget,budgetUsed:this.run?.budget_used ?? 0,settings:SHADOW_SETTINGS,limits:LIMITS};
  }

  report(symbol,frame,limit,before=null) {
    const state = this.run && this.db.get('SELECT data,last FROM fusion_shadow_state WHERE version=? AND symbol=? AND frame=?',
      ENGINE,symbol,frame);
    const rows = this.run ? this.db.all(`SELECT id,confirmed_at,detected_at,candle_open,data
      FROM fusion_shadow_events WHERE version=? AND symbol=? AND frame=? AND (confirmed_at,id)<(?,?)
      ORDER BY confirmed_at DESC,id DESC LIMIT ?`,
      ENGINE,symbol,frame,before?.at ?? Number.MAX_SAFE_INTEGER,before?.id ?? '',limit+1)
      .map(r=>({id:r.id,confirmedAt:r.confirmed_at,detectedAt:r.detected_at,
        candleOpen:r.candle_open,...JSON.parse(r.data)})) : [];
    const more=rows.length>limit;
    if (more) rows.pop();
    const last=rows.at(-1);
    let knownConflict = null;
    if (state) {
      const start = state.last-(SHADOW_SETTINGS.warmupBars[frame==='1' ? 'minute' : 'other']-1)*ms(frame);
      knownConflict = this.db.get('SELECT max(ts) ts FROM candle_conflicts WHERE s=? AND t=? AND ts>=? AND ts<=?',
        symbol,frame,start,state.last).ts;
    }
    const shared=state ? this.marketContext(symbol,state.last+ms(frame)) : null;
    return {...this.health(),symbol,frame,state:state ? snapshot(JSON.parse(state.data)) : null,sharedBybitContext:shared,knownConflict,rows,nextCursor:more ? last.confirmedAt+'-'+last.id : null};
  }

  marketContext(symbol,at) {
    const row=this.db.get(`SELECT ts,oi,funding,book,
      json_extract(meta,'$.tickerAsOf') tickerAt,json_extract(meta,'$.bookAsOf') bookAt,
      json_extract(meta,'$.liquidationCoverage') liquidationCoverage,
      json_extract(meta,'$.liquidation.count') liquidationCount,
      json_extract(meta,'$.liquidation.notional') liquidationBankruptcyNotional
      FROM flow WHERE s=? AND ts=?`,symbol,at-MIN);
    return row ? {...row,asOf:at,source:'RC1_FINALIZED_BYBIT_MINUTE'} : null;
  }

  tick(symbol,cutoff,now=Date.now()) {
    if (this.status !== 'ACTIVE') return 0;
    try {
      // Reserve disk for the primary collector. Recheck it on each scheduled shadow batch.
      this.throttle=this.db.size()>=this.cfg.diskMB*1048576*.85 ? 'DISK_HEADROOM' :
        process.memoryUsage().rss>=384*1048576 ? 'RSS_HEADROOM' : null;
      if (this.throttle) return 0;
      const i = this.db.meta('instrument:'+symbol);
      if (!(i?.tick>0)) return 0;
      const start = performance.now();
      let processed = 0;
      let frame=this.nextFrame.get(symbol) ?? 0;
      for (let n=0;n<TF.length;n++) {
        processed += this.processFrame(symbol,TF[frame],cutoff,now,i);
        frame=(frame+1)%TF.length;
        if (this.status !== 'ACTIVE' || performance.now()-start>12) break;
      }
      this.nextFrame.set(symbol,frame);
      return processed;
    } catch(e) {
      this.fail(e);
      return 0;
    }
  }

  processFrame(symbol,t,cutoff,now,inst) {
    const width=ms(t), db=this.db, start=this.run.capture_from;
    const cursor = db.get('SELECT last FROM fusion_shadow_state WHERE version=? AND symbol=? AND frame=?',ENGINE,symbol,t);
    const warm = t === '1' ? SHADOW_SETTINGS.warmupBars.minute : FRAME_LOOKBACK;
    const last = cursor?.last ?? Math.floor(start/width)*width-(warm+1)*width;
    const bars = db.all('SELECT * FROM candles WHERE s=? AND t=? AND ts>? AND ts<=? ORDER BY ts LIMIT 12',
      symbol,t,last,cutoff-width);
    if (!bars.length) return 0;
    const prior = cursor && db.get('SELECT data FROM fusion_shadow_state WHERE version=? AND symbol=? AND frame=?',ENGINE,symbol,t);
    let state = prior ? JSON.parse(prior.data) : initial(t);
    const pending = [];
    const recentConflict = cursor && db.get(`SELECT ts FROM candle_conflicts
      WHERE s=? AND t=? AND ts BETWEEN ? AND ? AND firstSeen>? AND firstSeen<=? LIMIT 1`,
      symbol,t,last-(warm-1)*width,last,state.checkedAt ?? 0,now);
    const closedMinuteConflict = cursor && state.exhaustion && t!=='1' && db.get(`SELECT ts FROM candle_conflicts
      WHERE s=? AND t='1' AND ts>=? AND ts<? AND firstSeen>? AND firstSeen<=? LIMIT 1`,
      symbol,last-100*width,last+width,state.checkedAt ?? 0,now);
    state.checkedAt=now;
    const late = db.meta('late:'+symbol);
    const watermark = state.exhaustion && db.get('SELECT max(ts) last FROM flow WHERE s=?',symbol).last;
    let n=0;
    const started=performance.now();
    for (const b of bars) {
      const at=b.ts+width;
      // Give shared finalization time to catch up. Old missing minutes remain explicitly unavailable.
      if (!this.cfg.demo && state.exhaustion && at>=start && now<at+3*MIN && (watermark ?? -1)<at-MIN) break;
      const bad = !validBar(b,t) || db.get('SELECT ts FROM candle_conflicts WHERE s=? AND t=? AND ts=?',symbol,t,b.ts);
      const emit = (family,stage,fields,provenance) => {
        if (b.ts<start) return;
        const id=createHash('sha256').update(JSON.stringify([ENGINE,symbol,t,at,family,stage,fields.scope,
          fields.side,fields.originAt,fields.referenceAt,fields.lo,fields.hi])).digest('hex').slice(0,32);
        pending.push({id,at,open:b.ts,data:JSON.stringify({...fields,family,stage,engine:ENGINE,
          settingsId:SETTINGS_ID,provenance,candleSource:b.source})});
      };
      const structureEmit = (f,z,d)=>emit(f,z,d,'BYBIT_CLOSED_OHLC');
      if (!n && recentConflict) {
        state=initial(t);
        state.quarantine=recentConflict.ts;
        state.checkedAt=now;
        structureEmit('source','prior_candle_quarantined',{originAt:recentConflict.ts,side:0});
      }
      if (!n && !recentConflict && state.exhaustion && (closedMinuteConflict ||
          (Number.isFinite(late) && late!==state.checkedLate && late>=last-100*width && late<last+width))) {
        const resetAt=closedMinuteConflict?.ts ?? late;
        if (state.flow) state.flow=flowState();
        if (state.local) state.local=localState();
        state.exhaustion=exhaustionState();
        emit('source','prior_flow_quarantined',{originAt:resetAt,side:0},'BYBIT_FLOW_QUALITY');
      }
      state.checkedLate=late;
      if (bad) {
        state=initial(t);
        state.quarantine=b.ts;
        state.checkedAt=now;
        structureEmit('source','candle_quarantined',{originAt:b.ts,side:0,reason:'Invalid or conflicting closed candle'});
      } else {
        const tape = state.exhaustion && (late>=b.ts && late<at ?
          {coverage:'UNAVAILABLE',reason:'late_trade_reported',footprint:'UNAVAILABLE',minuteCount:null} :
          aggregateFlow(db,symbol,b,width,inst.step,!!state.flow));
        if (state.flow) {
          const profiles=profileRefs(db,symbol,b.ts);
          const refs=flowReferences(state.structure,profiles,b,state.flow.close);
          const flowEmit=(f,z,d)=>emit(f,z,d,
            f==='auction' ? 'BYBIT_RC1_COMPLETED_VALUE_AREA' :
            f==='cvd_divergence' ? 'BYBIT_RECONCILED_SESSION_AGGRESSION' :
            'BYBIT_TRADE_BINS_MMT_PARITY_UNVERIFIED');
          let history;
          const loadHistory=(count)=>history ??= this.priorFlow(symbol,t,b.ts,width,inst.step,count,late);
          localClose(state.local,b,width,inst.tick,tape,state.structure,profiles,loadHistory,flowEmit);
          flowClose(state.flow,b,width,t,inst.tick,tape,refs,flowEmit);
        }
        if (state.exhaustion) {
          exhaustionClose(state.exhaustion,b,width,inst.tick,tape,(f,z,d)=>emit(f,z,
            {...d,chartFrames:exhaustionFrames[t],coverage:tape.coverage},'BYBIT_RECONCILED_AGGRESSION'));
          state.exhaustion.coverage={status:tape.coverage,reason:tape.reason ?? null,minuteCount:tape.minuteCount};
        }
        structureClose(state.structure,b,width,inst.tick,structureEmit);
      }
      n++;
      if (performance.now()-started>8) break;
    }
    if (!n) return 0;
    // Bound append-only storage without pruning existing evidence. Budget and cursor commit with events.
    this.db.tx(()=>{
      const run = db.get('SELECT budget_used,budget_stop FROM fusion_shadow_runs WHERE version=?',ENGINE);
      const cost = pending.reduce((v,e)=>v+Buffer.byteLength(e.data)+512,0);
      if (run.budget_stop || run.budget_used+cost>this.budget) {
        db.run('UPDATE fusion_shadow_runs SET budget_stop=1 WHERE version=?',ENGINE);
        this.status='BUDGET_REACHED';
        return;
      }
      let spent=0;
      for (const e of pending) {
        const row=db.run('INSERT OR IGNORE INTO fusion_shadow_events VALUES(?,?,?,?,?,?,?,?)',
          ENGINE,symbol,t,e.at,e.id,now,e.open,e.data);
        if (row.changes) spent+=Buffer.byteLength(e.data)+512;
      }
      db.run('UPDATE fusion_shadow_runs SET budget_used=budget_used+? WHERE version=?',spent,ENGINE);
      db.run('INSERT OR REPLACE INTO fusion_shadow_state VALUES(?,?,?,?,?)',ENGINE,symbol,t,bars[n-1].ts,JSON.stringify(state));
      this.run.budget_used=run.budget_used+spent;
    });
    return this.status==='ACTIVE' ? n : 0;
  }

  priorFlow(symbol,t,ts,width,step,count,late) {
    const rows=[];
    for (let i=1;i<=count;i++) {
      const origin=ts-i*width;
      const bar=this.db.get('SELECT * FROM candles WHERE s=? AND t=? AND ts=?',symbol,t,origin);
      if (!bar || !validBar(bar,t) || (late>=origin && late<origin+width) ||
          this.db.get('SELECT ts FROM candle_conflicts WHERE s=? AND t=? AND ts=?',symbol,t,origin)) break;
      const prior=aggregateFlow(this.db,symbol,bar,width,step);
      if (!prior.rows?.length) break;
      rows.push({bar,prior});
    }
    return rows;
  }
}
