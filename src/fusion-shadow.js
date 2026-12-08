import {createHash} from 'node:crypto';
import {statfsSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {TF,MIN,ms,validBar} from './config.js';
import {profileStarts} from './flow.js';
import {structureState,structureSettings,structureClose} from './fusion-structure.js';
import {flowState,flowClose,flowSettings,rawFrames} from './fusion-flow.js';
import {exhaustionState,exhaustionClose,exhaustionFrames,exhaustionSettings} from './fusion-exhaustion.js';
import {localState,localClose,localSettings} from './fusion-absorption.js';
import {ENGINE,LEGACY_ENGINE,SCRIPT_SHA,VERSIONS,JOURNAL_SCHEMA,retention,controlAt,encode,encodeJSON,
  checkpointOverhead,eventCost,contextCost,account,observationId,priorContext,evidenceContext,shadowPage} from './fusion-journal.js';

export {ENGINE};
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
const MiB=1048576;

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

function interrupted(state,emit) {
  const local=state.local?.pending;
  if (local) emit('local_absorption','coverage_interrupted',{
    originAt:local.originAt,startedAt:local.started,supportedAt:local.supported,
    lo:local.zone.lo,hi:local.zone.hi,side:-local.side,poi:local.zone.kind,
    referenceAt:local.zone.confirmedAt??null,reason:'Prior input quarantined',
  },'BYBIT_FLOW_QUALITY');
  for (const [side,p] of Object.entries(state.exhaustion?.pending??{})) {
    emit('exhaustion','coverage_interrupted',{...p,side:Number(side),lo:p.pivot,hi:p.pivot,
      reason:'Prior input quarantined'},'BYBIT_FLOW_QUALITY');
  }
  if (state.flow) flowLifecycle({traps:state.flow.traps,auction:state.flow.auction},
    flowState(),null,0,(f,z,d)=>emit(f,z,d,'BYBIT_FLOW_QUALITY'),new Map());
}

function flowLifecycle(previous,next,b,width,emit,emissions) {
  const interrupted=!b||b.ts!==previous.last+width;
  const observed=(family,stage,originAt,side)=>[...emissions.values()].some(e=>
    e.family===family&&e.stage===stage&&e.originAt===originAt&&e.side===side);
  for (const side of [1,-1]) {
    const p=previous.traps[side], n=next.traps[side];
    if (!p&&n) emit('trapped_trader','candidate',{...n,side:-side,lo:n.price,hi:n.price});
    if (p&&p!==n&&!observed('trapped_trader','delayed',p.originAt,-side)) {
      emit('trapped_trader',interrupted?'coverage_interrupted':'unconfirmed',
        {...p,side:-side,lo:p.price,hi:p.price});
    }
  }
  const p=previous.auction,n=next.auction;
  const fields=a=>({originAt:a.originAt,startAt:a.startAt,referenceAt:a.frozen.at,
    lo:a.frozen.lo,hi:a.frozen.hi,side:-a.attack,outside:a.outside,strength:a.depth});
  if (n&&p!==n) emit('auction','candidate',fields(n));
  if (p&&p!==n&&!observed('auction','failed',p.originAt,-p.attack)) {
    emit('auction',interrupted?'coverage_interrupted':'unconfirmed',fields(p));
  }
}

export class FusionShadow {
  constructor(db,cfg) {
    this.db=db; this.cfg=cfg; this.status='DISABLED'; this.error=null; this.throttle=null; this.nextFrame=new Map();
    this.budget=Math.floor((cfg.shadowJournalMiB??Math.min(64,cfg.diskMB*.08))*MiB);
    this.checkpointBudget=Math.floor((cfg.shadowCheckpointMiB??Math.min(16,cfg.diskMB*.02))*MiB);
    this.physicalBudget=Math.floor(cfg.diskMB*.85*MiB);
    this.samples=[];
    this.checkpointBytes=0;
  }

  start(now=Date.now()) {
    try {
      const db=this.db;
      const exists = name => db.get("SELECT 1 present FROM sqlite_master WHERE type='table' AND name=?",name);
      const readRun = version => db.get('SELECT * FROM fusion_shadow_runs WHERE version=?',version);
      if (this.cfg.fusionShadow) {
        db.tx(()=>{
          db.db.exec(SCHEMA+JOURNAL_SCHEMA);
          const legacy=readRun(LEGACY_ENGINE);
          if (!readRun(ENGINE)) {
            if (legacy && legacy.settings!==SETTINGS_ID) throw Error('Shadow.1 settings differ from the implemented defaults');
            db.run('INSERT INTO fusion_shadow_runs(version,settings,capture_from) VALUES(?,?,?)',
              ENGINE,SETTINGS_ID,legacy?.capture_from??now);
            db.run('INSERT INTO fusion_shadow_state SELECT ?,symbol,frame,last,data FROM fusion_shadow_state WHERE version=?',
              ENGINE,LEGACY_ENGINE);
            db.run('INSERT INTO fusion_shadow_metadata VALUES(?,?)',ENGINE,
              JSON.stringify({...VERSIONS,settingsId:SETTINGS_ID,settings:SHADOW_SETTINGS,startedAt:now}));
          }
          const run=readRun(ENGINE);
          const meta=db.get('SELECT data FROM fusion_shadow_metadata WHERE version=?',ENGINE);
          if (run.settings!==SETTINGS_ID || JSON.parse(meta.data).implementationSha256!==VERSIONS.implementationSha256) {
            throw Error('Shadow.2 implementation or settings fingerprint changed');
          }
        });
      } else if (!exists('fusion_shadow_runs')) return;
      this.hasTables=true;
      this.hasJournal=!!exists('fusion_shadow_metadata');
      this.run=readRun(ENGINE);
      this.legacy=readRun(LEGACY_ENGINE);
      this.metadata=this.hasJournal && JSON.parse(db.get('SELECT data FROM fusion_shadow_metadata WHERE version=?',ENGINE)?.data??'null');
      this.checkpointBytes=db.get(`SELECT coalesce(sum(length(CAST(data AS BLOB))+?),0) bytes
        FROM fusion_shadow_state WHERE version=?`,checkpointOverhead,ENGINE).bytes;
      if (this.cfg.fusionShadow) this.status='ACTIVE';
      this.sampleStorage(now);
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
    const db=this.db, first=this.samples[0], last=this.samples.at(-1);
    const elapsed=last&&first ? last.at-first.at : 0;
    const rate = key => elapsed>=10*MIN ? (last[key]-first[key])*3600000/elapsed : null;
    const categories=this.hasJournal ? db.all('SELECT * FROM fusion_shadow_accounting ORDER BY category') : [];
    const gaps=this.hasJournal ? db.get(`SELECT count(*) total,coalesce(sum(resumed_at IS NULL),0) open,
      coalesce(sum(dropped),0) dropped FROM fusion_shadow_gaps`) : null;
    return {engine:ENGINE,sourceScriptSha256:SCRIPT_SHA,settingsId:SETTINGS_ID,
      status:this.status,error:this.error,throttle:this.throttle,captureFrom:this.run?.capture_from ?? null,
      budgetBytes:this.budget,budgetUsed:this.run?.budget_used ?? 0,
      recordingStatus:this.status==='ACTIVE' ?
        (this.run.budget_stop||this.run.budget_used>=this.budget ? 'BUDGET_REACHED' : this.throttle ? 'THROTTLED' : 'RECORDING') : this.status,
      checkpointBudgetBytes:this.checkpointBudget,checkpointUsedBytes:this.checkpointBytes,
      physicalShadowThrottleBytes:this.physicalBudget,physicalUsedBytes:db.size(),physicalFreeReserveBytes:200*MiB,
      growthWindowMinutes:elapsed/MIN,growthBytesPerHour:{journal:rate('journal'),checkpoint:rate('checkpoint'),physical:rate('physical')},
      legacyJournal:{chargedBytes:this.legacy?.budget_used??0,budgetReached:!!this.legacy?.budget_stop},
      categories,gaps,metadata:this.metadata??VERSIONS,settings:SHADOW_SETTINGS,limits:LIMITS};
  }

  sampleStorage(now=Date.now()) {
    this.samples.push({at:now,journal:this.run?.budget_used??0,checkpoint:this.checkpointBytes,physical:this.db.size()});
    while (this.samples.length>61 || this.samples[0].at<now-60*MIN) this.samples.shift();
  }

  export(symbol,frame,options) {
    return this.hasTables ? shadowPage(this.db,symbol,frame,options) : {rows:[],nextCursor:null};
  }

  gaps(symbol,frame,from=0,to=Number.MAX_SAFE_INTEGER,before=Number.MAX_SAFE_INTEGER) {
    if (!this.hasJournal) return {rows:[],nextBefore:null};
    const rows=this.db.all(`SELECT * FROM fusion_shadow_gaps WHERE symbol=? AND frame=?
      AND through_at>=? AND from_at<=? AND from_at<? ORDER BY from_at DESC,reason LIMIT 201`,
    symbol,frame,from,to,before);
    if (rows.length<=200) return {rows,nextBefore:null};
    // A capacity gap and a source gap may share a timestamp. Keep their boundary together.
    const nextBefore=rows[200].from_at+1;
    return {rows:rows.filter(r=>r.from_at>=nextBefore),nextBefore};
  }

  report(symbol,frame,limit,before=null) {
    const state = this.hasTables && this.db.get(`SELECT data,last,version FROM fusion_shadow_state
      WHERE version IN (?,?) AND symbol=? AND frame=? ORDER BY version DESC LIMIT 1`,
    ENGINE,LEGACY_ENGINE,symbol,frame);
    const page=this.export(symbol,frame,{limit,before});
    let knownConflict = null;
    if (state) {
      const start = state.last-(SHADOW_SETTINGS.warmupBars[frame==='1' ? 'minute' : 'other']-1)*ms(frame);
      knownConflict = this.db.get('SELECT max(ts) ts FROM candle_conflicts WHERE s=? AND t=? AND ts>=? AND ts<=?',
        symbol,frame,start,state.last).ts;
    }
    const shared=state ? this.marketContext(symbol,state.last+ms(frame)) : null;
    return {...this.health(),symbol,frame,state:state ? snapshot(JSON.parse(state.data)) : null,
      stateVersion:state?.version??null,sharedBybitContext:shared,knownConflict,...page};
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
      const disk=statfsSync(this.db.path);
      this.throttle=this.db.size()>=this.physicalBudget || disk.bavail*disk.bsize<200*MiB ? 'DISK_HEADROOM' :
        process.memoryUsage().rss>=384*MiB ? 'RSS_HEADROOM' : null;
      if (this.throttle) return 0;
      const i = this.db.meta('instrument:'+symbol);
      if (!(i?.tick>0)) return 0;
      const start = performance.now();
      let processed = 0;
      let frame=this.nextFrame.get(symbol) ?? 0;
      for (let n=0;n<TF.length;n++) {
        processed += this.processFrame(symbol,TF[frame],cutoff,now,i);
        frame=(frame+1)%TF.length;
        if (this.status !== 'ACTIVE' || this.throttle || performance.now()-start>12) break;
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
    const cursor = db.get(`SELECT last,data,length(CAST(data AS BLOB)) bytes
      FROM fusion_shadow_state WHERE version=? AND symbol=? AND frame=?`,ENGINE,symbol,t);
    const warm = t === '1' ? SHADOW_SETTINGS.warmupBars.minute : FRAME_LOOKBACK;
    const last = cursor?.last ?? Math.floor(start/width)*width-(warm+1)*width;
    const bars = db.all('SELECT * FROM candles WHERE s=? AND t=? AND ts>? AND ts<=? ORDER BY ts LIMIT 12',
      symbol,t,last,cutoff-width);
    if (!bars.length) return 0;
    let state = cursor ? JSON.parse(cursor.data) : initial(t);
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
      const capture=b.ts>=start && (!cursor || b.ts>cursor.last);
      const emissions=new Map();
      let prior=null, tape=null, profiles=null;
      const emit = (family,stage,fields,provenance) => {
        if (!capture) return;
        const selection=retention(family,stage,fields,at,width);
        if (!selection) return;
        const id=observationId(symbol,t,at,family,stage,fields);
        const payload=JSON.stringify([family,stage,fields,provenance,selection]);
        const distinct=emissions.has(id)&&emissions.get(id).payload!==payload ?
          createHash('sha256').update(id+payload).digest('hex').slice(0,32) : id;
        emissions.set(distinct,{id:distinct,family,stage,originAt:fields.originAt,side:fields.side,
          category:family+'.'+stage,payload});
      };
      const structureEmit = (f,z,d)=>{
        if (z==='retired'&&(f==='FVG'||f==='order_block')) {
          const old=state.structure.zones.find(p=>p.family===f&&p.originAt===d.originAt&&p.confirmedAt===d.referenceAt);
          emit(f,z,{...d,qualified:old?.qualified,mitigation:old?.mitigation},'BYBIT_CLOSED_OHLC');
        } else if (f==='sr_band'&&z==='close_break') {
          const band=state.structure.sr.find(p=>p.scope===d.scope&&p.originAt===d.originAt&&p.confirmedAt===d.referenceAt&&p.side===d.side);
          emit(f,z,{...d,priorSweepAt:band?.lastSweep??null},'BYBIT_CLOSED_OHLC');
        } else emit(f,z,d,'BYBIT_CLOSED_OHLC');
      };
      if (!n && recentConflict) {
        if (capture) interrupted(state,emit);
        state=initial(t);
        state.quarantine=recentConflict.ts;
        state.checkedAt=now;
        structureEmit('source','prior_candle_quarantined',{originAt:recentConflict.ts,side:0});
      }
      if (!n && !recentConflict && state.exhaustion && (closedMinuteConflict ||
          (Number.isFinite(late) && late!==state.checkedLate && late>=last-100*width && late<last+width))) {
        const resetAt=closedMinuteConflict?.ts ?? late;
        if (capture) interrupted(state,emit);
        if (state.flow) state.flow=flowState();
        if (state.local) state.local=localState();
        state.exhaustion=exhaustionState();
        emit('source','prior_flow_quarantined',{originAt:resetAt,side:0},'BYBIT_FLOW_QUALITY');
      }
      state.checkedLate=late;
      if (bad) {
        if (capture) interrupted(state,emit);
        state=initial(t);
        state.quarantine=b.ts;
        state.checkedAt=now;
        structureEmit('source','candle_quarantined',{originAt:b.ts,side:0,reason:'Invalid or conflicting closed candle'});
      } else {
        tape = state.exhaustion && (late>=b.ts && late<at ?
          {coverage:'UNAVAILABLE',reason:'late_trade_reported',footprint:'UNAVAILABLE',minuteCount:null} :
          aggregateFlow(db,symbol,b,width,inst.step,!!state.flow));
        if (state.flow) {
          profiles=profileRefs(db,symbol,b.ts);
          const refs=flowReferences(state.structure,profiles,b,state.flow.close);
          const flowEmit=(f,z,d)=>emit(f,z,d,
            f==='auction' ? 'BYBIT_RC1_COMPLETED_VALUE_AREA' :
            f==='cvd_divergence' ? 'BYBIT_RECONCILED_SESSION_AGGRESSION' :
            'BYBIT_TRADE_BINS_MMT_PARITY_UNVERIFIED');
          let history;
          const loadHistory=(count)=>history ??= this.priorFlow(symbol,t,b.ts,width,inst.step,count,late);
          localClose(state.local,b,width,inst.tick,tape,state.structure,profiles,loadHistory,flowEmit);
          const previous=capture ? {last:state.flow.last,traps:{...state.flow.traps},auction:state.flow.auction} : null;
          flowClose(state.flow,b,width,t,inst.tick,tape,refs,flowEmit);
          if (previous) flowLifecycle(previous,state.flow,b,width,flowEmit,emissions);
        }
        if (state.exhaustion) {
          exhaustionClose(state.exhaustion,b,width,inst.tick,tape,(f,z,d)=>emit(f,z,
            {...d,chartFrames:exhaustionFrames[t],coverage:tape.coverage},'BYBIT_RECONCILED_AGGRESSION'));
          state.exhaustion.coverage={status:tape.coverage,reason:tape.reason ?? null,minuteCount:tape.minuteCount};
        }
        if (capture) prior=priorContext(state,b,width);
        structureClose(state.structure,b,width,inst.tick,structureEmit);
      }
      if (capture) {
        const previousOpen=n ? bars[n-1].ts : cursor?.last;
        if (controlAt(at,width,symbol)) emit('control','time_sample',{originAt:b.ts,priorObservations:emissions.size,
          candleQuality:bad?'QUARANTINED':'CLOSED'},'BYBIT_DETERMINISTIC_TIME_SAMPLE');
        pending.push({at,open:b.ts,previousOpen,emissions,context:emissions.size ? ()=>encode(evidenceContext(
          b,at,prior,tape,profiles,this.marketContext(symbol,at),inst)) : null});
      }
      n++;
      if (performance.now()-started>8) break;
    }
    if (!n) return 0;
    const data=JSON.stringify(state);
    const checkpointBytes=this.checkpointBytes-(cursor ? cursor.bytes+checkpointOverhead : 0)+
      Buffer.byteLength(data)+checkpointOverhead;
    if (checkpointBytes>this.checkpointBudget) {
      this.throttle='CHECKPOINT_BUDGET';
      return 0;
    }
    const result=db.tx(()=>{
      const committed=db.get('SELECT last FROM fusion_shadow_state WHERE version=? AND symbol=? AND frame=?',ENGINE,symbol,t);
      if (committed?.last!==cursor?.last) return null;
      const next=this.persist(symbol,t,width,pending,now);
      db.run('INSERT OR REPLACE INTO fusion_shadow_state VALUES(?,?,?,?,?)',ENGINE,symbol,t,bars[n-1].ts,data);
      return next;
    });
    if (!result) return 0;
    Object.assign(this.run,result);
    this.checkpointBytes=checkpointBytes;
    return n;
  }

  persist(symbol,frame,width,pending,now) {
    const db=this.db;
    const run=db.get('SELECT budget_used,budget_stop FROM fusion_shadow_runs WHERE version=?',ENGINE);
    let used=run.budget_used, stopped=run.budget_stop;
    let gap=db.get('SELECT from_at FROM fusion_shadow_gaps WHERE symbol=? AND frame=? AND resumed_at IS NULL',symbol,frame);
    for (const {at,open,previousOpen,emissions,context} of pending) {
      if (previousOpen!=null && open>previousOpen+width) {
        db.run('INSERT OR IGNORE INTO fusion_shadow_gaps VALUES(?,?,?,?,?,?,?,?)',
          symbol,frame,'SOURCE_CANDLE_GAP',previousOpen+2*width,open,now,at,0);
      }
      let cost=0, packed=null, events=[];
      if (emissions.size && (!stopped || this.budget>stopped)) {
        packed=context();
        events=[...emissions.values()].map(e=>({...e,data:encodeJSON(e.payload)}));
        cost=contextCost(packed)+events.reduce((total,event)=>total+eventCost(event),0);
      }
      if (emissions.size && (!cost || used+cost>this.budget)) {
        if (!gap) {
          db.run('INSERT INTO fusion_shadow_gaps VALUES(?,?,?,?,?,?,NULL,0)',symbol,frame,'JOURNAL_BUDGET',at,at,now);
          gap={from_at:at};
        }
        stopped=Math.max(stopped,this.budget,1);
      } else if (cost) {
        if (gap) {
          db.run(`UPDATE fusion_shadow_gaps SET resumed_at=? WHERE symbol=? AND frame=?
            AND reason='JOURNAL_BUDGET' AND from_at=?`,at,symbol,frame,gap.from_at);
          gap=null;
        }
        db.run('INSERT INTO fusion_shadow_context VALUES(?,?,?,?)',symbol,frame,open,packed);
        account(db,'@context',1,packed.length,contextCost(packed));
        for (const e of events) {
          db.run('INSERT INTO fusion_shadow_events VALUES(?,?,?,?,?,?,?,?)',ENGINE,symbol,frame,at,e.id,now,open,e.data);
          account(db,e.category,1,e.data.length,eventCost(e));
        }
        used+=cost;
        stopped=0;
      }
      if (gap) db.run(`UPDATE fusion_shadow_gaps SET through_at=?,dropped=dropped+? WHERE symbol=? AND frame=?
        AND reason='JOURNAL_BUDGET' AND from_at=?`,at,emissions.size,symbol,frame,gap.from_at);
    }
    if (used!==run.budget_used || stopped!==run.budget_stop) {
      db.run('UPDATE fusion_shadow_runs SET budget_used=?,budget_stop=? WHERE version=?',used,stopped,ENGINE);
    }
    return {budget_used:used,budget_stop:stopped};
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
