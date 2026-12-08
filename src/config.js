// New journal policy and schema; V1.0 data is archived separately.
export const VERSION='1.1.0-rc1';
export const APP_VERSION='1.3.0-shadow.2';
export const SYMBOLS=['BTCUSDT','ETHUSDT','SOLUSDT','XRPUSDT','NEARUSDT','AVAXUSDT','WIFUSDT'];
export const TF=['1','3','5','15','30','60','240','D'];
export const MIN=60000;
export const ms=t=>t==='D'?1440*MIN:Number(t)*MIN;
export const floor=(t,interval)=>Math.floor(t/ms(interval))*ms(interval);
export const ext=t=>['1','3'].includes(t)?['15']:['5','15'].includes(t)?['30','60']:[];
export const num=(name,def,min,max)=>{const n=Number(process.env[name]??def);if(!Number.isFinite(n)||n<min||n>max)throw Error(`Invalid ${name}`);return n;};
export const cfg={symbols:(process.env.SYMBOLS||SYMBOLS.join(',')).split(',').map(s=>s.trim().toUpperCase()),port:num('PORT',3000,1,65535),dir:process.env.DATA_DIR||'./data-v11',backfill:num('BACKFILL_BARS',400,100,1000),minuteBackfill:num('BACKFILL_1M_BARS',4320,100,10080),diskMB:num('DISK_LIMIT_MB',1000,100,100000),binBps:num('BIN_BPS',2.5,0.5,100),grace:num('FINALIZE_SECONDS',25,10,120)*1000,telegramToken:process.env.TELEGRAM_BOT_TOKEN||'',telegramChat:process.env.TELEGRAM_CHAT_ID||'',telegramTypes:(process.env.TELEGRAM_EVENTS||'MSS,SWEEP_RECLAIM,FAILED_BREAK').split(','),telegramSymbols:(process.env.TELEGRAM_SYMBOLS||SYMBOLS.join(',')).split(','),demo:process.env.DEMO_MODE==='1',rest:process.env.BYBIT_REST||'https://api.bybit.com',ws:process.env.BYBIT_WS||'wss://stream.bybit.com/v5/public/linear'};
if(cfg.symbols.length<1||cfg.symbols.length>7||new Set(cfg.symbols).size!==cfg.symbols.length||cfg.symbols.some(s=>!SYMBOLS.includes(s)))throw Error('SYMBOLS must be a unique subset of the seven configured USDT perpetuals');
Object.assign(cfg,{captureRevision:2,preMinutes:15,postMinutes:30,flowHours:48,liqMinUSD:num('LIQ_BURST_MIN_USD',25000,100,1e9)});
cfg.shadowJournalMiB=num('FUSION_SHADOW_JOURNAL_MIB',Math.min(64,cfg.diskMB*.08),1,cfg.diskMB);
cfg.shadowCheckpointMiB=num('FUSION_SHADOW_CHECKPOINT_MIB',Math.min(16,cfg.diskMB*.02),1,cfg.diskMB);
export const finite=n=>Number.isFinite(n);
export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export function validBar(b,t){return [b.ts,b.o,b.h,b.l,b.c,b.v,b.q].every(finite)&&b.ts===floor(b.ts,t)&&b.l>0&&b.h>=Math.max(b.o,b.c)&&b.l<=Math.min(b.o,b.c)&&b.v>=0&&b.q>=0;}

export const detector=Object.freeze({pivotBars:num('PIVOT_BARS',2,1,5),mssBodyATR:num('MSS_BODY_ATR',1,0.1,5),eqTolATR:num('EQ_TOL_ATR',0.15,0.01,1),srWidthATR:num('SR_WIDTH_ATR',0.2,0.01,1),absDeltaRatio:num('ABS_DELTA_RATIO',0.2,0.05,0.9),imbalanceRatio:num('IMBALANCE_RATIO',3,1.5,10),sweepLookback:num('SWEEP_LOOKBACK_BARS',12,1,100)});
if(!Number.isInteger(detector.pivotBars)||!Number.isInteger(detector.sweepLookback))throw Error('Pivot and sweep lookback must be integers');
