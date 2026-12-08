import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {deflateRawSync,inflateRawSync} from 'node:zlib';
import {MIN} from './config.js';

export const LEGACY_ENGINE = 'phoenix-fusion-0.8.1-shadow.1';
export const ENGINE = 'phoenix-fusion-0.8.1-shadow.2';
export const SCRIPT_SHA = 'b17f203589524d0de664689344cfd481174b854b4de77f7fafb9f44f80eb2dee';
const detectorFiles = ['fusion-structure.js','fusion-flow.js','fusion-absorption.js','fusion-exhaustion.js'];
const fingerprint = files => {
  const hash=createHash('sha256');
  for (const file of files) {
    hash.update(file+'\n');
    hash.update(readFileSync(new URL(file,import.meta.url),'utf8').replaceAll('\r\n','\n'));
  }
  return hash.digest('hex');
};
export const VERSIONS = Object.freeze({
  detectorSha256:fingerprint(detectorFiles),
  implementationSha256:fingerprint([...detectorFiles,'fusion-shadow.js','fusion-journal.js']),
  shadow1Baseline:'05efc4379ee7ed3052cb38bdf611c4f1f221d1bc',
  sourceScriptSha256:SCRIPT_SHA,
  evidenceVenue:'BYBIT',
  sourceStudyVenue:'BINANCE_MMT',
  nativeSourceEvidence:'UNAVAILABLE',
  encoding:2,
});

export const JOURNAL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS fusion_shadow_context(
    symbol TEXT NOT NULL, frame TEXT NOT NULL, candle_open INTEGER NOT NULL, data BLOB NOT NULL,
    PRIMARY KEY(symbol,frame,candle_open)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS fusion_shadow_accounting(
    category TEXT PRIMARY KEY, count INTEGER NOT NULL, payload_bytes INTEGER NOT NULL, charged_bytes INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS fusion_shadow_gaps(
    symbol TEXT NOT NULL, frame TEXT NOT NULL, reason TEXT NOT NULL, from_at INTEGER NOT NULL,
    through_at INTEGER NOT NULL, detected_at INTEGER NOT NULL, resumed_at INTEGER, dropped INTEGER NOT NULL,
    PRIMARY KEY(symbol,frame,reason,from_at)
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX IF NOT EXISTS fusion_shadow_open_recording_gap
    ON fusion_shadow_gaps(symbol,frame) WHERE resumed_at IS NULL;
  CREATE TABLE IF NOT EXISTS fusion_shadow_metadata(
    version TEXT PRIMARY KEY, data TEXT NOT NULL
  ) WITHOUT ROWID;
`;

// These are journal sampling intervals, independent of every detector setting.
const controlsEvery = 60*MIN;
const routineEvery = 6*60*MIN;
const boundary = (at,width,period) => Math.floor(at/period) !== Math.floor((at-width)/period);
export function controlAt(at,width,symbol) {
  if (width>=controlsEvery) return true;
  const slots=controlsEvery/width, open=at-width;
  const offset=Array.from(symbol).reduce((value,letter)=>(value*31+letter.charCodeAt(0))>>>0,0);
  const hour=Math.floor(open/controlsEvery);
  return Math.floor(open/width)%slots===(offset+hour)%slots;
}

export function retention(family,stage,fields,at,width) {
  if (family==='sr_band') return stage==='swept'||stage==='close_break'&&fields.priorSweepAt!=null ? 'critical' : null;
  if (family==='structure_level') return null;
  if (family==='liquidity_pool' && stage!=='swept' && stage!=='close_break') {
    return stage==='equal_high'||stage==='equal_low' ? 'critical' : null;
  }
  if ((family==='FVG'||family==='order_block') &&
      (stage==='retired'||stage==='created')&&!fields.qualified) {
    return boundary(at,width,routineEvery) ? 'routine_sample' : null;
  }
  return 'critical';
}

// The dictionary is part of encoding 2. Keep its bytes fixed when adding future codecs.
const dictionary=Buffer.from([
  'BYBIT_CLOSED_OHLC','BYBIT_RECONCILED_AGGRESSION','BYBIT_TRADE_BINS_MMT_PARITY_UNVERIFIED',
  'BYBIT_RC1_COMPLETED_VALUE_AREA','BYBIT_RECONCILED_SESSION_AGGRESSION','BYBIT_FLOW_QUALITY',
  'minor','major','RECONCILED','UNAVAILABLE','BYBIT_RECONCILED_ROWS','NOT_USED_ON_SOURCE_FRAME',
  '"candleSource":"WS","candleReceivedAt":','"previousClose":','"liquidationCoverage":',
  '"candle":','"prior":{"asOf":','"atr":','"range":null','"range":{"lo":','"midpoint":',
  '"minor":','"major":','"levels":','"pools":','"zones":','"sr":','"tape":','"profiles":',
  '"closeMinute":','"derivatives":null','"derivatives":{"tickerAt":','"funding":','"bookAt":','"book":',
  '"originAt":','"endedAt":','"referenceAt":','"candidateAt":','"supportedAt":','"invalidatedAt":',
  '"referenceOriginAt":','"rangeConfirmedAt":','"side":','"scope":','"qualified":false',
  '"lo":','"hi":','"tolerance":','"mitigation":','"hits":','"reason":',
  'SUBSCRIBED_NOT_RECONCILED','"partially_reconciled"','"missing_finalized_minutes"','"critical"]',
].join('\n'));

// Single-byte tag followed by UTF-8 JSON or raw DEFLATE. Small payloads avoid codec overhead.
export function encode(value) {
  return encodeJSON(JSON.stringify(value));
}

export function encodeJSON(value) {
  const json=Buffer.from(value);
  const compressed=json.length>=120 ? deflateRawSync(json,{level:1,dictionary}) : null;
  return compressed && compressed.length+8<json.length ?
    Buffer.concat([Buffer.of(2),compressed]) : Buffer.concat([Buffer.of(0),json]);
}

export function decode(data) {
  const bytes=Buffer.from(data.buffer,data.byteOffset,data.byteLength);
  if (bytes[0]===0) return JSON.parse(bytes.subarray(1));
  if (bytes[0]===2) return JSON.parse(inflateRawSync(bytes.subarray(1),{dictionary,maxOutputLength:1024*1024}));
  throw Error('Unknown shadow journal encoding');
}

const eventOverhead=128;
const contextOverhead=48;
export const checkpointOverhead=128;

export function observationId(symbol,frame,at,family,stage,fields) {
  return createHash('sha256').update(JSON.stringify([LEGACY_ENGINE,symbol,frame,at,family,stage,fields.scope,
    fields.side,fields.originAt,fields.referenceAt,fields.lo,fields.hi])).digest('hex').slice(0,32);
}

export function eventCost(event) {
  return event.data.length+eventOverhead;
}

export function contextCost(data) {
  return data.length+contextOverhead;
}

export function account(db,category,count,payload,charged) {
  db.run(`INSERT INTO fusion_shadow_accounting VALUES(?,?,?,?)
    ON CONFLICT(category) DO UPDATE SET count=count+excluded.count,
      payload_bytes=payload_bytes+excluded.payload_bytes, charged_bytes=charged_bytes+excluded.charged_bytes`,
  category,count,payload,charged);
}

export function priorContext(state,b,width) {
  const x=state.structure;
  const anchor = a => a ? [a.price,a.originAt,a.confirmedAt,a.taken] : null;
  const swing = s => [s.bias,anchor(s.hi),anchor(s.lo),anchor(s.protected),s.lastBreak];
  const active = a => !a.ended && a.confirmedAt<=b.ts;
  const touches = (lo,hi) => lo<=b.h && hi>=b.l;
  return {
    asOf:x.last===null ? null : x.last+width,
    previousClose:x.close,atr:x.atr,range:x.range,
    major:swing(x.major),minor:swing(x.minor),
    levels:x.levels.filter(a=>active(a)&&touches(a.price,a.price)).map(a=>
      [a.scope,a.side,a.price,a.originAt,a.confirmedAt,a.consumed]),
    pools:x.pools.filter(a=>active(a)&&touches(a.price-a.tolerance,a.price+a.tolerance)).map(a=>
      [a.side,a.price,a.originAt,a.confirmedAt,a.tolerance,a.hits,a.equalConfirmedAt]),
    zones:x.zones.filter(a=>active(a)&&touches(a.lo,a.hi)).map(a=>
      [a.family,a.side,a.lo,a.hi,a.originAt,a.confirmedAt,a.qualified,a.mitigation]),
    sr:x.sr.filter(a=>active(a)&&touches(a.lo,a.hi)).map(a=>
      [a.scope,a.side,a.lo,a.hi,a.originAt,a.confirmedAt,a.inside,a.mitigation,a.touches,a.interactions,a.sweeps,a.lastTouch,a.lastSweep]),
  };
}

export function evidenceContext(b,at,prior,tape,profiles,derivatives,inst) {
  const premium = derivatives && {
    tickerAt:derivatives.tickerAt!=null&&derivatives.tickerAt<=at ? derivatives.tickerAt : null,
    oi:derivatives.tickerAt!=null&&derivatives.tickerAt<=at ? derivatives.oi : null,
    funding:derivatives.tickerAt!=null&&derivatives.tickerAt<=at ? derivatives.funding : null,
    bookAt:derivatives.bookAt!=null&&derivatives.bookAt<=at ? derivatives.bookAt : null,
    book:derivatives.bookAt!=null&&derivatives.bookAt<=at ? derivatives.book : null,
    liquidationCoverage:derivatives.liquidationCoverage,
  };
  return {
    candle:[b.o,b.h,b.l,b.c,b.v,b.q], candleSource:b.source, candleReceivedAt:b.received,
    tick:inst.tick, prior,
    tape:tape ? [tape.coverage,tape.reason??null,tape.footprint,tape.minuteCount,
      tape.buy??null,tape.sell??null,tape.step??null] : null,
    profiles:profiles&&(profiles.daily||profiles.weekly) ? profiles : null,
    closeMinute:at-MIN, derivatives:premium,
  };
}

function milestones(family,stage,d,at) {
  const candidateAt=d.candidateAt ?? d.startedAt ?? d.startAt ??
    ((family==='raw_absorption'||stage==='candidate') ? at : null);
  const invalidatedAt=d.invalidatedAt ?? (['invalidated','overrun'].includes(stage) ? at : null);
  const unsuccessful=['expired','uncertain','invalidated','overrun','unconfirmed','coverage_interrupted',
    'stage_4','stage_5','stage_6'].includes(stage);
  const responseAt=d.responseAt ?? d.supportedAt ??
    ((family==='auction'&&stage==='inside_acceptance') ? at : null);
  const confirmed=family==='local_absorption' ? d.supportedAt :
    family==='exhaustion' ? d.exhaustionConfirmedAt :
    stage==='candidate'||unsuccessful||family==='control' ? null :
    d.failureAt ?? at;
  return {candidateAt,candidateConfirmedAt:confirmed??null,responseAt,invalidatedAt,
    unsuccessfulAt:unsuccessful ? at : null};
}

export function unpackObservation(row,settingsId,context,decoded) {
  const base={id:row.id,confirmedAt:row.confirmed_at,detectedAt:row.detected_at,candleOpen:row.candle_open};
  if (typeof row.data==='string') return {...base,...decoded,evidenceVenue:'BYBIT'};
  const [family,stage,fields,provenance,selection]=decoded;
  return {...fields,...base,family,stage,...milestones(family,stage,fields,row.confirmed_at),
    observationLabel:family==='local_absorption'&&stage==='supported' ? 'ABS+' :
      family==='raw_absorption' ? 'RAW' : null,
    originAt:fields.originAt??null,decisionAt:row.confirmed_at,engine:ENGINE,settingsId,provenance,
    candleSource:context.candleSource,evidenceVenue:'BYBIT',selection,context};
}

export function shadowPage(db,symbol,frame,{limit=50,before=null,from=0,to=Number.MAX_SAFE_INTEGER,
  family=null,stage=null,engine=null}={}) {
  const versions=engine ? [engine] : [LEGACY_ENGINE,ENGINE];
  const settings=db.get('SELECT settings FROM fusion_shadow_runs WHERE version=?',ENGINE)?.settings;
  const scanLimit=family||stage ? 400 : limit;
  const rows=versions.flatMap(version=>db.all(`SELECT version,id,confirmed_at,detected_at,candle_open,data
    FROM fusion_shadow_events WHERE version=? AND symbol=? AND frame=? AND confirmed_at BETWEEN ? AND ?
    AND (confirmed_at,id,version)<(?,?,?) ORDER BY confirmed_at DESC,id DESC LIMIT ?`,
  version,symbol,frame,from,to,before?.at??Number.MAX_SAFE_INTEGER,before?.id??'',
  before?.version??'',scanLimit+1));
  rows.sort((a,b)=>b.confirmed_at-a.confirmed_at||b.id.localeCompare(a.id)||b.version.localeCompare(a.version));
  const count=Math.min(rows.length,scanLimit), result=[];
  let last=null, context=null, candle=null, scanned=0;
  for (let i=0;i<count;i++) {
    const row=rows[i];
    scanned++;
    last=row;
    const legacy=typeof row.data==='string';
    const decoded=legacy ? JSON.parse(row.data) : decode(row.data);
    if (family&&(legacy?decoded.family:decoded[0])!==family || stage&&(legacy?decoded.stage:decoded[1])!==stage) continue;
    if (!legacy && candle!==row.candle_open) {
      const match=db.get('SELECT data FROM fusion_shadow_context WHERE symbol=? AND frame=? AND candle_open=?',
        symbol,frame,row.candle_open);
      if (!match) throw Error('Missing shadow observation context');
      context=decode(match.data);
      candle=row.candle_open;
    }
    result.push(unpackObservation(row,settings,context,decoded));
    if (result.length===limit) break;
  }
  return {rows:result,nextCursor:scanned<rows.length ? `${last.confirmed_at}-${last.id}-${last.version===ENGINE?2:1}` : null};
}
