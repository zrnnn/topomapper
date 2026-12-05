import test from 'node:test';
import assert from 'node:assert/strict';
import {requestMapData,MAP_REQUEST_TIMEOUT_MS,MAP_QUERY_TIMEOUT_SECONDS,MAP_TOTAL_TIMEOUT_MS} from '../src/lib/map-service.js';
import {downloadLedger,readBounded,shareRequest} from '../src/lib/data-budget.js';

test('Parallel transfers share a byte ledger without consuming the core reservation',async()=>{
  const total=downloadLedger(20),core=total.lane(8),detail=total.lane(12);
  const [a,b]=[detail.lane(12),detail.lane(12)];
  await Promise.all([readBounded(new Response('123456'),{budget:a}),readBounded(new Response('abcdef'),{budget:b})]);
  assert.equal(total.bytes,12);
  assert.equal(a.maxBytes,a.bytes);
  assert.equal(b.maxBytes,b.bytes);
  assert.equal(core.maxBytes,8);
  await readBounded(new Response('12345678'),{budget:core});
  assert.equal(total.bytes,20);
});

test('A cancelled waiter leaves one shared transfer for the remaining caller',async()=>{
  const inFlight=new Map(),controller=new AbortController();
  let release,calls=0;
  const download=()=>{calls++;return new Promise(resolve=>{release=resolve;});};
  const first=shareRequest(inFlight,'tile',controller.signal,download);
  const second=shareRequest(inFlight,'tile',undefined,download);
  await Promise.resolve();
  controller.abort();
  await assert.rejects(first,{name:'AbortError'});
  release('features');
  assert.equal(await second,'features');
  assert.equal(calls,1);
  assert.equal(inFlight.size,0);
});
test('Third provider works and successful provider is reused for subsequent sections',async()=>{
  const endpoints=['https://one.test','https://two.test','https://three.test'],calls=[];
  const fetchImpl=async url=>{calls.push(url);return url===endpoints[2]?{ok:true,json:async()=>({elements:[]})}:{ok:false,status:503};};
  await requestMapData('query',{endpoints,fetchImpl});
  assert.deepEqual(calls,endpoints);calls.length=0;
  await requestMapData('query',{endpoints,fetchImpl});
  assert.deepEqual(calls,[endpoints[2]]);
});
test('Server timeout leaves room for transfer and fallback requests',()=>{
  assert.ok(MAP_REQUEST_TIMEOUT_MS>MAP_QUERY_TIMEOUT_SECONDS*1000);
  assert.ok(MAP_TOTAL_TIMEOUT_MS>MAP_REQUEST_TIMEOUT_MS*2);
  assert.ok(MAP_TOTAL_TIMEOUT_MS<300000);
});
test('Progress describes mirror selection and actual downloaded bytes',async()=>{
  const progress=[];let calls=0;
  await requestMapData('query',{endpoints:['https://failed.progress.test','https://working.progress.test'],preferLastSuccessful:false,progress:message=>progress.push(message),fetchImpl:async()=>++calls===1?{ok:false,status:503}:new Response('{"elements":[]}',{headers:{'Content-Encoding':'identity','Content-Length':'15'}})});
  assert.ok(progress.some(message=>/Looking for an available mirror/.test(message)));
  assert.ok(progress.some(message=>/Trying mirror working.progress.test/.test(message)));
  assert.ok(progress.some(message=>/15\/15 bytes loaded/.test(message)));
});

test('A recovered regional mirror is used ahead of the last resort after the first request fails',async()=>{
  const regional='https://ovp.dresel.systems/api/rerank-fixture',preferred='https://overpass.private.coffee/api/interpreter';
  const lastResort='https://maps.mail.ru/osm/tools/overpass/api/interpreter';
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const occupying=requestMapData('other layer',{endpoints:[regional],fetchImpl:async()=>{
    started.resolve();await release.promise;return Response.json({elements:[]});
  }});
  const visits=[];
  try{
    await started.promise;
    await requestMapData('district footprints',{endpoints:[regional,preferred,lastResort],preferLastSuccessful:false,
      fetchImpl:async url=>{
        visits.push(url);
        if(url===preferred){release.resolve();await occupying;return new Response(null,{status:404});}
        return Response.json({elements:[]});
      }});
    assert.deepEqual(visits,[preferred,regional]);
  }finally{release.resolve();await occupying;}
});
test('Unavailable or incomplete primary responses retry another provider',async()=>{
  for(const bad of [{ok:false,status:503},{ok:true,json:async()=>({remark:'runtime timeout',elements:[]})}]){
    let calls=0;
    const data=await requestMapData('query',{fetchImpl:async()=>++calls===1?bad:{ok:true,json:async()=>({elements:[{type:'way',id:42}]})}});
    assert.equal(calls,2);assert.equal(data.elements[0].id,42);
  }
});
test('Timed-out requests fall back; cancellation does not start another request',async()=>{
  let calls=0;
  const stalled=(_url,{signal})=>new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true}));
  await requestMapData('query',{timeoutMs:5,fetchImpl:(...args)=>++calls===1?stalled(...args):Promise.resolve({ok:true,json:async()=>({elements:[]})})});
  assert.equal(calls,2);
  const controller=new AbortController();controller.abort();calls=0;
  await assert.rejects(requestMapData('query',{signal:controller.signal,fetchImpl:async()=>{calls++;}}),{name:'AbortError'});
  assert.equal(calls,0);
});
test('Concurrent tiles never send more than one request to the same provider',async()=>{
  let active=0,peak=0;
  const fetchImpl=async()=>{active++;peak=Math.max(peak,active);await new Promise(resolve=>setTimeout(resolve,5));active--;return {ok:true,json:async()=>({elements:[]})};};
  await Promise.all([requestMapData('a',{endpoints:['https://one.concurrent.test'],preferLastSuccessful:false,fetchImpl}),requestMapData('b',{endpoints:['https://one.concurrent.test'],preferLastSuccessful:false,fetchImpl})]);
  assert.equal(peak,1);
});
test('Custom endpoint credentials never appear in provider errors or mirror progress', async()=>{
  const endpoint='https://private.test/secret-path?key=opaque-value';
  for (const fetchImpl of [async()=>{throw new TypeError('Cannot fetch '+endpoint);},
    async()=>{throw new Error('Connection interrupted while fetching '+endpoint);},
    async()=>({ok:true,json:async()=>({remark:'quota exceeded for '+endpoint})})]) {
    const messages=[];
    await assert.rejects(requestMapData('query',{endpoints:[endpoint],fetchImpl,progress:m=>messages.push(m)}),error=>{
      messages.push(error.message);return true;
    });
    assert.doesNotMatch(messages.join(' '),/secret-path|opaque-value/);
  }
});
test('Only validated responses supply their original bytes to the cache', async()=>{
  const valid='{"elements": [], "generator": "fixture"}';
  const saved=[];
  let attempts=0;
  await requestMapData('query',{endpoints:['https://a.cache.test','https://b.cache.test'],
    fetchImpl:async()=>new Response(++attempts===1?'{"remark":"timeout"}':valid),onBytes:b=>saved.push(b)});
  assert.deepEqual(saved.map(bytes=>new TextDecoder().decode(bytes)),[valid]);
});

test('A silent provider gives way early, while a responding mirror keeps its transfer time',async()=>{
  const urls=['https://silent.fixture','https://slow-body.fixture','https://unused.fixture'];
  const calls=[];
  const result=await requestMapData('query',{endpoints:urls,firstResponseMs:10,timeoutMs:250,
    fetchImpl:async(url,{signal})=>{
      calls.push(url);
      if(url===urls[0])return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
      await new Promise(resolve=>setTimeout(resolve,1));
      return {ok:true,json:async()=>{
        await new Promise(resolve=>setTimeout(resolve,25));
        assert.equal(signal.aborted,false);
        return {elements:[]};
      }};
    }});
  assert.deepEqual(calls,urls.slice(0,2));
  assert.deepEqual(result.elements,[]);
});

test('A core layer waiting for busy district mirrors uses the first one released',async()=>{
  const mirrors=['https://first.queue.test','https://second.queue.test'];
  const gates=mirrors.map(()=>Promise.withResolvers());
  const jobs=mirrors.map((endpoint,i)=>requestMapData('district',{endpoints:[endpoint],fetchImpl:async()=>{
    await gates[i].promise;return Response.json({elements:[]});
  }}));
  const visits=[],controller=new AbortController();
  const roads=requestMapData('roads',{endpoints:mirrors,signal:controller.signal,fetchImpl:async url=>{
    visits.push(url);return Response.json({elements:[]});
  }});
  try{
    gates[1].resolve();
    await jobs[1];
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(visits,[mirrors[1]]);
  }finally{
    controller.abort();gates[0].resolve();gates[1].resolve();
    await Promise.allSettled([...jobs,roads]);
  }
});

test('A cancelled queued request releases promptly and never starts a second fetch',async()=>{
  const endpoints=['https://busy-cancel.fixture'];
  let unblock, calls=0;
  const fetchImpl=async()=>{
    calls++;
    await new Promise(resolve=>{unblock=resolve;});
    return new Response('{"elements":[]}');
  };
  const first=requestMapData('areas',{endpoints,fetchImpl});
  await new Promise(resolve=>setImmediate(resolve));
  const controller=new AbortController();
  const second=requestMapData('rivers',{endpoints,fetchImpl,signal:controller.signal});
  controller.abort();
  try { await assert.rejects(second,{name:'AbortError'}); }
  finally { unblock();await first; }
  assert.equal(calls,1);
});

test('An upstream 502 pauses that mirror for the following stage and a healthy mirror still answers',async()=>{
  const endpoints=['https://bad-gateway.fixture','https://available-gateway.fixture'],calls=[];
  const options={endpoints,preferLastSuccessful:false,fetchImpl:async url=>{
    calls.push(url);
    return url===endpoints[0]?new Response(null,{status:502}):new Response('{"elements":[]}');
  }};
  await requestMapData('water',options);
  await requestMapData('green',options);
  assert.deepEqual(calls,[endpoints[0],endpoints[1],endpoints[1]]);
});

test('Priority detail retries a transient failure and reports a private-provider access denial safely',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const errors=[],messages=[],attempts=[];
  const url='https://keyed-access.fixture/opaque-key',mirror='https://retry-priority.fixture';
  const waiting=Promise.withResolvers();
  const job=requestMapData('building query',{
    endpoints:[url,mirror],retryTransient:true,onAccessDenied:host=>errors.push(host),
    progress:message=>{messages.push(message);if(message.startsWith('Waiting'))waiting.resolve();},
    fetchImpl:async endpoint=>{
      attempts.push(endpoint);
      if(endpoint===url)return new Response(null,{status:403});
      if(attempts.length===2)throw new TypeError('Connection interrupted');
      return new Response('{"elements":[]}');
    }
  });
  await waiting.promise;
  t.mock.timers.tick(1500);
  assert.deepEqual((await job).elements,[]);
  assert.deepEqual(attempts,[url,mirror,mirror]);
  assert.deepEqual(errors,['keyed-access.fixture']);
  assert.doesNotMatch(messages.join(' '),/opaque-key/);
});

test('HTML and malformed JSON never echo a private response or reach the cache',async()=>{
  for(const body of ['private-token gateway failure','null','{"elements":[null]}','{"elements":[{}]}','{"elements":[{"type":"way","id":"broken"}]}']){
    const endpoint='https://invalid-body.fixture';
    const log=[],saved=[];
    await assert.rejects(requestMapData('water',{endpoints:[endpoint],fetchImpl:async()=>new Response(body),
      progress:s=>log.push(s),onBytes:b=>saved.push(b)}),error=>{
      log.push(error.message);
      return /invalid-body\.fixture:.*(invalid|incomplete)/i.test(error.message);
    });
    assert.doesNotMatch(log.join(' '),/private-token/);assert.deepEqual(saved,[]);
  }
});

test('An invalid response that consumes the remaining bytes prevents a mirror download',async()=>{
  const body='not-json',calls=[];
  await assert.rejects(requestMapData('water',{budget:{bytes:0,maxBytes:body.length},
    endpoints:['https://budget-first.fixture','https://budget-second.fixture'],
    fetchImpl:async url=>{calls.push(url);return new Response(body);}
  }),/budget/);
  assert.deepEqual(calls,['https://budget-first.fixture']);
});

test('A layer deadline keeps its timeout reason while waiting for a mirror response',async()=>{
  const {mapFailure}=await import('../src/lib/data-budget.js');
  const controller=new AbortController();
  const started=Promise.withResolvers();
  const pending=requestMapData('query',{signal:controller.signal,endpoints:['https://timeout.fixture'],fetchImpl:(_url,{signal})=>{
    started.resolve();
    return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }});
  await started.promise;
  controller.abort(new DOMException('Layer timed out','TimeoutError'));
  await assert.rejects(pending,error=>error.name==='TimeoutError'&&mapFailure(error)==='timeout');
});

test('A silent mirror and a failed gateway do not turn one stalled geographic request into four',async()=>{
  const endpoints=['https://silent-split.fixture','https://gateway-split.fixture'];
  await assert.rejects(requestMapData('query',{endpoints,firstResponseMs:5,timeoutMs:25,
    fetchImpl:async(url,{signal})=>{
      if(url===endpoints[0])return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
      return new Response(null,{status:502});
    }}),error=>error.code==='timeout'&&error.splitRecommended===false);
  await assert.rejects(requestMapData('query',{endpoints:['https://query-split.fixture'],
    fetchImpl:async()=>Response.json({remark:'query timed out',elements:[]})}),
    error=>error.code==='timeout'&&error.splitRecommended===true);
});

test('Priority buildings wait through a long Retry-After and a second outage',async t=>{
  const now=1800000000000;
  t.mock.timers.enable({apis:['Date','setTimeout'],now});
  const waits=[Promise.withResolvers(),Promise.withResolvers()],calls=[];
  let next=0;
  const job=requestMapData('buildings',{endpoints:['https://long-retry.fixture'],retryTransient:true,retryDeadline:now+55000,
    progress:message=>{if(message.startsWith('Waiting'))waits[next++].resolve();},
    fetchImpl:async()=>{
      calls.push(Date.now());
      if(calls.length===1)return new Response(null,{status:429,headers:{'Retry-After':new Date(now+40000).toUTCString()}});
      if(calls.length===2)throw new TypeError('Disconnected');
      return Response.json({elements:[]});
    }});
  await waits[0].promise;
  t.mock.timers.tick(39999);
  assert.equal(calls.length,1);
  t.mock.timers.tick(21);
  await waits[1].promise;
  t.mock.timers.tick(3000);
  assert.deepEqual((await job).elements,[]);
  assert.deepEqual(calls,[now,now+40020,now+43020]);
});

test('A cooldown beyond the deadline finishes immediately and cancellation interrupts an eligible wait',async()=>{
  let calls=0;
  const opts={retryTransient:true,retryDeadline:Date.now()+60000,fetchImpl:async()=>{
    calls++;return new Response(null,{status:503,headers:{'Retry-After':'90'}});
  }};
  await assert.rejects(requestMapData('one',{...opts,endpoints:['https://busy-long.fixture']}),/503/);
  const wait=Promise.withResolvers(),controller=new AbortController();
  const job=requestMapData('two',{...opts,endpoints:['https://busy-cancel.fixture'],signal:controller.signal,
    progress:message=>{if(message.startsWith('Waiting'))wait.resolve();},fetchImpl:async()=>{calls++;throw new TypeError('Offline');}});
  await wait.promise;
  controller.abort();
  await assert.rejects(job,{name:'AbortError'});
  assert.equal(calls,2);
});

test('The absolute retry deadline covers in-flight transfers even without a parent signal',async()=>{
  let calls=0;
  await assert.rejects(requestMapData('one',{endpoints:['https://deadline.fixture'],retryTransient:true,retryDeadline:Date.now()+25,
    fetchImpl:async(_,{signal})=>{calls++;return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}
  }),{name:'TimeoutError'});
  assert.equal(calls,1);
});
