import test from 'node:test';
import assert from 'node:assert/strict';
import {structureState,structureClose,swingBreak,pivots} from '../src/fusion-structure.js';
import {flowState,flowClose,stacked} from '../src/fusion-flow.js';
import {localState,localClose} from '../src/fusion-absorption.js';
import {exhaustionState,exhaustionClose} from '../src/fusion-exhaustion.js';

const width=300000, start=1796515200000; // UTC midnight
const bar=(i,o=100,h=101,l=99,c=100)=>({ts:start+i*width,o,h,l,c});
const tape=(rows,buy=10,sell=10,step=1)=>({rows,buy,sell,step,coverage:'RECONCILED',footprint:'BYBIT_RECONCILED_ROWS'});
const capture=()=>{const events=[];return {events,emit:(family,stage,data)=>events.push({family,stage,...data})}};
const none={references:[],value:null};
const anchor=(price,originAt)=>({price,originAt,confirmedAt:originAt+width,taken:false});

test('round 1: structure requires a strict crossing of the protected level after a continuation',()=>{
  const s=structureState().major;
  s.hi=anchor(110,start);
  s.lo=anchor(90,start+width);
  assert.equal(swingBreak(s,105,110,start+3*width),null);
  assert.equal(swingBreak(s,110,111,start+4*width).stage,'initial_break');
  assert.equal(s.protected.price,90);
  assert.equal(swingBreak(s,110,112,start+5*width),null);
  s.lo=anchor(96,start+3*width); // recorded before the preceding break
  s.hi=anchor(120,start+6*width);
  assert.equal(swingBreak(s,115,121,start+8*width).stage,'BOS');
  assert.equal(s.protected.price,90);
  assert.equal(swingBreak(s,100,95,start+9*width),null);
  const shift=swingBreak(s,95,89,start+10*width);
  assert.equal(shift.stage,'MSS');
  assert.equal(shift.lo,90);
  assert.equal(shift.originAt,start+width);
});

test('round 1: minor and major pivots require their own right-side history and ignore ties in this port',()=>{
  const xs=Array.from({length:11},(_,i)=>bar(i,100,i===5?110:101,99,100));
  assert.equal(pivots(xs.slice(3,7),2,2).hi,undefined);
  assert.equal(pivots(xs.slice(3,8),2,2).ts,xs[5].ts);
  assert.equal(pivots(xs.slice(0,10),5,5).hi,undefined);
  assert.equal(pivots(xs,5,5).hi,110);
  xs[6].h=110;
  assert.equal(pivots(xs,5,5).hi,null);
});

test('round 1: prior pool uses frozen ATR tolerance, a wick sweep is not BOS, gap resets anchors',()=>{
  const s=structureState();
  const {events,emit}=capture();
  for (let i=0;i<14;i++) structureClose(s,bar(i),width,.1,emit);
  structureClose(s,bar(14,100,108,99,101),width,.1,emit);
  structureClose(s,bar(15),width,.1,emit);
  assert.equal(s.pools.length,0);
  structureClose(s,bar(16),width,.1,emit);
  const pool=s.pools.find(x=>x.price===108);
  assert.equal(pool.originAt,bar(14).ts);
  assert.equal(pool.confirmedAt,bar(17).ts);
  structureClose(s,bar(17,100,108.5,99,108),width,.1,emit);
  assert.equal(pool.status,'swept');
  assert.equal(s.minor.bias,0);
  assert.equal(events.find(e=>e.stage==='swept'&&e.family==='liquidity_pool').side,-1);
  structureClose(s,bar(19,108,111,107,110),width,.1,emit);
  assert.equal(s.minor.hi,null);
  assert.equal(s.atr,0);
  assert.equal(events.some(e=>e.stage==='source_gap'),true);
});

test('round 1: gap formation, mitigation, opposite wick OB, and qualified displacement',()=>{
  const s=structureState(), {events,emit}=capture();
  for (let i=0;i<14;i++) structureClose(s,bar(i),width,.1,emit);
  structureClose(s,bar(14,100,101,98,99),width,.1,emit);
  structureClose(s,bar(15,101,106,100,105),width,.1,emit);
  s.minor.hi=anchor(105,bar(13).ts);
  structureClose(s,bar(16,105,112,104,111),width,.1,emit);
  const fvg=events.find(e=>e.family==='FVG');
  const ob=s.zones.find(z=>z.family==='order_block');
  assert.deepEqual([fvg.stage,fvg.lo,fvg.hi,fvg.qualified],['created',101,104,true]);
  assert.deepEqual([ob.lo,ob.hi,ob.originAt,ob.qualified],[98,101,bar(14).ts,true]);
  assert.equal(s.zones.find(z=>z.family==='FVG').mitigation,0);
  structureClose(s,bar(17,108,109,102,106),width,.1,emit);
  assert.equal(events.some(e=>e.family==='FVG'&&e.stage==='partial'),true);
  structureClose(s,bar(18,106,108,97,97),width,.1,emit);
  assert.equal(events.some(e=>e.family==='order_block'&&e.stage==='invalidated'),true);
});

test('round 1: a major break freezes the protected origin and waits for its post-break opposing range edge',()=>{
  const s=structureState(), {events,emit}=capture();
  for (let i=0;i<14;i++) structureClose(s,bar(i),width,.1,emit);
  s.major.hi=anchor(103,bar(9).ts);
  s.major.lo=anchor(97,bar(10).ts);
  structureClose(s,bar(14,100,109,99,108),width,.1,emit);
  assert.equal(s.range,null);
  for (let i=15;i<=19;i++) structureClose(s,bar(i,106,108,104,107),width,.1,emit);
  assert.equal(s.range.midpoint,103);
  assert.equal(s.range.pivotAt,bar(14).ts);
  structureClose(s,bar(20,107,111,105,110),width,.1,emit);
  assert.equal(s.range,null);
  assert.equal(events.some(e=>e.family==='dealing_range'&&e.stage==='invalidated'),true);
});

test('round 1: diagonal stacks require adjacent rows, a positive opposite row, and three consecutive ratios',()=>{
  const {events,emit}=capture();
  stacked(tape([[99,0,1],[100,4,1],[101,5,1],[102,6,1],[104,100,1]]),bar(0),emit);
  assert.equal(events.length,1);
  assert.deepEqual([events[0].lo,events[0].hi,events[0].minimumRatio],[100,102,4]);
  events.length=0;
  stacked(tape([[99,0,0],[100,4,0],[101,5,0],[102,6,0]]),bar(0),emit);
  assert.equal(events.length,0);
});

test('round 1: trap starts from a known reference using outside executed pressure and needs a strict reclaim',()=>{
  const s=flowState(),{events,emit}=capture();
  const ref={references:[{price:101,at:start+width,source:'fusion_structure'}],value:null};
  flowClose(s,bar(0),width,'5',.1,tape([[100,5,5]]),none,emit);
  flowClose(s,bar(1,100,104,99,102),width,'5',.1,tape([[102,18,1],[100,2,4]],20,5),ref,emit);
  flowClose(s,bar(2,102,103,99,101),width,'5',.1,tape([[101,10,10]]),none,emit);
  assert.equal(events.some(e=>e.family==='trapped_trader'),false);
  flowClose(s,bar(3,101,103,99,100),width,'5',.1,tape([[100,10,10]]),none,emit);
  const x=events.find(e=>e.family==='trapped_trader');
  assert.deepEqual([x.stage,x.side,x.referenceAt,x.failureAt],['delayed',-1,start+width,start+3*width]);
});

test('round 1: auction freezes value, distinguishes outside-close failure and later acceptance',()=>{
  const s=flowState(),{events,emit}=capture();
  const refs={references:[],value:{lo:98,hi:102,at:start}};
  const no={coverage:'UNAVAILABLE'};
  flowClose(s,bar(0),width,'5',.1,no,refs,emit);
  flowClose(s,bar(1,100,104,99,103),width,'5',.1,no,refs,emit);
  flowClose(s,bar(2,103,105,99,101),width,'5',.1,no,none,emit);
  flowClose(s,bar(3),width,'5',.1,no,none,emit);
  flowClose(s,bar(4),width,'5',.1,no,none,emit);
  assert.deepEqual(events.filter(e=>e.family==='auction').map(e=>e.stage),['failed','inside_acceptance']);
  assert.equal(events[0].referenceAt,start);
});

test('round 1: session CVD stays unavailable after missing flow until a fully covered UTC rollover',()=>{
  const s=flowState(),{emit}=capture(), x=tape([[100,10,5]],10,5);
  const midnight=Math.floor(start/86400000)*86400000;
  flowClose(s,{...bar(0),ts:midnight},width,'5',.1,x,none,emit);
  assert.equal(s.status.sessionCvd,5);
  flowClose(s,{...bar(1),ts:midnight+width},width,'5',.1,{coverage:'UNAVAILABLE'},none,emit);
  flowClose(s,{...bar(2),ts:midnight+2*width},width,'5',.1,x,none,emit);
  assert.equal(s.status.sessionCvd,null);
  assert.equal(s.status.delta,5);
  flowClose(s,{...bar(0),ts:midnight+86400000},width,'5',.1,x,none,emit);
  assert.equal(s.status.sessionCvd,5);
});

test('round 1: RAW requires prior baseline, conservative wick pressure and confirmed rejection',()=>{
  const s=flowState(),{events,emit}=capture();
  for (let i=0;i<50;i++) {
    flowClose(s,bar(i,100,110,90,100),width,'5',1,tape([[90,1,1],[99,5,5],[106,1,1]],7,7),none,emit);
  }
  flowClose(s,bar(50,100,110,90,96),width,'5',1,tape([[100,1,5],[108,14,1]],15,6),none,emit);
  const a=events.find(e=>e.family==='raw_absorption');
  assert.deepEqual([a.side,a.lo,a.grade,a.edgeQty,a.opposingCeiling],[-1,108,3,14,1]);
  flowClose(s,bar(51),width,'5',1,{coverage:'UNAVAILABLE'},none,emit);
  assert.equal(s.raw,null);
});

test('round 1: frozen local band requires a genuine repeat before confirming rejection',()=>{
  const s=localState(),structure=structureState(), {events,emit}=capture();
  structure.atr=20;
  structure.sr.push({scope:'major',side:1,lo:105,hi:110,confirmedAt:start,originAt:start-width});
  const load=()=>Array.from({length:3},()=>({bar:bar(0,100,110,90,103),prior:tape([[108,5,1]],5,1)}));
  const observed=tape([[108,20,1]],20,1);
  localClose(s,bar(1,104,110,100,105),width,1,observed,structure,{},load,emit);
  assert.deepEqual(events.map(e=>e.stage),['candidate']);
  localClose(s,bar(2,105,110,99,104),width,1,observed,structure,{},load,emit);
  assert.deepEqual(events.map(e=>e.stage),['candidate','supported']);
  assert.equal(events[1].attempts,2);
  localClose(s,bar(4),width,1,observed,structure,{},load,emit);
  assert.equal(events.at(-1).stage,'uncertain');
});

test('round 1: directional exhaustion uses past pressure, emits warning, then later opposing response',()=>{
  const s=exhaustionState(),{events,emit}=capture();
  for(let i=0;i<100;i++) exhaustionClose(s,bar(i),width,.1,tape(null,10,10),emit);
  exhaustionClose(s,bar(100,100,103,99,101.5),width,.1,tape(null,25,5),emit);
  exhaustionClose(s,bar(101,101.5,104,101,103),width,.1,tape(null,25,5),emit);
  exhaustionClose(s,bar(102,103,104,101,102.8),width,.1,tape(null,3,15),emit);
  assert.equal(events.find(e=>e.side===1)?.stage,'stage_1');
  exhaustionClose(s,bar(103,102.8,103,100,101.8),width,.1,tape(null,5,25),emit);
  assert.deepEqual(events.filter(e=>e.side===1).map(e=>e.stage),['stage_1','stage_3']);
  assert.equal(events.at(-1).originAt,bar(100).ts);
});

test('round 1: paired CVD swing needs strict price divergence and both right-hand closes',()=>{
  const s=flowState(),{events,emit}=capture();
  const highs=[101,103,106,103,101,102,104,108,104,102];
  const centers=[100,100,100,100,100,100,100,100,100,100];
  const midnight=Math.floor(start/86400000)*86400000;
  for(let i=0;i<highs.length;i++){
    const b={...bar(i,100,highs[i],99,centers[i]),ts:midnight+i*width};
    flowClose(s,b,width,'5',.1,tape([[100,1,1]],i<=2?12:2,i<=2?2:9),none,emit);
    if(i<9) assert.equal(events.some(e=>e.family==='cvd_divergence'),false);
  }
  const match=events.find(e=>e.family==='cvd_divergence');
  assert.deepEqual([match.side,match.originAt,match.referenceAt],[-1,midnight+7*width,midnight+2*width]);
});
