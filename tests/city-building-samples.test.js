import test from 'node:test';
import assert from 'node:assert/strict';
import {areaPlan} from '../src/lib/area-plan.js';
import {cityBuildingSections,sampleCityBuildings} from '../src/lib/city-building-samples.js';

const state={wMm:240,hMm:200,shape:'rect',renderBbox:{sw:{lat:52.336,lng:13.088},ne:{lat:52.678,lng:13.762}},
  mapFeatures:{buildings:{minArea:.25}}};
const options={state,perimeter:338,report:()=>{},accept:()=>{},signal:new AbortController().signal};
const boxes=query=>[...query.matchAll(/way\["building"\]\["building"!="no"\]\(([^)]+)\)/g)].map(m=>m[1]);

test('The Berlin plan covers its frame once and the first batch samples all four quarters',()=>{
  const sections=cityBuildingSections(state);
  assert.equal(sections.length,256);
  assert.equal(new Set(sections.map(s=>JSON.stringify(s))).size,256);
  const {sw,ne}=state.renderBbox;
  const quarter=s=>Number(s.sw.lat>=(sw.lat+ne.lat)/2)*2+Number(s.sw.lng>=(sw.lng+ne.lng)/2);
  assert.deepEqual(sections.slice(0,8).map(quarter).sort(),[0,0,1,1,2,2,3,3]);
  assert.ok(sections.every(s=>areaPlan(s).km2<8 && s.sw.lat>=sw.lat && s.ne.lng<=ne.lng));
  for(const shape of ['circle','hex']){
    const shaped=cityBuildingSections({...state,shape,hMm:240});
    assert.ok(shaped.length>100 && shaped.length<sections.length);
    assert.ok(!shaped.some(s=>s.sw.lat===sw.lat && s.sw.lng===sw.lng));
  }
});

test('Dense sections subdivide, quotas halt the survey, and retry visits only unfinished children',async()=>{
  let denseBox,firstChild,stop=false;
  const successes=new Set();
  const first=await sampleCityBuildings({...options,load:async query=>{
    const areas=boxes(query);
    denseBox??=areas[0];
    if(areas.includes(denseBox))throw Object.assign(Error('Provider response exceeds its size limit'),{code:'size'});
    if(stop)throw Object.assign(Error('HTTP 429 rate limit'),{code:'quota'});
    for(const area of areas){
      assert.ok(!successes.has(area));
      successes.add(area);
    }
    // The first quarter child has a smaller latitude span than an original grid cell.
    if(areas.length===1){
      const [s,,n]=areas[0].split(',').map(Number);
      if(n-s<.015){firstChild=areas[0];stop=true;}
    }
    return {elements:[]};
  }});
  assert.ok(firstChild);
  assert.equal(first.checked,255);
  assert.equal(first.pending.flat().length,3);
  assert.equal(first.limited,true);
  assert.match(first.reason,/429/);
  const visited=[];
  const resumed=await sampleCityBuildings({...options,previous:first,load:async query=>{
    visited.push(...boxes(query));return {elements:[]};
  }});
  assert.equal(resumed.checked,256);
  assert.equal(resumed.reason,null);
  assert.equal(visited.length,3);
  assert.ok(visited.every(area=>!successes.has(area)&&area!==denseBox));
});

test('Time limits preserve the last successful batch and a byte limit stops further requests',async()=>{
  const controller=new AbortController();
  let calls=0;
  const result=await sampleCityBuildings({...options,signal:controller.signal,load:async()=>{
    calls++;return {elements:[]};
  },accept:()=>controller.abort()});
  assert.equal(calls,1);
  assert.equal(result.checked,8);
  assert.equal(result.pending.flat().length,248);
  assert.match(result.reason,/time allowance/);
  let restarted=0;
  const limited=await sampleCityBuildings({...options,previous:result,load:async()=>{
    restarted++;
    throw Object.assign(Error('Shared map download budget reached'),{code:'size',splitRecommended:false});
  }});
  assert.equal(restarted,1);
  assert.equal(limited.checked,8);
  assert.deepEqual(limited.pending,result.pending);
});

test('A smaller cold batch samples all four quarters and a timeout keeps its checkpoints',async()=>{
  const visited=[];
  const result=await sampleCityBuildings({...options,firstBatchSize:4,load:async query=>{
    visited.push(boxes(query));
    if(visited.length>1)throw new DOMException('signal timed out','TimeoutError');
    return {elements:[]};
  }});
  assert.equal(visited[0].length,4);
  const {sw,ne}=state.renderBbox;
  assert.equal(new Set(visited[0].map(box=>{
    const [south,west]=box.split(',').map(Number);
    return Number(south>=(sw.lat+ne.lat)/2)*2+Number(west>=(sw.lng+ne.lng)/2);
  })).size,4);
  assert.equal(result.checked,4);
  assert.equal(result.pending.flat().length,252);
  assert.match(result.reason,/OpenStreetMap.*building batch.*time allowance/);
});
