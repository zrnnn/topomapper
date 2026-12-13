import test from 'node:test';
import assert from 'node:assert/strict';
import {createMapTileSession,loadMapTiles,jsonLength} from '../src/lib/map-tiles.js';
import {areaPlan} from '../src/lib/area-plan.js';
const bounds={sw:{lat:0,lng:0},ne:{lat:.05,lng:.05}};
test('Initial tiles cover the whole selection and each is at most nine square km',()=>{
  const session=createMapTileSession(bounds);
  assert.equal(session.total,4);
  assert.ok(session.pending.every(tile=>areaPlan(tile.bounds).km2<=9));
  const planar=b=>(b.ne.lat-b.sw.lat)*(b.ne.lng-b.sw.lng);
  assert.ok(Math.abs(session.pending.reduce((n,t)=>n+planar(t.bounds),0)-planar(bounds))<1e-12);
  assert.throws(()=>createMapTileSession({sw:{lat:0,lng:0},ne:{lat:10,lng:10}}),/256/);
});
test('City overview can use fewer 36 square km tiles',()=>{
  const session=createMapTileSession({sw:{lat:0,lng:0},ne:{lat:.1,lng:.1}},{tileAreaKm2:36});
  assert.equal(session.total,4);
  assert.ok(session.pending.every(tile=>areaPlan(tile.bounds).km2<=36));
});
test('Only failing tiles subdivide, objects deduplicate and progress reaches full coverage',async()=>{
  const session=createMapTileSession(bounds),first=session.pending[0].bounds,second=session.pending[1].bounds,calls=[];
  const elements=await loadMapTiles(session,{request:async bbox=>{
    calls.push(bbox);if(bbox===second)throw new Error('query too large');
    return {elements:[{type:'way',id:1},{type:'relation',id:1}]};
  }});
  assert.equal(calls.filter(b=>b===first).length,1);
  assert.equal(session.done,7);assert.equal(session.total,7);
  assert.equal(elements.length,2);assert.equal(session.covered,1);
});
test('Cancellation retains completed tiles and retry resumes without downloading them again',async()=>{
  const session=createMapTileSession(bounds),controller=new AbortController(),calls=[];
  await assert.rejects(loadMapTiles(session,{signal:controller.signal,request:async bbox=>{
    calls.push(bbox);if(calls.length===2)controller.abort();return {elements:[{type:'way',id:calls.length}]};
  }}),{name:'AbortError'});
  assert.equal(session.done,1);
  const first=calls[0];
  await loadMapTiles(session,{request:async bbox=>{assert.notEqual(bbox,first);return {elements:[]};}});
  assert.equal(session.done,4);assert.equal(session.elements.size,1);
});
test('Repeated failures have bounded subdivision and preserve the failed tile for retry',async()=>{
  const session=createMapTileSession({sw:{lat:0,lng:0},ne:{lat:.001,lng:.001}});
  let calls=0;
  await assert.rejects(loadMapTiles(session,{request:async()=>{calls++;throw new Error('offline');}}),/offline/);
  assert.equal(calls,1);assert.equal(session.total,1);assert.equal(session.pending[0].depth,0);
});
test('Concurrent loading uses independent lanes without exceeding three requests',async()=>{
  const session=createMapTileSession(bounds),lanes=new Set();let active=0,peak=0;
  await loadMapTiles(session,{concurrency:3,request:async(_bbox,_progress,lane)=>{
    lanes.add(lane);active++;peak=Math.max(peak,active);await new Promise(resolve=>setTimeout(resolve,5));active--;return {elements:[]};
  }});
  assert.deepEqual([...lanes].sort(),[0,1,2]);assert.equal(peak,3);
});

test('A tile rejected by the retained-memory limit remains pending and can be resumed',async()=>{
  const session=createMapTileSession(bounds);
  session.bytes=64*1024*1024;
  await assert.rejects(loadMapTiles(session,{request:async()=>({elements:[{type:'way',id:7}]})}),/64 MB/);
  assert.equal(session.done,0);assert.equal(session.elements.size,0);
  assert.equal(session.pending.length,session.total);
  session.bytes=0;
  await loadMapTiles(session,{request:async()=>({elements:[]})});
  assert.equal(session.covered,1);
});

test('A narrow corridor gets full coverage in the long direction without tiny crosswise strips',()=>{
  const bounds={sw:{lat:0,lng:0},ne:{lat:.006,lng:1}};
  const session=createMapTileSession(bounds);
  assert.ok(session.total<=9);
  assert.ok(session.pending.every(t=>t.bounds.sw.lat===0&&t.bounds.ne.lat===.006));
  assert.deepEqual(session.pending.at(-1).bounds.ne,bounds.ne);
  assert.ok(session.pending.every(t=>areaPlan(t.bounds).km2<=9));
});

test('Retained map data size is estimated without serializing each element',()=>{
  const exact=[{},[],{type:'way',id:123,nodes:[1,22,-333],tags:{name:'Spree "Ufer"'.replace(/"/g,''),area:true,layer:null,bridge:false}},
    {a:[],b:{},skip:undefined},[undefined,null,0]];
  for(const value of exact)assert.equal(jsonLength(value),JSON.stringify(value).length);
  // Overpass coordinates have at most seven decimals and count as full width, so the estimate never undercounts them.
  const way={type:'way',id:987654321,geometry:Array.from({length:50},(_,i)=>({lat:+(52.5+i*1.234567e-5).toFixed(7),lon:+(-13.4-i*7.654321e-6).toFixed(7)}))};
  const actual=JSON.stringify(way).length;
  assert.ok(jsonLength(way)>=actual && jsonLength(way)<=actual*1.1);
});

test('JSON size estimate counts escaped characters',async()=>{
  const {jsonLength}=await import('../src/lib/map-tiles.js');
  const value={name:'Say "hi"\\\n\t'};
  assert.ok(jsonLength(value)>=JSON.stringify(value).length);
});
