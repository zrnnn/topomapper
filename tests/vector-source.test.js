import test from 'node:test';
import assert from 'node:assert/strict';
import {readVectorSource,tileManifest} from '../src/lib/vector-source.js';
import {readBounded} from '../src/lib/data-budget.js';
import {cacheBytes,cachedBytes} from '../src/lib/data-cache.js';
import {loadCityTiles} from '../src/lib/city-tiles.js';

const encode=s=>new TextEncoder().encode(s);
const parse=data=>JSON.parse(new TextDecoder().decode(data));

test('Tile manifests retain usable HTTPS alternatives and validate zoom and layer metadata',()=>{
  const root='https://source.example/tiles/metadata.json';
  const path='/{z}/{x}/{y}';
  const result=tileManifest(encode(JSON.stringify({maxzoom:-1,vector_layers:[null,{id:'water'}],
    tiles:[5,'http://one.example'+path,'https://u:p@one.example'+path,path,path,'https://two.example'+path]})),root);
  assert.deepEqual(result.templates,['https://source.example'+path,'https://two.example'+path]);
  assert.equal(result.meta.maxzoom,undefined);
  assert.deepEqual(result.meta.vector_layers,[{id:'water'}]);
  assert.throws(()=>tileManifest(encode('{"tiles":{}}'),root));
});

test('A damaged tile is recovered through an advertised mirror and the validated bytes survive an offline reload',async()=>{
  const urls=['https://first.fixture/14/1/1','https://second.fixture/14/1/1'];
  const calls=[],preference={preferred:0};
  const opts={preference,fetchImpl:async(url,init)=>{
    assert.equal(init.credentials,'omit');
    calls.push(url);return new Response(url===urls[0]?'{broken':'[19]');
  }};
  assert.deepEqual(await readVectorSource(urls,opts,parse),[19]);
  assert.deepEqual(calls,urls);
  assert.equal(preference.preferred,1);
  assert.deepEqual(await readVectorSource(urls,{fetchImpl:()=>assert.fail('Unnecessary transfer')},parse),[19]);
  const next=urls.map(url=>url+'2');
  await readVectorSource(next,opts,parse);
  assert.deepEqual(calls,[...urls,next[1]]);
});

test('A quota prevents further requests to the same service and cancellation stops mirror traversal',async()=>{
  const urls=['https://quota-tiles.fixture/1','https://alias-tiles.fixture/1'];
  let requests=0;
  const options={fetchImpl:async()=>{requests++;return new Response(null,{status:429,headers:{'retry-after':'90'}});}};
  await assert.rejects(readVectorSource(urls,options,parse),/429.*90 s/);
  await assert.rejects(readVectorSource(urls,options,parse),/429.*retry in/);
  assert.equal(requests,1);
  const job=new AbortController();
  await assert.rejects(readVectorSource(['https://cancel-tiles.fixture/1',urls[1]],{signal:job.signal,fetchImpl:async()=>{
    requests++;job.abort();return new Response('[]');
  }},parse),{name:'AbortError'});
  assert.equal(requests,2);
});

test('A short or corrupt cached tile is replaced, and a completed empty result stays reusable',async()=>{
  const urls=['https://replacement.fixture/1'];
  await cacheBytes('vector-v2:'+urls[0],encode('{'));
  let calls=0;
  const options={fetchImpl:async()=>{calls++;return new Response('[]');}};
  assert.deepEqual(await readVectorSource(urls,options,parse),[]);
  assert.deepEqual(await readVectorSource(urls,options,parse),[]);
  assert.equal(calls,1);
});

test('The city loader keeps the selected provider and requests the correct TMS row after a failed tile host',async t=>{
  const key='vector-v2:https://tiles.openfreemap.org/planet',previous=await cachedBytes(key);
  const future=Date.now()+2*86400000;
  const clock=t.mock.method(Date,'now',()=>future);
  const calls=[];
  try{
    await cacheBytes(key,encode(JSON.stringify({scheme:'tms',maxzoom:14,
      tiles:['https://first-tms.fixture/{z}/{x}/{y}','https://second-tms.fixture/{z}/{x}/{y}']})));
    const region={sw:{lat:52.50,lng:13.38},ne:{lat:52.53,lng:13.42}};
    const options={targetTiles:[{x:8800,y:5370,z:14}],fetchImpl:async url=>{
      calls.push(url);
      return url.includes('first-tms')?new Response(null,{status:502}):new Response(new Uint8Array());
    }};
    const state={shape:'rect',outputMode:'2d',wMm:200,hMm:200,renderBbox:region};
    const first=await loadCityTiles(state,options);
    assert.equal(first.coverage.done,1);
    assert.match(first.source,/OpenFreeMap/);
    assert.deepEqual(calls,['https://first-tms.fixture/14/8800/11013','https://second-tms.fixture/14/8800/11013']);
    await loadCityTiles(state,{...options,fetchImpl:()=>assert.fail('Warm reads must remain offline')});
  }finally{clock.mock.restore();if(previous)await cacheBytes(key,previous);}
});

test('Independent consumers share one transfer and the surviving consumer resumes after the owner cancels',async()=>{
  const urls=['https://shared-tile.fixture/1'],pending=new Map(),owner=new AbortController();
  const started=Promise.withResolvers();let requests=0;
  const fetchImpl=async(_url,{signal})=>{
    if(++requests===1){
      started.resolve();
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    }
    return new Response('[3]');
  };
  const first=readVectorSource(urls,{pending,fetchImpl,signal:owner.signal},parse);
  await started.promise;
  const second=readVectorSource(urls,{pending,fetchImpl},parse);
  await new Promise(resolve=>setImmediate(resolve));
  owner.abort();
  await assert.rejects(first,{name:'AbortError'});
  assert.deepEqual(await second,[3]);
  assert.equal(requests,2);
});

test('Stream reads can cancel a stalled body, reuse a single owned chunk and detach small slices from larger storage',async()=>{
  const job=new AbortController();let cancelled=false;
  const stalled=readBounded(new Response(new ReadableStream({cancel(){cancelled=true;}})),{signal:job.signal});
  job.abort();
  await assert.rejects(stalled,{name:'AbortError'});
  assert.ok(cancelled);
  const read=bytes=>readBounded(new Response(new ReadableStream({start(c){c.enqueue(bytes);c.close();}})));
  const bytes=new Uint8Array(32);
  assert.equal(await read(bytes),bytes);
  assert.equal((await read(bytes.subarray(0,8))).buffer.byteLength,8);
});

test('An Overture host ignoring byte ranges is cancelled, and a damaged header can be requested again',async()=>{
  const {openBuildingArchive}=await import('../src/lib/overture-buildings.js');
  let cancelled=false,calls=0;
  const options={release:'2026-01-01.9',fetchImpl:async(_url,{headers})=>{
    assert.equal(headers.Range,'bytes=0-16383');calls++;
    if(calls===1)return new Response(new ReadableStream({cancel(){cancelled=true;}}));
    if(calls===2)return new Response(new Uint8Array(16384),{status:206,headers:{'Content-Range':'bytes 0-16383/50000'}});
    return new Response(null,{status:429,headers:{'Retry-After':'70'}});
  }};
  await assert.rejects(openBuildingArchive(options),/range unavailable/);
  assert.ok(cancelled);
  await assert.rejects(openBuildingArchive(options),/magic number/);
  await assert.rejects(openBuildingArchive(options),e=>e.status===429&&e.until>=Date.now()+69000);
  assert.equal(calls,3);
});
