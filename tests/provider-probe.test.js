import test from 'node:test';
import assert from 'node:assert/strict';
import {probeProviders,rankProviders,metadataProbe,orderByHealth} from '../src/lib/provider-probe.js';
import {rankProviders as rankMapProviders,providerHealth,recordProviderHealth,MAP_PROVIDERS,requestMapData} from '../src/lib/map-service.js';
import {adaptiveLimit} from '../src/lib/request-retry.js';
import {loadTiles,loadMapterhorn} from '../src/lib/terrain.js';
import {TERRAIN_MIRRORS} from '../src/lib/map-providers.js';
import {cacheBytes} from '../src/lib/data-cache.js';
import {yLatitude} from '../src/lib/terrain.js';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Answers after `delay` ms unless the probe round aborts it first.
const delayed=(delay,response)=>(_url,{signal})=>new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>resolve(response()),delay);
  signal.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason);},{once:true});
});
const overpassReply=()=>Response.json({version:.6,osm3s:{timestamp_osm_base:'2026-12-13T17:00:00Z'},elements:[{type:'node',id:1}]});

test('A probe round ranks answering mirrors by latency, failures last, and stops after enough answers',async()=>{
  const urls=['https://slow.rank.test/m','https://broken.rank.test/m','https://fast.rank.test/m','https://late.rank.test/m'];
  const calls=[],aborted=[];
  const fetchImpl=(url,init)=>{
    calls.push(url);
    if(url.includes('broken'))return Promise.resolve(new Response(null,{status:503}));
    const delay={slow:30,fast:5,late:400}[new URL(url).hostname.split('.')[0]];
    return delayed(delay,()=>Response.json({tiles:[]}))(url,init).catch(error=>{aborted.push(url);throw error;});
  };
  const order=await probeProviders('rank-fixture',urls,{probe:metadataProbe,fetchImpl,persist:false,enough:2,timeoutMs:1000});
  assert.deepEqual(order,['https://fast.rank.test/m','https://slow.rank.test/m','https://late.rank.test/m','https://broken.rank.test/m']);
  assert.deepEqual(aborted,['https://late.rank.test/m'],'The remaining check stops once two mirrors answered');
  calls.length=0;
  assert.deepEqual(await probeProviders('rank-fixture',urls,{probe:metadataProbe,fetchImpl,persist:false}),order);
  assert.deepEqual(calls,[],'A category is probed at most once per interval');
});

test('A failed or offline probe round keeps the configured order and retries after a minute',async t=>{
  const urls=['https://a.offline.test/m','https://b.offline.test/m'];
  let calls=0;
  const fetchImpl=async()=>{calls++;throw new TypeError('offline');};
  assert.deepEqual(await probeProviders('offline-fixture',urls,{probe:metadataProbe,fetchImpl,persist:false}),urls);
  assert.deepEqual(await probeProviders('offline-fixture',urls,{probe:metadataProbe,fetchImpl,persist:false}),urls);
  assert.equal(calls,2,'No new round inside the offline retry window');
  t.mock.timers.enable({apis:['Date'],now:Date.now()+61000});
  await probeProviders('offline-fixture',urls,{probe:metadataProbe,fetchImpl,persist:false});
  assert.equal(calls,4);
  t.mock.timers.reset();
  // A mirror timing out is slow, not failed, and keeps its place before failures.
  const entries=new Map([['x',{state:'failed',at:Date.now()}],['y',{state:'slow',at:Date.now()}],['z',{state:'ok',latency:9,at:Date.now()}]]);
  assert.deepEqual(orderByHealth(['x','y','z'],entries),['z','y','x']);
});

test('Concurrent jobs share one probe round and a cancelled caller does not cancel it',async()=>{
  const urls=['https://a.shared.test/m','https://b.shared.test/m'];
  let calls=0;
  const fetchImpl=(url,init)=>{calls++;return delayed(20,()=>Response.json({}))(url,init);};
  const controller=new AbortController();
  const first=probeProviders('shared-fixture',urls,{probe:metadataProbe,fetchImpl,persist:false,signal:controller.signal});
  const second=probeProviders('shared-fixture',urls,{probe:metadataProbe,fetchImpl,persist:false});
  controller.abort();
  await assert.rejects(first,{name:'AbortError'});
  assert.equal((await second).length,2);
  assert.equal(calls,2);
});

test('Overpass probes demote a mirror returning an error page, pause it, and never probe .ru or personal setups',async()=>{
  const custom='https://overpass.example-private.test/key/api/interpreter';
  const [coffee,fossgis,vk]=MAP_PROVIDERS;
  const probed=[];
  const fetchImpl=async(url,init)=>{
    probed.push(url);
    assert.equal(init.method,'POST');
    assert.match(decodeURIComponent(init.body),/node\(1\);out ids;/);
    if(url===coffee)return new Response('<html>runtime error: open64</html>',{headers:{'Content-Type':'text/html'}});
    if(url===fossgis)return Response.json({error:'banned'});
    return overpassReply();
  };
  // A personal endpoint goes first anyway: its public fallbacks are not probed.
  const order=await rankProviders('overpass',{endpoints:[custom,...MAP_PROVIDERS],fetchImpl,persist:false});
  assert.deepEqual(probed,[]);
  assert.equal(order[0],custom,'A personal endpoint keeps its first place');
  assert.equal(order.at(-1),vk,'The .ru service stays the last resort');
  await rankProviders('overpass',{fetchImpl,persist:false});
  assert.deepEqual(probed.sort(),[coffee,fossgis].sort(),'The .ru last resort is never probed');
  assert.equal(providerHealth(coffee).state,'failed');
  // The unprobed .ru mirror stays usable, so the failed ones may pause.
  assert.ok(providerHealth(coffee).paused && providerHealth(fossgis).paused);
  // The real request skips both paused mirrors without sending them a query.
  const sent=[];
  await requestMapData('query',{fetchImpl:async url=>{sent.push(url);return Response.json({elements:[]});}});
  assert.deepEqual(sent,[vk]);
});

test('A single new mirror failing its check next to a known-good one is paused',async()=>{
  const good='https://ovp.dresel.systems/api-as/interpreter',fresh='https://ovp.dresel.systems/api-ca/interpreter';
  await rankProviders('overpass',{endpoints:[good,'https://ovp.dresel.systems/api/interpreter'],fetchImpl:async()=>overpassReply(),persist:false});
  const probed=[];
  await rankProviders('overpass',{endpoints:[fresh,good],persist:false,
    fetchImpl:async url=>{probed.push(url);return new Response('<html>error</html>');}});
  assert.deepEqual(probed,[fresh],'Only the unchecked mirror is probed');
  assert.equal(providerHealth(fresh).state,'failed');
  assert.ok(providerHealth(fresh).paused);
});

test('Health records dated in the future are ignored',async()=>{
  const url='https://overpass.maprva.org/api/interpreter';
  recordProviderHealth(url,{state:'failed',at:Date.now()+3*3600e3});
  assert.ok(!providerHealth(url).paused);
  assert.equal(providerHealth(url).state,undefined);
  const a='https://future-a.probe.test/m',b='https://future-b.probe.test/m';
  let calls=0;
  const entries=new Map([[a,{state:'failed',at:Date.now()+3600e3}],[b,{state:'ok',latency:1,at:Date.now()}]]);
  assert.deepEqual(orderByHealth([a,b],entries),[b,a],'A future failure counts as unchecked, ranked after an answer');
  // A saved round from the future neither counts as fresh nor blocks a probe.
  await cacheBytes('provider-probe-v1:future-fixture',new TextEncoder().encode(JSON.stringify([
    {url:a,state:'failed',at:Date.now()+3600e3},{url:b,state:'ok',latency:1,at:Date.now()+3600e3}])));
  const restored=[];
  await probeProviders('future-fixture',[a,b],{probe:metadataProbe,onResults:results=>restored.push(...results),
    fetchImpl:async()=>{calls++;return Response.json({});}});
  assert.equal(calls,2);
  assert.ok(restored.every(result=>result.at<=Date.now()));
});

test('Concurrent rounds with different mirror lists in one category each probe their own mirrors',async()=>{
  const a=['https://a1.mix.test/m','https://a2.mix.test/m'],b=['https://b1.mix.test/m','https://b2.mix.test/m'];
  const seen=[];
  const fetchImpl=async url=>{seen.push(url);await wait(10);return Response.json({});};
  await Promise.all([probeProviders('mix-fixture',a,{probe:metadataProbe,fetchImpl,persist:false}),
    probeProviders('mix-fixture',b,{probe:metadataProbe,fetchImpl,persist:false})]);
  assert.deepEqual(seen.sort(),[...a,...b]);
});

test('A healthy mirror without history ranks by probe latency; completed requests still lead',async()=>{
  const a='https://ovp.dresel.systems/api-oc/interpreter',b='https://ovp.dresel.systems/api-af/interpreter';
  const fetchImpl=(url,init)=>delayed(url===a?40:5,overpassReply)(url,init);
  assert.deepEqual(await rankProviders('overpass',{endpoints:[a,b],fetchImpl,persist:false}),[b,a]);
  assert.deepEqual(rankMapProviders([a,b]),[b,a]);
});

test('Adaptive lanes grow after quick successes, halve after throttling and never exceed the cap',async()=>{
  const lanes=adaptiveLimit({min:2,max:6,initial:3,throttled:error=>/429/.test(error.message)});
  let active=0,peak=0;
  const task=async()=>{active++;peak=Math.max(peak,active);await wait(2);active--;};
  for(let round=0;round<6;round++)await Promise.all(Array.from({length:10},()=>lanes.run(task)));
  assert.equal(lanes.limit,6);
  assert.equal(peak,6);
  await assert.rejects(lanes.run(async()=>{throw new Error('HTTP 429');}),/429/);
  assert.equal(lanes.limit,3);
  await assert.rejects(lanes.run(async()=>{throw new Error('HTTP 429');}),/429/);
  await assert.rejects(lanes.run(async()=>{throw new Error('HTTP 429');}),/429/);
  assert.equal(lanes.limit,2,'The floor keeps progress possible');
  const controller=new AbortController();
  const blockers=[lanes.run(()=>wait(20)),lanes.run(()=>wait(20))];
  const queued=lanes.run(task,controller.signal);
  controller.abort();
  await assert.rejects(queued,{name:'AbortError'});
  await Promise.all(blockers);
  assert.equal(lanes.active,0);
});

// About 5 × 5 tiles at z10 around the Alps.
const n=1024,alps={sw:{lat:yLatitude(364/n)+1e-6,lng:536/n*360-180+1e-6},ne:{lat:yLatitude(360/n)-1e-6,lng:540/n*360-180-1e-6}};
const flatTile=size=>{const pixels=new Uint8ClampedArray(size*size*4);for(let i=0;i<pixels.length;i+=4){pixels[i]=128;pixels[i+3]=255;}return pixels;};

test('A damaged cache entry and an undecodable HTTP 200 recover on the next mirror and stay repaired offline',async()=>{
  const mirrors=['https://bad-image.dem.test/{z}/{x}/{y}.png','https://valid-image.dem.test/{z}/{x}/{y}.png'];
  await cacheBytes('terrain-image-v3:https://bad-image.dem.test/0/0/0.png',Uint8Array.of(0));
  const sent=[];
  const options={mirrors,rows:2,cols:2,maxZoom:0,fetchImpl:async url=>{
    sent.push(new URL(url).hostname);
    return new Response(Uint8Array.of(sent.length===2?1:0));
  },decode:async blob=>{
    if(!(new Uint8Array(await blob.arrayBuffer()))[0])throw Error('Not an image');
    return flatTile(256);
  }};
  assert.equal((await loadTiles(alps,options)).delta,0);
  assert.deepEqual(sent,['bad-image.dem.test','valid-image.dem.test']);
  await loadTiles(alps,{...options,fetchImpl:async()=>{throw Error('offline');}});
});

test('A late tile success cannot undo a rate limit on another lane of the same host',async()=>{
  const mirrors=['https://busy.dem.test/{z}/{x}/{y}.png','https://backup.dem.test/{z}/{x}/{y}.png'];
  let busy=0;
  const fetchImpl=async url=>{
    if(url.startsWith('https://busy.')){
      if(++busy===1)return new Response(null,{status:429,headers:{'Retry-After':'120'}});
      await wait(5);
    }else await wait(10);
    return new Response(Uint8Array.of(1));
  };
  await loadTiles(alps,{rows:600,cols:600,maxZoom:10,mirrors,fetchImpl,decode:async()=>flatTile(256)});
  assert.ok(busy>0 && busy<=4,'Only requests already in flight may reach the limited host, got '+busy);
});

test('Terrain tiles spread over equivalent mirrors within the per-host limit and fail over per tile',async()=>{
  const [primary,mirror]=['https://primary.dem.test/{z}/{x}/{y}.png','https://mirror.dem.test/{z}/{x}/{y}.png'];
  const active=new Map(),peak=new Map(),hits=new Map(),served=[];
  const fetchImpl=async url=>{
    const host=new URL(url).hostname;
    active.set(host,(active.get(host)??0)+1);
    peak.set(host,Math.max(peak.get(host)??0,active.get(host)));
    hits.set(host,(hits.get(host)??0)+1);
    await wait(host.startsWith('primary')?15:5);
    active.set(host,active.get(host)-1);
    // One primary tile is broken: that tile alone moves to the mirror.
    if(host.startsWith('primary')&&url.includes('/10/537/361'))return new Response(null,{status:500});
    served.push(new URL(url).pathname);
    return new Response(new Uint8Array(8));
  };
  const terrain=await loadTiles(alps,{rows:600,cols:600,maxZoom:10,mirrors:[primary,mirror],fetchImpl,decode:async()=>flatTile(256)});
  assert.equal(terrain.delta,0);
  assert.ok(peak.get('primary.dem.test')<=4 && peak.get('mirror.dem.test')<=4);
  assert.ok(hits.get('mirror.dem.test')>=2,'The mirror adds capacity');
  assert.equal(served.length,new Set(served).size,'Each tile is downloaded successfully once');
  assert.ok(served.includes('/10/537/361.png'));
});

test('All terrain mirrors failing reports the provider error so loadTerrain can try the next source',async()=>{
  const mirrors=['https://down-a.dem.test/{z}/{x}/{y}.png','https://down-b.dem.test/{z}/{x}/{y}.png'];
  const fetchImpl=async()=>new Response(null,{status:503});
  await assert.rejects(loadTiles(alps,{rows:600,cols:600,maxZoom:10,mirrors,fetchImpl,decode:async()=>flatTile(256)}),/HTTP 503|paused/);
  assert.equal(TERRAIN_MIRRORS.mapterhorn.length,2);
});

test('When every Overpass check fails the mirrors are demoted but not paused, so the job still tries them',async()=>{
  const a='https://ovp.dresel.systems/api-na/interpreter',b='https://ovp.dresel.systems/api-sa/interpreter';
  const fetchImpl=async()=>new Response('<html>error</html>');
  await rankProviders('overpass',{endpoints:[a,b],fetchImpl,persist:false});
  assert.equal(providerHealth(a).state,'failed');
  assert.ok(!providerHealth(a).paused && !providerHealth(b).paused);
  const sent=[];
  await requestMapData('query',{endpoints:[a,b],fetchImpl:async url=>{sent.push(url);return Response.json({elements:[]});}});
  assert.equal(sent.length,1);
});

test('A penalty from absorbed throttling halves the lanes and voids concurrent quick successes',async()=>{
  const lanes=adaptiveLimit({min:1,max:6,initial:4});
  lanes.penalize();
  assert.equal(lanes.limit,2);
  await Promise.all([lanes.run(()=>wait(5)),lanes.run(async()=>{await wait(1);lanes.penalize();})]);
  assert.equal(lanes.limit,1,'Neither task counted as a quick success');
  await lanes.run(()=>wait(1));
  assert.equal(lanes.limit,2);
});

const loadAlps=(mirrors,fetchImpl)=>loadTiles(alps,{rows:600,cols:600,maxZoom:10,mirrors,fetchImpl,decode:async()=>flatTile(256)});

test('Terrain failover keeps every host within its lane limit',async()=>{
  const mirrors=['https://cap-a.dem.test/{z}/{x}/{y}.png','https://cap-b.dem.test/{z}/{x}/{y}.png'];
  const active=new Map(),peak=new Map();
  await loadAlps(mirrors,async url=>{
    const host=new URL(url).hostname;
    active.set(host,(active.get(host)??0)+1);peak.set(host,Math.max(peak.get(host)??0,active.get(host)));
    await wait(10);
    active.set(host,active.get(host)-1);
    return host.startsWith('cap-a')?new Response(null,{status:503}):new Response(new Uint8Array(8));
  });
  assert.ok(peak.get('cap-b.dem.test')<=4,'mirror peak '+peak.get('cap-b.dem.test'));
});

test('A terrain outage pause steers host choice but never skips every host on the next load',async()=>{
  const mirrors=['https://blip-a.dem.test/{z}/{x}/{y}.png','https://blip-b.dem.test/{z}/{x}/{y}.png'];
  await assert.rejects(loadAlps(mirrors,async()=>{throw new TypeError('Failed to fetch');}),/unreachable/);
  let calls=0;
  const terrain=await loadAlps(mirrors,async()=>{calls++;return new Response(new Uint8Array(8));});
  assert.equal(terrain.delta,0);
  assert.equal(calls,25);
});

test('A rate-limited terrain host is skipped, and the real HTTP error is reported',async()=>{
  const limited='https://limit-b.dem.test/{z}/{x}/{y}.png',missing='https://limit-a.dem.test/{z}/{x}/{y}.png';
  await assert.rejects(loadAlps([limited],async()=>new Response(null,{status:429,headers:{'Retry-After':'120'}})),/HTTP 429/);
  let calls=0;
  await assert.rejects(loadAlps([limited],async()=>{calls++;return new Response(new Uint8Array(8));}),/paused/);
  assert.equal(calls,0,'A rate limit pause is honoured');
  await assert.rejects(loadAlps([missing,limited],async()=>new Response(null,{status:404})),/HTTP 404/);
});

test('Mapterhorn ranks its mirrors only for uncached tiles and stops after the first answer',async()=>{
  const bounds={sw:{lat:10,lng:10},ne:{lat:20,lng:20}};
  const decode=async()=>flatTile(512);
  await cacheBytes('terrain-image-v3:https://tiles.mapterhorn.com/0/0/0.webp',new Uint8Array(8));
  const sent=[];
  const terrain=await loadMapterhorn(bounds,{rows:2,cols:2,decode,fetchImpl:async url=>{sent.push(url);throw new TypeError('offline');}});
  assert.equal(terrain.delta,0);
  assert.deepEqual(sent,[],'A cached frame sends no health check');
  const aborted=[];
  await loadMapterhorn(bounds,{rows:300,cols:300,decode,fetchImpl:(url,init)=>{
    sent.push(String(url));
    if(String(url).endsWith('tiles.json'))return delayed(200,()=>Response.json({}))(url,init).catch(error=>{aborted.push(url);throw error;});
    if(String(url).endsWith('tilejson.json'))return Promise.resolve(Response.json({}));
    return Promise.resolve(new Response(new Uint8Array(8)));
  }});
  assert.deepEqual(aborted,['https://tiles.versatiles.org/tiles/elevation-raster/tiles.json'],'One answer is enough');
  assert.ok(sent.some(url=>url.startsWith('https://tiles.mapterhorn.com/5/')),'Tiles load from the answering host');
});
