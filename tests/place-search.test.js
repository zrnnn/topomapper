import test from 'node:test';
import assert from 'node:assert/strict';
import {findPlaces} from '../src/lib/place-search.js';

const signal=new AbortController().signal;
const place={lon:'13.4',lat:'52.5',display_name:'Berlin, Germany',boundingbox:['52','53','13','14']};
const search=body=>findPlaces('Berlin',signal,async()=>Response.json(body));

test('Place search accepts usable coordinates, bounds and labels, caps the results and ignores unrelated fields',async()=>{
  const results=await search([
    {...place,lat:' '},{...place,lon:181},{...place,lat:-90},{...place,lon:true},
    {...place,boundingbox:['0','1','13','14']},...Array(7).fill(place)
  ]);
  assert.equal(results.length,5);
  assert.deepEqual(results[0],{label:'Berlin, Germany',center:[13.4,52.5],bounds:null});
  assert.deepEqual(results[1].bounds,[[13,52],[14,53]]);
  assert.deepEqual(await search([]),[]);
  await assert.rejects(search([{...place,lat:null}]),/No usable map coordinates/);
});

// A Nominatim rate limit pauses it for the whole module, so tests that
// trigger one come last and move the clock past the earlier pauses.
test('Place search explains throttling, malformed data, oversized replies and outages',async()=>{
  await assert.rejects(search('x'.repeat(140000)),/could not be read/);
  await assert.rejects(findPlaces('Berlin',signal,async()=>new Response('{')),/could not be read/);
  await assert.rejects(findPlaces('Berlin',signal,async()=>new Response(null,{status:503})),/HTTP 503/);
  await assert.rejects(findPlaces('Berlin',signal,async()=>new Response(null,{status:429,headers:{'Retry-After':'75'}})),e=>e.retryMs===75000);
});

const photon=features=>Response.json({type:'FeatureCollection',features});
const berlin={type:'Feature',geometry:{type:'Point',coordinates:[13.38886,52.51704]},properties:{name:'Berlin',country:'Germany'}};
const byHost=(nominatim,fallback,hosts=[])=>async url=>{hosts.push(url.hostname);return url.hostname.startsWith('nominatim')?nominatim():fallback();};

test('A Nominatim rate limit is honoured while Photon answers and reported when Photon fails too',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()+3600e3});
  const hosts=[];
  const throttled=()=>new Response(null,{status:429,headers:{'Retry-After':'300'}});
  for(let i=0;i<3;i++)assert.equal((await findPlaces('q'+i,signal,byHost(throttled,()=>photon([berlin]),hosts)))[0].label,'Berlin, Germany');
  assert.equal(hosts.filter(host=>host.startsWith('nominatim')).length,1,'No Nominatim request during its Retry-After pause');
  t.mock.timers.tick(100000);
  await assert.rejects(findPlaces('q',signal,byHost(throttled,()=>new Response(null,{status:503}),hosts)),
    e=>/request limit/.test(e.message)&&e.retryMs===200000);
  t.mock.timers.tick(200001);
  hosts.length=0;
  await findPlaces('q',signal,byHost(()=>Response.json([place]),()=>photon([]),hosts));
  assert.deepEqual(hosts,['nominatim.openstreetmap.org'],'Nominatim is used again after the pause');
});

test('Photon results name address points and skip null features or properties',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()+7200e3});
  const house={type:'Feature',geometry:{type:'Point',coordinates:[13.3989,52.5176]},properties:{housenumber:'1',street:'Unter den Linden',city:'Berlin',country:'Germany'}};
  const results=await findPlaces('x',signal,byHost(()=>new Response(null,{status:503}),
    ()=>photon([null,{type:'Feature',geometry:{type:'Point',coordinates:[1,2]},properties:null},house,berlin])));
  assert.deepEqual(results.map(r=>r.label),['Unter den Linden 1, Berlin, Germany','Berlin, Germany']);
});
