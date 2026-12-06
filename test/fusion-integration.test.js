import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/db.js';
import {cfg,MIN} from '../src/config.js';
import {aggregateFlow,FusionShadow,ENGINE} from '../src/fusion-shadow.js';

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
    store.putBar(s,t,bar(j,100,j%8===4?110:101,99,100),start+MIN*(j+1),'WS');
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
    if(next) cursor={at:Number(next.slice(0,-33)),id:next.slice(-32)};
  } while(next);
  assert.deepEqual(found,existing);
});

test('round 2: event/cursor writes rollback together and retry from the original checkpoint',test=>{
  const {store,opts}=setup(test),shadow=new FusionShadow(store,opts);
  shadow.start(start);
  bars(store,0,21);
  store.db.exec(`CREATE TRIGGER fail_shadow BEFORE INSERT ON fusion_shadow_state
    WHEN NEW.frame='1' AND NEW.last>=${start+12*MIN}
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

test('round 2: cap pauses shadow writes and survives restart without touching existing research',test=>{
  const {store,opts}=setup(test);
  const shadow=new FusionShadow(store,opts);
  shadow.start(start);
  store.run('INSERT INTO notes VALUES(?,?,?,?)','legacy','preserve this','WATCH',start);
  bars(store,0,21);
  shadow.budget=10;
  drain(shadow,store,start+21*MIN,start+23*MIN);
  assert.equal(shadow.health().status,'BUDGET_REACHED');
  assert.equal(shadow.report(s,t,200).rows.length,0);
  assert.equal(store.get('SELECT note FROM notes WHERE id=?','legacy').note,'preserve this');
  const after=new FusionShadow(store,opts);after.start();
  assert.equal(after.health().status,'BUDGET_REACHED');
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
