import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/db.js';
import {cfg,MIN} from '../src/config.js';
import {aggregateFlow,FusionShadow,ENGINE} from '../src/fusion-shadow.js';
import {LEGACY_ENGINE,retention} from '../src/fusion-journal.js';
import {structureState} from '../src/fusion-structure.js';
import {flowState} from '../src/fusion-flow.js';
import {localState} from '../src/fusion-absorption.js';
import {exhaustionState} from '../src/fusion-exhaustion.js';

const s='BTCUSDT',start=Date.UTC(2026,11,6),t='1';
const bar=(j,o=100,h=101,l=99,c=100)=>({ts:start+j*MIN,o,h,l,c,v:3,q:300});
const setup=(test)=>{
  const dir=mkdtempSync(join(tmpdir(),'fusion-check-')),store=new Store(dir);
  test.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const opts={...cfg,fusionShadow:true,demo:true};
  store.setMeta('instrument:'+s,{tick:0.1,step:1});
  return {store,opts};
};

function minute(db,j,bins=[[100,2,1]],quality='RECONCILED'){
  const ts=start+j*MIN;
  db.run('INSERT INTO flow VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',s,ts,2,1,300,quality,
    quality==='RECONCILED' ? null : 'connection_gap',JSON.stringify(bins),null,null,null,null,null,'{}');
}

function bars(store,from,to) {
  for(let j=from;j<to;j++){
    const high=j%8===3 && j>4 ? 110+Math.floor(j/8) : j%8===4 ? 110 : 101;
    store.putBar(s,t,bar(j,100,high,99,100),start+MIN*(j+1),'WS');
    minute(store,j);
  }
}

function drain(shadow,store,cutoff,now) {
  for(let i=0;i<150;i++) if (!shadow.tick(s,cutoff,now)) break;
  return store.get('SELECT last FROM fusion_shadow_state WHERE symbol=? AND frame=?',s,t)?.last;
}

test('round 2: shared minute flow sums by aggressor, partial rows and final candle mismatch are unavailable',test=>{
  const {store}=setup(test);
  for(let j=0;j<5;j++) minute(store,j,j===4?[[100,1.5,1],[101,.5,0]]:undefined);
  const b={...bar(0),v:15,q:1500};
  const x=aggregateFlow(store,s,b,5*MIN,1);
  assert.deepEqual([x.coverage,x.buy,x.sell,x.rows],['RECONCILED',10,5,[[100,9.5,5],[101,.5,0]]]);
  store.run('UPDATE flow SET bins=? WHERE ts=?','[[100,1,1]]',start);
  assert.equal(aggregateFlow(store,s,b,5*MIN,1).footprint,'UNAVAILABLE');
  assert.equal(aggregateFlow(store,s,{...b,v:18},5*MIN,1).reason,'frame_volume_or_turnover_mismatch');
  store.run('DELETE FROM flow WHERE ts=?',start+2*MIN);
  assert.equal(aggregateFlow(store,s,b,5*MIN,1).reason,'missing_finalized_minutes');
  minute(store,2,undefined,'UNAVAILABLE');
  assert.equal(aggregateFlow(store,s,b,5*MIN,1).reason,'connection_gap');
});

test('round 2: conflict quarantine uses shared records and preserves previously recorded observations',test=>{
  const {store,opts}=setup(test);
  const shadow=new FusionShadow(store,opts);
  shadow.start(start);
  bars(store,0,25);
  assert.equal(drain(shadow,store,start+25*MIN,start+26*MIN),start+24*MIN);
  const before=shadow.report(s,t,200).rows;
  assert.ok(before.length);
  store.putBar(s,t,bar(13,100,119,99,100),start+27*MIN,'REST');
  bars(store,25,28);
  drain(shadow,store,start+28*MIN,start+29*MIN);
  const after=shadow.report(s,t,200);
  assert.equal(after.knownConflict,start+13*MIN);
  assert.equal(after.state.quarantine,start+13*MIN);
  assert.ok(after.rows.some(x=>x.stage==='prior_candle_quarantined'));
  assert.deepEqual(after.rows.filter(x=>before.some(y=>x.id===y.id)),before);
});

test('round 2: restart resumes at committed checkpoint, warmup has no events, and disabling keeps exports',test=>{
  const {store,opts}=setup(test);
  const shadow=new FusionShadow(store,opts);
  shadow.start(start+8*MIN+1);
  bars(store,0,21);
  assert.equal(drain(shadow,store,start+20*MIN,start+23*MIN),start+19*MIN);
  const existing=shadow.report(s,t,200).rows;
  assert.ok(existing.length);
  assert.ok(existing.every(r=>r.candleOpen>=start+8*MIN+1 && r.confirmedAt===r.candleOpen+MIN &&
    r.detectedAt>=r.confirmedAt && r.engine===ENGINE));
  const restarted=new FusionShadow(store,opts);
  restarted.start(start+25*MIN);
  assert.equal(drain(restarted,store,start+20*MIN,start+25*MIN),start+19*MIN);
  assert.deepEqual(restarted.report(s,t,200).rows,existing);
  const off=new FusionShadow(store,{...opts,fusionShadow:false});
  off.start();
  assert.equal(off.health().status,'DISABLED');
  assert.deepEqual(off.report(s,t,200).rows,existing);
  assert.equal(off.tick(s,start+21*MIN),0);
  const found=[];
  let cursor=null, next=null;
  do {
    const page=restarted.report(s,t,1,cursor);
    found.push(...page.rows);
    next=page.nextCursor;
    if(next) {
      const [at,id,version]=next.split('-');
      cursor={at:Number(at),id,version:version==='2'?ENGINE:LEGACY_ENGINE};
    }
  } while(next);
  assert.deepEqual(found,existing);
});

test('round 2: event/cursor writes rollback together and retry from the original checkpoint',test=>{
  const {store,opts}=setup(test),shadow=new FusionShadow(store,opts);
  shadow.start(start);
  bars(store,0,21);
  store.putBar(s,t,bar(2,100,125,99,100),start+24*MIN,'REST');
  store.putBar(s,t,bar(19,100,125,99,100),start+24*MIN,'REST');
  drain(shadow,store,start+14*MIN,start+25*MIN);
  store.db.exec(`CREATE TRIGGER fail_shadow BEFORE INSERT ON fusion_shadow_state
    WHEN NEW.frame='1' AND NEW.last>=${start+19*MIN}
    BEGIN SELECT RAISE(ABORT, 'state write failure'); END`);
  drain(shadow,store,start+21*MIN,start+25*MIN);
  assert.equal(shadow.health().status,'PAUSED_AFTER_ERROR');
  const before=shadow.report(s,t,200);
  assert.ok(before.rows.length);
  assert.ok(before.rows.every(x=>x.candleOpen<=before.state.last));
  store.db.exec('DROP TRIGGER fail_shadow');
  const restarted=new FusionShadow(store,opts);
  restarted.start();
  drain(restarted,store,start+21*MIN,start+26*MIN);
  const after=restarted.report(s,t,200);
  assert.ok(after.rows.length>before.rows.length);
  assert.equal(after.state.last,bar(20).ts);
  assert.deepEqual(after.rows.filter(x=>x.candleOpen<=before.state.last),before.rows);
});

test('round 1: exhausted journal records a gap while checkpoints advance and resume after raising the cap',test=>{
  const {store,opts}=setup(test);
  const shadow=new FusionShadow(store,opts);
  shadow.budget=10;
  shadow.start(start);
  store.run('INSERT INTO notes VALUES(?,?,?,?)','legacy','preserve this','WATCH',start);
  bars(store,0,21);
  assert.equal(drain(shadow,store,start+21*MIN,start+23*MIN),bar(20).ts);
  assert.equal(shadow.health().recordingStatus,'BUDGET_REACHED');
  assert.equal(shadow.report(s,t,200).rows.length,0);
  assert.equal(store.get('SELECT note FROM notes WHERE id=?','legacy').note,'preserve this');
  const after=new FusionShadow(store,opts);after.budget=10;after.start();
  assert.equal(after.health().recordingStatus,'BUDGET_REACHED');
  const gap=after.gaps(s,t).rows[0];
  assert.equal(gap.reason,'JOURNAL_BUDGET');
  assert.ok(gap.dropped>0);
  assert.equal(gap.through_at,start+21*MIN);
  bars(store,21,31);
  after.budget=1024*1024;
  assert.equal(drain(after,store,start+31*MIN,start+33*MIN),bar(30).ts);
  assert.equal(after.health().recordingStatus,'RECORDING');
  assert.ok(after.report(s,t,200).rows.every(x=>x.confirmedAt>gap.through_at));
  assert.ok(after.gaps(s,t).rows[0].resumed_at>gap.through_at);
});

test('round 1: checkpoint and physical limits defer work, then a missing candle becomes a source gap',test=>{
  const {store,opts}=setup(test),shadow=new FusionShadow(store,opts);
  shadow.start(start);
  bars(store,0,3);
  bars(store,4,14);
  const checkpointBudget=shadow.checkpointBudget, physicalBudget=shadow.physicalBudget;
  shadow.checkpointBudget=1;
  assert.equal(shadow.tick(s,start+14*MIN,start+16*MIN),0);
  assert.equal(shadow.health().throttle,'CHECKPOINT_BUDGET');
  shadow.checkpointBudget=checkpointBudget;
  shadow.physicalBudget=1;
  assert.equal(shadow.tick(s,start+14*MIN,start+16*MIN),0);
  assert.equal(shadow.health().throttle,'DISK_HEADROOM');
  shadow.physicalBudget=physicalBudget;
  assert.equal(drain(shadow,store,start+14*MIN,start+16*MIN),bar(13).ts);
  const gap=shadow.gaps(s,t).rows.find(x=>x.reason==='SOURCE_CANDLE_GAP');
  assert.deepEqual([gap.from_at,gap.through_at,gap.resumed_at],
    [start+4*MIN,start+4*MIN,start+5*MIN]);
  shadow.sampleStorage(start+30*MIN);
  const h=shadow.health();
  assert.equal(h.growthWindowMinutes,30);
  assert.ok(h.growthBytesPerHour.checkpoint>0);
  assert.equal(h.categories.reduce((sum,category)=>sum+category.charged_bytes,0),h.budgetUsed);
});

test('round 1: upgrade forks the legacy checkpoint and reads both event versions via cursor',test=>{
  const {store,opts}=setup(test),shadow=new FusionShadow(store,opts);
  shadow.start(start);
  bars(store,0,21);
  drain(shadow,store,start+21*MIN,start+23*MIN);
  // Build a legacy-only fixture with an actual compatible analytical checkpoint.
  const state=store.get('SELECT * FROM fusion_shadow_state WHERE version=? AND symbol=? AND frame=?',ENGINE,s,t);
  const settings=shadow.health().settingsId;
  store.tx(()=>{
    store.run('INSERT INTO fusion_shadow_runs VALUES(?,?,?,?,?)',LEGACY_ENGINE,settings,start,960,1);
    store.run('INSERT INTO fusion_shadow_state VALUES(?,?,?,?,?)',LEGACY_ENGINE,s,t,state.last,state.data);
    store.run('INSERT INTO fusion_shadow_events VALUES(?,?,?,?,?,?,?,?)',LEGACY_ENGINE,s,t,start+21*MIN,'a'.repeat(32),
      start+22*MIN,bar(20).ts,JSON.stringify({family:'minor',stage:'MSS',engine:LEGACY_ENGINE,settingsId:settings}));
    for (const table of ['fusion_shadow_runs','fusion_shadow_state','fusion_shadow_events','fusion_shadow_metadata']) {
      store.run('DELETE FROM '+table+' WHERE version=?',ENGINE);
    }
    store.db.exec('DELETE FROM fusion_shadow_accounting; DELETE FROM fusion_shadow_context;');
  });
  const upgraded=new FusionShadow(store,opts);
  upgraded.start(start+22*MIN);
  assert.equal(upgraded.report(s,t,5).state.last,state.last);
  bars(store,21,31);
  assert.equal(upgraded.tick(s,start+31*MIN,start+33*MIN)>0,true);
  drain(upgraded,store,start+31*MIN,start+33*MIN);
  const rows=upgraded.report(s,t,10).rows;
  assert.equal(rows[0].engine,ENGINE);
  assert.equal(rows.at(-1).engine,LEGACY_ENGINE);
  const matched=upgraded.export(s,t,{family:'minor',stage:'MSS',engine:LEGACY_ENGINE}).rows;
  assert.equal(matched.length,1);
  assert.equal(store.get('SELECT data FROM fusion_shadow_state WHERE version=? AND symbol=? AND frame=?',LEGACY_ENGINE,s,t).data,state.data);
});

test('round 2: selection preserves positive, negative, and interrupted evidence without a reversal condition',()=>{
  const required=[
    ['liquidity_pool','swept'],['sr_band','swept'],['major','MSS'],['minor','BOS'],
    ['raw_absorption','confirmed'],['local_absorption','candidate'],['local_absorption','supported'],
    ['local_absorption','expired'],['local_absorption','uncertain'],['local_absorption','invalidated'],
    ['local_absorption','overrun'],['exhaustion','stage_1'],['exhaustion','stage_6'],
    ['trapped_trader','same_candle'],['trapped_trader','unconfirmed'],['auction','failed'],
    ['auction','unconfirmed'],['FVG','full'],['order_block','invalidated'],
    ['cvd_divergence','confirmed'],['stacked_imbalance','diagonal'],['source','prior_flow_quarantined'],
  ];
  for (const [family,stage] of required) assert.equal(retention(family,stage,{},start+MIN,MIN),'critical');
  for (const family of ['sr_band','structure_level','liquidity_pool']) {
    assert.equal(retention(family,'created',{},start+MIN,MIN),null);
  }
});

test('round 2: an exhaustion warning is stored with both response and failed-response alternatives',test=>{
  for (const response of ['response','renewal','missing']) {
    const {store,opts}=setup(test),shadow=new FusionShadow(store,opts);
    shadow.start(start);
    const feed=(b,buy,sell)=>{
      const now=b.ts+MIN, q=(buy+sell)*100;
      store.putBar(s,t,{...b,v:buy+sell,q},now,'WS');
      if (buy+sell) store.run('INSERT INTO flow VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        s,b.ts,buy,sell,q,'RECONCILED',null,JSON.stringify([[100,buy,sell]]),null,null,null,null,null,'{}');
    };
    for(let j=0;j<100;j++) feed(bar(j),10,10);
    feed(bar(100,100,103,99,101.5),25,5);
    feed(bar(101,101.5,104,101,103),25,5);
    feed(bar(102,103,104,101,102.8),3,15);
    if (response==='response') feed(bar(103,102.8,103,100,101.8),5,25);
    if (response==='renewal') feed(bar(103,102.8,106,102,105.5),25,5);
    if (response==='missing') feed(bar(103),0,0);
    drain(shadow,store,start+104*MIN,start+107*MIN);
    const rows=shadow.export(s,t,{family:'exhaustion'}).rows.filter(x=>x.side===1);
    const expected={response:'stage_3',renewal:'stage_4',missing:'stage_6'}[response];
    assert.deepEqual(rows.map(x=>x.stage),[expected,'stage_1']);
    assert.equal(rows[0].originAt,start+100*MIN);
    assert.equal(rows[0].candidateAt,start+103*MIN);
    assert.equal(rows[0].decisionAt,start+104*MIN);
    assert.equal(rows[0].responseAt,response==='response'?start+104*MIN:null);
    assert.equal(rows[0].invalidatedAt,response==='response'?null:start+104*MIN);
    assert.equal(rows[0].context.tape[0],response==='missing'?'UNAVAILABLE':'RECONCILED');
  }
});

test('round 2: local candidate, ABS+, and invalidation carry the frozen band and distinct timestamps',test=>{
  const {store,opts}=setup(test),shadow=new FusionShadow(store,opts),frame='5',width=5*MIN;
  store.setMeta('instrument:'+s,{tick:1,step:1});
  shadow.start(start+3*width);
  const structure=structureState();
  structure.atr=20;
  structure.run=14;
  structure.last=start+2*width;
  structure.close=103;
  structure.sr.push({scope:'major',side:1,price:107.5,lo:105,hi:110,confirmedAt:start+width,originAt:start,
    inside:false,mitigation:0,touches:0,interactions:0,sweeps:0});
  const state={frame,structure,flow:flowState(),local:localState(),exhaustion:exhaustionState()};
  store.run('INSERT INTO fusion_shadow_state VALUES(?,?,?,?,?)',ENGINE,s,frame,structure.last,JSON.stringify(state));
  shadow.start(start+3*width);
  const feed=(j,o,h,l,c,buy,sell)=>{
    const ts=start+j*width,v=(buy+sell)*5,q=v*108;
    store.putBar(s,frame,{ts,o,h,l,c,v,q},ts+width,'WS');
    for(let i=0;i<5;i++) store.run('INSERT INTO flow VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      s,ts+i*MIN,buy,sell,(buy+sell)*108,'RECONCILED',null,JSON.stringify([[108,buy,sell]]),
      null,null,null,null,null,'{}');
  };
  for(let j=0;j<3;j++) feed(j,100,110,90,103,1,.2);
  feed(3,104,110,100,105,4,.2);
  feed(4,105,110,99,104,4,.2);
  feed(5,104,120,103,118,4,.2);
  while(shadow.tick(s,start+6*width,start+7*width)){}
  const [loss,confirmation,candidate]=shadow.export(s,frame,{family:'local_absorption'}).rows;
  assert.deepEqual([loss.stage,confirmation.stage,candidate.stage],['invalidated','supported','candidate']);
  assert.equal(confirmation.observationLabel,'ABS+');
  assert.deepEqual([candidate.candidateAt,confirmation.candidateConfirmedAt,loss.invalidatedAt],
    [start+4*width,start+5*width,start+6*width]);
  assert.deepEqual([confirmation.lo,confirmation.hi,confirmation.referenceAt],[105,110,start+width]);
  assert.ok(confirmation.context.prior.asOf<=confirmation.candleOpen);
});

test('round 2: unfinalized minutes wait for the baseline flow writer',test=>{
  const {store,opts}=setup(test);
  const shadow=new FusionShadow(store,{...opts,demo:false});shadow.start(start);
  store.putBar(s,t,bar(0),start+MIN,'WS');
  const cutoff=start+2*MIN;
  assert.equal(shadow.tick(s,cutoff,start+2*MIN),0);
  minute(store,0);
  assert.equal(shadow.tick(s,cutoff,start+2*MIN),1);
  assert.equal(shadow.report(s,t,200).state.exhaustion.priorSamples,1);
});
