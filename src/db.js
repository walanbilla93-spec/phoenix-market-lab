import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {registerWindow} from './selective.js';
import {VERSION,ms} from './config.js';
export class Store{
 constructor(dir){mkdirSync(dir,{recursive:true});this.path=join(dir,'market-lab.sqlite');this.db=new DatabaseSync(this.path);this.db.exec(`PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA cache_size=-12000; PRAGMA temp_store=FILE; PRAGMA wal_autocheckpoint=250; PRAGMA journal_size_limit=4194304;
 CREATE TABLE IF NOT EXISTS candles(s TEXT,t TEXT,ts INTEGER,o REAL,h REAL,l REAL,c REAL,v REAL,q REAL,received INTEGER,source TEXT,PRIMARY KEY(s,t,ts)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS state(s TEXT,t TEXT,last INTEGER,version TEXT,data TEXT,PRIMARY KEY(s,t)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS context(s TEXT,t TEXT,ts INTEGER,data TEXT,PRIMARY KEY(s,t,ts)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,s TEXT,t TEXT,ts INTEGER,detected INTEGER,type TEXT,side TEXT,price REAL,data TEXT,version TEXT,source TEXT);
 CREATE TABLE IF NOT EXISTS journal_context(s TEXT,t TEXT,ts INTEGER,data TEXT,PRIMARY KEY(s,t,ts)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS evidence_windows(id TEXT PRIMARY KEY,s TEXT,start INTEGER,end INTEGER) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS evidence_window_time ON evidence_windows(s,start,end);
 CREATE INDEX IF NOT EXISTS evidence_window_end ON evidence_windows(s,end,start);
 CREATE TABLE IF NOT EXISTS evidence_minutes(s TEXT,ts INTEGER,payload TEXT,PRIMARY KEY(s,ts)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS evidence_footprints(s TEXT,ts INTEGER,payload TEXT,PRIMARY KEY(s,ts)) WITHOUT ROWID;
 CREATE VIEW IF NOT EXISTS event_full AS SELECT e.id,e.s,e.t,e.ts,e.detected,e.type,e.side,e.price,CASE WHEN e.type='LIQUIDATION_BURST' THEN e.data ELSE json_patch(COALESCE(c.data,'{}'),e.data) END AS data,e.version,e.source FROM events e LEFT JOIN journal_context c ON c.s=e.s AND c.t=e.t AND c.ts=e.ts;
 CREATE INDEX IF NOT EXISTS events_time ON events(ts DESC,id); CREATE INDEX IF NOT EXISTS events_filter ON events(s,t,type,ts DESC);
 CREATE TABLE IF NOT EXISTS outcomes(id TEXT,horizon INTEGER,asof INTEGER,status TEXT,data TEXT,PRIMARY KEY(id,horizon)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS pending(id TEXT,horizon INTEGER,s TEXT,t TEXT,ts INTEGER,due INTEGER,price REAL,side TEXT,sl REAL,tp REAL,PRIMARY KEY(id,horizon)) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS pending_due ON pending(s,t,due);
 CREATE TABLE IF NOT EXISTS flow(s TEXT,ts INTEGER,buy REAL,sell REAL,turnover REAL,quality TEXT,reason TEXT,bins TEXT,liqBuy REAL,liqSell REAL,oi REAL,funding REAL,book REAL,meta TEXT,PRIMARY KEY(s,ts)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS profiles(s TEXT,kind TEXT,start INTEGER,asof INTEGER,data TEXT,PRIMARY KEY(s,kind,start)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY,note TEXT,label TEXT,updated INTEGER) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS alerts(id TEXT PRIMARY KEY,attempts INTEGER DEFAULT 0,next INTEGER,status TEXT);
 CREATE TABLE IF NOT EXISTS candle_conflicts(s TEXT,t TEXT,ts INTEGER,firstSeen INTEGER,source TEXT,original TEXT,alternate TEXT,PRIMARY KEY(s,t,ts)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS liquidation_archive(s TEXT,ts INTEGER,payload TEXT,PRIMARY KEY(s,ts)) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS events_type_time ON events(type,ts DESC);
 CREATE TABLE IF NOT EXISTS issues(id INTEGER PRIMARY KEY,ts INTEGER,kind TEXT,s TEXT,t TEXT,detail TEXT);
 CREATE INDEX IF NOT EXISTS issues_time ON issues(ts);
 `);this.cache=new Map();this.issueTimes=new Map();}
 stmt(sql){if(!this.cache.has(sql))this.cache.set(sql,this.db.prepare(sql));return this.cache.get(sql)}
 run(sql,...p){return this.stmt(sql).run(...p)} all(sql,...p){return this.stmt(sql).all(...p)} get(sql,...p){return this.stmt(sql).get(...p)}
 tx(fn){this.db.exec('BEGIN IMMEDIATE');try{const r=fn();this.db.exec('COMMIT');return r}catch(e){this.db.exec('ROLLBACK');throw e}}
 putBar(s,t,b,received,source){const old=this.get('SELECT o,h,l,c,v,q FROM candles WHERE s=? AND t=? AND ts=?',s,t,b.ts);if(old){if(['o','h','l','c','v','q'].some(k=>Math.abs(old[k]-b[k])>1e-8*Math.max(1,Math.abs(b[k])))){this.run('INSERT OR IGNORE INTO candle_conflicts VALUES(?,?,?,?,?,?,?)',s,t,b.ts,received,source,JSON.stringify(old),JSON.stringify(b));this.issue('CANDLE_CONFLICT',s,t,`Immutable candle ${b.ts} differs from ${source}`);}return false;}this.run('INSERT INTO candles VALUES(?,?,?,?,?,?,?,?,?,?,?)',s,t,b.ts,b.o,b.h,b.l,b.c,b.v,b.q,received,source);return true;}
 issue(kind,s='',t='',detail=''){const k=kind+':'+s+':'+t,now=Date.now();if(this.issueTimes.has(k)&&now-this.issueTimes.get(k)<60000)return;this.issueTimes.set(k,now);if(this.issueTimes.size>512)this.issueTimes.delete(this.issueTimes.keys().next().value);this.run('INSERT INTO issues(ts,kind,s,t,detail) VALUES(?,?,?,?,?)',Date.now(),kind,s,t,String(detail).slice(0,1000));}
 setMeta(k,v){this.run('INSERT OR REPLACE INTO meta VALUES(?,?)',k,JSON.stringify(v))} meta(k){const r=this.get('SELECT value FROM meta WHERE key=?',k);return r?JSON.parse(r.value):null;}
 state(s,t){const r=this.get('SELECT * FROM state WHERE s=? AND t=?',s,t);if(!r)return null;if(r.version!==VERSION)throw Error('Detector version mismatch: migration required');const data=JSON.parse(r.data);for(const k of ['high','low'])if(data[k])data[k]=data.levels.find(x=>x.id===data[k].id)||data[k];return {last:r.last,data};}
 saveState(s,t,b,data,summary){this.run('INSERT OR REPLACE INTO state VALUES(?,?,?,?,?)',s,t,b.ts,VERSION,JSON.stringify(data));if(!['1','3','5'].includes(t))this.run('INSERT OR REPLACE INTO context VALUES(?,?,?,?)',s,t,b.ts+ms(t),JSON.stringify(summary));}
 context(s,t,asof){const r=this.get('SELECT ts,data FROM context WHERE s=? AND t=? AND ts<=? ORDER BY ts DESC LIMIT 1',s,t,asof);return r?{asof:r.ts,...JSON.parse(r.data)}:null;}
 addEvent(e,notify,config){const {context,structure,flow,bar,warm,...small}=e.data;if(e.type!=='LIQUIDATION_BURST')this.run('INSERT OR IGNORE INTO journal_context VALUES(?,?,?,?)',e.s,e.t,e.ts,JSON.stringify({context,structure,flow,bar,warm}));const result=this.run('INSERT OR IGNORE INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?)',e.id,e.s,e.t,e.ts,e.detected,e.type,e.side,e.price,JSON.stringify({...((e.type==='LIQUIDATION_BURST')?e.data:small),captureRevision:config?.captureRevision??1}),VERSION,e.source);if(!result.changes)return;if(config)registerWindow(this,e,config);if(e.side!=='NEUTRAL'||e.type==='CONTROL_SAMPLE')for(const n of [5,10,20])this.run('INSERT INTO pending VALUES(?,?,?,?,?,?,?,?,?,?)',e.id,n,e.s,e.t,e.ts,e.ts+n*ms(e.t),e.price,e.side,e.data.sl??null,e.data.tp??null);if(notify)this.run('INSERT OR IGNORE INTO alerts VALUES(?,0,?,?)',e.id,Date.now(),'pending');}
 sizes(){const out={};for(const [k,x] of [['database',''],['wal','-wal'],['shm','-shm']]){try{out[k]=statSync(this.path+x).size}catch{out[k]=0}}return out;}
 size(){return ['', '-wal','-shm'].reduce((a,x)=>{try{return a+statSync(this.path+x).size}catch{return a}},0)}
 close(){this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');this.db.close();}
}
