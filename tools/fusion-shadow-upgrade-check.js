import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {backup,DatabaseSync} from 'node:sqlite';
import {Store} from '../src/db.js';
import {cfg,MIN} from '../src/config.js';
import {FusionShadow,ENGINE} from '../src/fusion-shadow.js';
import {LEGACY_ENGINE} from '../src/fusion-journal.js';

const baseline=process.argv[2];
if (!baseline) throw Error('Usage: node tools/fusion-shadow-upgrade-check.js <Shadow.1 checkout>');
const {FusionShadow:Shadow1}=await import(pathToFileURL(resolve(baseline,'src/fusion-shadow.js')).href);
const {Store:Store1}=await import(pathToFileURL(resolve(baseline,'src/db.js')).href);
const options={...cfg,demo:true,fusionShadow:true};
const symbol='BTCUSDT', frame='1', start=Date.UTC(2026,11,6);
const dir=mkdtempSync(join(tmpdir(),'fusion-upgrade-')), dirPath=resolve(dir);
let store;

const reread = (db,sql,...params) => db.prepare(sql).all(...params);
const sha = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const legacyFixture = db => ({
  shadowRuns:reread(db,'SELECT * FROM fusion_shadow_runs WHERE version=?',LEGACY_ENGINE),
  shadowState:reread(db,'SELECT * FROM fusion_shadow_state WHERE version=? ORDER BY symbol,frame',LEGACY_ENGINE),
  shadowEvents:reread(db,'SELECT * FROM fusion_shadow_events WHERE version=? ORDER BY symbol,frame,confirmed_at,id',LEGACY_ENGINE),
  notes:reread(db,'SELECT * FROM notes ORDER BY id'),
  outcomes:reread(db,'SELECT * FROM outcomes ORDER BY id,horizon'),
  evidence:reread(db,'SELECT * FROM evidence_minutes ORDER BY s,ts'),
  footprints:reread(db,'SELECT * FROM evidence_footprints ORDER BY s,ts'),
  liquidations:reread(db,'SELECT * FROM liquidation_archive ORDER BY s,ts'),
});
const integrity = db => assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
function insert(startMinute,endMinute) {
  store.tx(()=>{
    for (let j=startMinute;j<endMinute;j++) {
      const ts=start+j*MIN, c=100+Math.sin(j/4)*7, o=100+Math.sin((j-1)/4)*7;
      const b={ts,o,h:Math.max(o,c)+1+(j%5)*.2,l:Math.min(o,c)-1-(j%7)*.1,c,v:3,q:300};
      store.putBar(symbol,frame,b,ts+MIN,'WS');
      store.run('INSERT INTO flow VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        symbol,ts,2,1,300,'RECONCILED',null,'[[100,2,1]]',null,null,null,null,null,'{}');
    }
  });
}
function drain(shadow,minutes) {
  const cutoff=start+minutes*MIN,now=cutoff+3*MIN;
  for (let i=0;i<120;i++) if (!shadow.tick(symbol,cutoff,now)) return;
  throw Error('Shadow failed to drain the fixture');
}
function shadow2Rows(db) {
  return reread(db,'SELECT * FROM fusion_shadow_events WHERE version=? ORDER BY symbol,frame,confirmed_at,id',ENGINE);
}

try {
  store=new Store1(dir);
  const old=new Shadow1(store,options);
  old.start(start);
  store.setMeta('instrument:'+symbol,{tick:.1,step:1});
  insert(0,60);
  drain(old,60);
  store.run('INSERT INTO notes VALUES(?,?,?,?)','fixture','preserve note','WATCH',start);
  store.run('INSERT INTO outcomes VALUES(?,?,?,?,?)','fixture',5,start,'COMPLETE','{"fixture":true}');
  for (const table of ['evidence_minutes','evidence_footprints','liquidation_archive']) {
    store.run('INSERT INTO '+table+' VALUES(?,?,?)',symbol,start,'{"fixture":true}');
  }
  const reference=legacyFixture(store.db);
  assert.ok(reference.shadowEvents.length);
  assert.ok(reference.shadowState.length);
  await backup(store.db,join(dir,'shadow1-backup.sqlite'));
  store.close();
  store=null;

  store=new Store(dir);
  let shadow=new FusionShadow(store,options);
  shadow.start(start+60*MIN);
  assert.equal(shadow.report(symbol,frame,1).state.last,reference.shadowState[0].last);
  insert(60,120);
  drain(shadow,120);
  assert.deepEqual(legacyFixture(store.db),reference);
  const newRows=shadow2Rows(store.db);
  assert.ok(newRows.length);
  assert.equal(shadow.report(symbol,frame,1).state.last,start+119*MIN);
  assert.ok(newRows.every(r=>r.candle_open>=start+60*MIN));
  await backup(store.db,join(dir,'shadow2-backup.sqlite'));
  store.close();
  store=null;

  for (const [file,count] of [['shadow1-backup.sqlite',0],['shadow2-backup.sqlite',newRows.length]]) {
    const copy=new DatabaseSync(join(dir,file),{readOnly:true});
    try {
      integrity(copy);
      assert.deepEqual(legacyFixture(copy),reference);
      assert.equal(shadow2Rows(copy).length,count);
    } finally {
      copy.close();
    }
  }

  store=new Store1(dir);
  const rollback=new Shadow1(store,{...options,fusionShadow:false});
  rollback.start();
  assert.equal(rollback.report(symbol,frame,1).rows.length,1);
  integrity(store.db);
  assert.deepEqual(legacyFixture(store.db),reference);
  assert.deepEqual(shadow2Rows(store.db),newRows);
  store.close();
  store=null;

  store=new Store(dir);
  shadow=new FusionShadow(store,options);
  shadow.start();
  drain(shadow,120);
  assert.deepEqual(shadow2Rows(store.db),newRows);
  assert.equal(shadow.report(symbol,frame,1).state.last,start+119*MIN);
  console.log(JSON.stringify({integrity:'ok',legacyRows:Object.fromEntries(
    Object.entries(reference).map(([key,rows])=>[key,rows.length])),
    legacySha256:sha(reference),shadow2Rows:newRows.length,shadow2Sha256:sha(newRows),
    checkpointLast:start+119*MIN,backupRestore:true,rollback:true,rollForward:true}));
} finally {
  if (store) store.close();
  if (!dirPath.startsWith(resolve(tmpdir())+'\\') && !dirPath.startsWith(resolve(tmpdir())+'/')) {
    throw Error('Unexpected temporary directory');
  }
  rmSync(dirPath,{recursive:true,force:true});
}
