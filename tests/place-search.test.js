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

test('Place search explains throttling, malformed data, oversized replies and outages',async()=>{
  await assert.rejects(findPlaces('Berlin',signal,async()=>new Response(null,{status:429,headers:{'Retry-After':'75'}})),e=>e.retryMs===75000);
  await assert.rejects(search('x'.repeat(140000)),/could not be read/);
  await assert.rejects(findPlaces('Berlin',signal,async()=>new Response('{')),/could not be read/);
  await assert.rejects(findPlaces('Berlin',signal,async()=>new Response(null,{status:503})),/HTTP 503/);
});
