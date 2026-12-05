import test from 'node:test';
import assert from 'node:assert/strict';
import init from 'manifold-3d';
import {readBounded,mapFailure,MiB} from '../src/lib/data-budget.js';
import {vectorTilePlan} from '../src/lib/city-tiles.js';
import {loadMapLayers} from '../src/lib/map-pipeline.js';
import {emptyMapData} from '../src/lib/map-parser.js';
import {buildQuickModel} from '../src/lib/quick-model.js';
import {defaultModel} from '../src/lib/model.js';
import {exportModel} from '../src/lib/model-export.js';
import {countMapPoints} from '../src/lib/map-lod.js';

test('Oversized streams are cancelled before parsing, and aggregate bytes include failed responses',async()=>{
  let cancelled=false;
  const response=new Response(new ReadableStream({pull(c){c.enqueue(new Uint8Array(100));},cancel(){cancelled=true;}}));
  const budget={bytes:0,maxBytes:1000};
  await assert.rejects(readBounded(response,{maxBytes:150,budget}),/data budget/);
  assert.equal(cancelled,true);assert.equal(budget.bytes,200);
  assert.equal(mapFailure(new Error('HTTP 429')), 'quota');
  assert.equal(mapFailure(new Error('offline')), 'unavailable');
});
test('City requests remain bounded from city to continental extents and grow in detail for small selections',()=>{
  const bounds=span=>({sw:{lat:40,lng:0},ne:{lat:40+span,lng:span}});
  const small=vectorTilePlan(bounds(.1)),large=vectorTilePlan(bounds(20));
  assert.ok(small.z>large.z);
  for(const span of [.01,.1,1,10,40])assert.ok(vectorTilePlan(bounds(span)).tiles.length<=16);
});
const state={wMm:200,hMm:140,shape:'rect',renderBbox:{sw:{lat:47,lng:11},ne:{lat:47.1,lng:11.1}},terrainData:{cols:2,rows:2,h:new Float32Array([0,10,0,10]),delta:10},cityOverview:false,includeBuildings:false,includeMinorRoads:false,mapFeatures:{buildings:{minArea:.5}},outputMode:'2d'};
test('Stage failures preserve earlier bounded data; a retry reuses completed geographic stages',async()=>{
  const calls=[];
  const request=async query=>{
    calls.push(query);
    if(query.includes('"waterway"~"river|stream|canal"'))throw new Error('HTTP 429 rate limit exceeded');
    return {elements:[]};
  };
  const options={request,endpoints:['https://cache-test.invalid'],cityLoader:async()=>{throw Error('Vector provider offline');}};
  const a=await loadMapLayers(state,options);
  assert.deepEqual(a.status.completed,['water','green','labels','roads']);assert.match(a.status.error,/429/);
  calls.length=0;
  const b=await loadMapLayers({...state,wMm:250},options);
  assert.equal(calls.length,1);assert.deepEqual(b.status.completed,['water','green','labels','roads']);
});
test('An oversized later layer never escapes into the published map',async()=>{
  const city=emptyMapData();
  city.waterAreas=[{polygons:[[[[0,0],[20,0],[20,20],[0,20],[0,0]]]]}];
  city.roadLines=Array.from({length:46000},()=>({points:[[0,0],[1,1]],scale:1}));
  const snapshots=[];
  const result=await loadMapLayers({...state,cityOverview:true},{cityLoader:async()=>({data:city,tiles:4,source:'fixture'}),progress:p=>{if(p.snapshot)snapshots.push(p.snapshot);}});
  assert.match(result.status.error,/budget/);
  assert.equal(result.data.waterAreas.length,1);assert.equal(result.data.roadLines.length,0);
  for(const snapshot of snapshots)assert.ok(countMapPoints(snapshot.data)<=90000);
  const model=await loadMapLayers({...state,outputMode:'3d',cityOverview:true},{cityLoader:async()=>({data:city,tiles:4,source:'fixture'})});
  assert.equal(model.data.waterAreas.length,1);
  assert.equal(countMapPoints({roadLines:model.data.roadLines}),35000);
  assert.ok(model.status.completed.includes('roads'));
});
test('Quick 3D previews retain dimensions and relief but cannot be exported as printable solids',async()=>{
  const settings={...defaultModel(),buildings:false,roads:false,water:false};
  const engine=await init();engine.setup();
  const result=buildQuickModel(engine,{...state,osmData:emptyMapData()},settings);
  assert.equal(result.previewOnly,true);assert.equal(result.width,settings.width);
  assert.ok(result.mesh.t.length>0);assert.ok(result.reliefHeight>0);
  await assert.rejects(exportModel(result,'stl'),/Prepare the printable model/);
});

test('Persistent cache requests use only the digest of a custom provider query',async()=>{
  const saved=[];
  const previous={caches:globalThis.caches,location:globalThis.location};
  try {
    globalThis.location={origin:'https://topomapper.invalid'};
    globalThis.caches={open:async()=>({put:async url=>saved.push(url),keys:async()=>[]})};
    const {cacheBytes}=await import('../src/lib/data-cache.js');
    await cacheBytes('osm-v2:https://provider.invalid/private?token=fixture',new Uint8Array([1,2]));
    assert.match(saved[0],/^https:\/\/topomapper\.invalid\/__topomapper_cache__\/[0-9a-f]{64}$/);
  } finally {
    for(const [key,value] of Object.entries(previous)){
      if(value===undefined)delete globalThis[key];else globalThis[key]=value;
    }
  }
});

test('Two detail stages overlap but publish in priority order; buildings start last',async()=>{
  const stages=['water','green','labels','rivers','roads','buildings'];
  const pending=new Map(),started=[],published=[];
  const frame={...state,includeBuildings:true,rawMapDetail:true,renderBbox:{sw:{lat:47,lng:11},ne:{lat:47.02,lng:11.02}}};
  const run=loadMapLayers(frame,{endpoints:['https://concurrency.fixture'],
    request:async query=>{
      const stage=query.includes('["building"]')?'buildings':query.includes('["highway"')?'roads':query.includes('way["waterway"~')?'rivers':query.includes('forest')?'green':query.includes('node[')?'labels':'water';
      started.push(stage);
      return new Promise(resolve=>pending.set(stage,()=>resolve({elements:[]})));
    },progress:update=>{if(update.snapshot)published.push(update.snapshot.status.completed.at(-1));}});
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  await tick();assert.deepEqual(started,stages.slice(0,2));
  pending.get('green')();await tick();assert.deepEqual(published,[]);
  pending.get('water')();await tick();assert.deepEqual(started,stages.slice(0,4));
  pending.get('labels')();pending.get('rivers')();await tick();assert.deepEqual(started,stages);
  pending.get('buildings')();pending.get('roads')();
  await run;assert.deepEqual(published,stages);
});

test('Neighborhood layers share one query and preserve ordered output on cache hits',async()=>{
  const small={...state,renderBbox:{sw:{lat:47,lng:11},ne:{lat:47.002,lng:11.002}},includeBuildings:true,rawMapDetail:true};
  const queries=[],options={endpoints:['https://neighborhood.fixture'],request:async q=>{queries.push(q);return {elements:[]};}};
  for(let i=0;i<2;i++){
    const result=await loadMapLayers(small,options);
    assert.deepEqual(result.status.completed,['areas','rivers','roads','buildings']);
    assert.equal(result.status.error,null);
  }
  assert.equal(queries.length,1);
  for(const tag of ['natural','waterway','highway','building'])assert.ok(queries[0].includes('["'+tag+'"'));
});

test('A rejected neighborhood batch falls back to layers and retries only missing stages',async()=>{
  let calls=0;
  const small={...state,renderBbox:{sw:{lat:47,lng:11},ne:{lat:47.002,lng:11.002}},rawMapDetail:true};
  const options={endpoints:['https://neighborhood-retry.fixture'],request:async q=>{
    calls++;if(q.includes('["highway"'))throw new Error('HTTP 429 quota exceeded');return {elements:[]};
  }};
  const first=await loadMapLayers(small,options);
  assert.deepEqual(first.status.completed,['water','green','labels','rivers']);assert.match(first.status.error,/429/);
  assert.equal(calls,6);
  await loadMapLayers(small,options);assert.equal(calls,7);
});

test('Automatic native tiles provide every selected layer without a separate building request',async()=>{
  const small={...state,renderBbox:{sw:{lat:47,lng:11},ne:{lat:47.002,lng:11.002}},includeBuildings:true};
  const building={id:'b',name:'Building',height:{metres:10,estimated:true,source:'tile'},polygons:[[[[0,0],[4,0],[4,4],[0,4],[0,0]]]]};
  const calls=[];
  const result=await loadMapLayers(small,{cityLoader:async(_state,options)=>{
    calls.push(options.neighborhood);
    return {data:{...emptyMapData(),buildings:[building]},tiles:1,source:'OpenFreeMap'};
  },request:async()=>{throw Error('Unexpected Overpass request');}});
  assert.deepEqual(calls,[true]);assert.equal(result.status.error,null);
  assert.equal(result.data.buildings[0].height.metres,10);assert.equal(result.status.tiles,1);
});

test('A sub-city frame that exceeds 16 native tiles still gets its geographic layers from overview tiles',async()=>{
  const frame={...state,renderBbox:{sw:{lat:47,lng:11},ne:{lat:47.002,lng:11.42}}};
  assert.ok(vectorTilePlan(frame.renderBbox,{maxZoom:14,native:true}).z<14);
  const updates=[];
  const result=await loadMapLayers(frame,{
    progress:update=>updates.push(update),
    cityLoader:async(_state,options)=>{
      assert.equal(options.neighborhood,false);
      options.onTileProgress({done:2,total:4,batchDone:2,batchTotal:4,batchElapsedMs:6000});
      options.progress('2 of 4 overview tiles loaded');
      return {data:emptyMapData(),tiles:2,source:'tile fixture'};
    },
    request:async()=>{assert.fail('This selection needs no Overpass requests');}
  });
  assert.deepEqual(result.status.completed,['areas','rivers','roads']);
  assert.equal(result.status.error,null);
  assert.equal(result.status.source,'tile fixture');
  const halfway=updates.find(update=>update.detail==='2 of 4 overview tiles loaded');
  assert.ok(halfway.fraction>.3&&halfway.fraction<.5,'One batch makes progress on every layer it supplies');
  assert.equal(halfway.etaSeconds,6);
  assert.equal(updates.at(-1).title,'Finalizing map layers');
});

test('An oversized native batch keeps base overlays and requests only the remaining detail from Overpass',async()=>{
  const frame={...state,includeBuildings:true,includeMinorRoads:true,
    renderBbox:{sw:{lat:48,lng:12},ne:{lat:48.003,lng:12.003}}};
  const modes=[],queries=[];
  const result=await loadMapLayers(frame,{cityLoader:async(s,{neighborhood})=>{
    modes.push(neighborhood);
    if(neighborhood)throw Object.assign(new Error('geometry limit'),{code:'size'});
    assert.equal(s.loadLayers.buildings,false);
    assert.equal(s.loadLayers.roads,true);
    assert.equal(s.loadLayers.minorRoads,false);
    return {data:emptyMapData(),tiles:2,source:'tile fixture'};
  },request:async query=>{queries.push(query);return {elements:[]};}});
  assert.deepEqual(modes,[true,false]);
  assert.equal(queries.length,2);
  assert.ok(queries.some(q=>q.includes('["building"]')));
  assert.ok(queries.some(q=>q.includes('residential')));
  assert.equal(result.status.error,null);
  assert.match(result.status.source,/tile fixture.*Overpass/);
});

test('Tile outage followed by complete Overpass recovery clears the missing-layer warning',async()=>{
  const result=await loadMapLayers({...state,cityOverview:true},{cityLoader:async()=>{throw Error('HTTP 502');},
    request:async()=>({elements:[]})});
  assert.equal(result.status.error,null);
  assert.equal(result.status.source,'OpenStreetMap / Overpass');
  assert.deepEqual(result.status.completed,['water','green','labels','rivers','roads']);
});

test('A city overview tries one bounded request before subdividing only a size-limited response',async()=>{
  const frame={...state,cityOverview:true,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}},
    loadLayers:{water:true,green:false,labels:false,rivers:false,roads:false,buildings:false}};
  const cases=[
    ['healthy',null,1],['oversized',Object.assign(new Error('Response too large'),{code:'size'}),5],
    ['gateway',new Error('HTTP 503'),1]
  ];
  for(const [name,error,count] of cases){
    const queries=[];
    const result=await loadMapLayers(frame,{
      endpoints:[`https://${name}-overview.fixture`],
      cityLoader:async()=>{throw Error('Tile metadata unavailable');},
      request:async(query,{maxBytes})=>{
        assert.match(query,/\[timeout:15\]/);
        assert.equal(maxBytes,2*1024*1024);
        queries.push(query);
        if(queries.length===1&&error)throw error;
        return {elements:[]};
      }
    });
    assert.equal(queries.length,count,name);
    assert.equal(new Set(queries).size,count,name);
    if(name==='gateway')assert.match(result.status.error,/503/);
    else assert.deepEqual(result.status.completed,['water']);
  }
});

test('Timeout and gateway failures on water keep green geometry and place names; retry fetches only water',async()=>{
  const frame={...state,loadLayers:{water:true,green:true,labels:true,rivers:false,roads:false,buildings:false}};
  const queries=[];
  const options={endpoints:['https://layer-retry.fixture'],cityLoader:async()=>{throw Error('Vector provider offline');},request:async q=>{
    queries.push(q);
    if(q.includes('coastline') && queries.length===1)throw Error('provider: request timed out · mirror: HTTP 502 · last: HTTP 504');
    if(q.includes('node['))return {elements:[{type:'node',id:1,lat:47.04,lon:11.01,tags:{place:'town',name:'Town'}}]};
    const geometry=[[47.01,11.01],[47.02,11.01],[47.02,11.02],[47.01,11.01]].map(([lat,lon])=>({lat,lon}));
    return {elements:[{type:'way',id:2,geometry,tags:q.includes('forest')?{landuse:'forest'}:{natural:'water'}}]};
  }};
  const first=await loadMapLayers(frame,options);
  assert.deepEqual(first.status.completed,['green','labels']);
  assert.match(first.status.error,/water areas: .*timed out.*502.*504/);
  assert.equal(first.data.greenAreas.length,1);assert.equal(first.data.labels[0].name,'Town');
  queries.length=0;
  // Allow water to succeed on the second generation.
  const retry=await loadMapLayers(frame,{...options,request:async q=>{
    queries.push(q);return {elements:[]};
  }});
  assert.equal(queries.length,1);assert.match(queries[0],/coastline/);
  assert.equal(retry.status.error,null);assert.equal(retry.data.greenAreas.length,1);
});

test('A dense neighborhood splits immediately after an oversized response without repeating the whole query',async()=>{
  const frame={...state,rawMapDetail:true,loadLayers:{water:true,green:false,labels:false,rivers:false,roads:false,buildings:false},
    renderBbox:{sw:{lat:47,lng:11},ne:{lat:47.001,lng:11.001}}};
  const queries=[];
  const result=await loadMapLayers(frame,{endpoints:['https://small-size.fixture'],request:async query=>{
    queries.push(query);
    if(query===queries[0])throw Object.assign(new Error('Oversized response'),{code:'size'});
    return {elements:[]};
  }});
  assert.equal(result.status.error,null);
  assert.deepEqual(result.status.completed,['water']);
  assert.equal(new Set(queries).size,5);assert.equal(queries.length,5);
});

test('Filling the core vector budget leaves both footprint tiles and original buildings available',async()=>{
  const calls=[];
  const result=await loadMapLayers({...state,cityOverview:true,includeBuildings:true},{
    cityLoader:async(_s,{budget})=>{
      budget.bytes=budget.maxBytes;
      return {data:emptyMapData(),tiles:2,source:'cached overview'};
    },request:async q=>{calls.push(q);return {elements:[]};}
  });
  assert.deepEqual(result.status.completed,['areas','rivers','roads','buildings']);
  assert.equal(result.status.error,null);assert.equal(calls.length,1);
  assert.match(calls[0],/wikidata/);
});

test('Dense building surveys leave enough allowance for original footprints and focused references',async()=>{
  const frame={...state,outputMode:'3d',cityOverview:true,
    renderBbox:{sw:{lat:52.39,lng:13.12},ne:{lat:52.64,lng:13.70}},
    loadLayers:{buildings:true,roads:false,water:false,green:false,rivers:false,labels:false}};
  const roof=(id,x,source)=>({id,detailSource:source,footprint:4,
    polygons:[[[[x,20],[x+2,20],[x+2,22],[x,22],[x,20]]]]});
  const districtBuilding={id:1,type:'way',tags:{building:'yes',height:'24'},
    geometry:[[52.51,13.43],[52.51,13.436],[52.514,13.436],[52.514,13.43],[52.51,13.43]].map(([lat,lon])=>({lat,lon}))};
  for(const initialCity of [true,false]){
    const footprint=roof('way/2',70,'osm');
    let directBytes=0,inventoryBytes=0,verified=false;
    const result=await loadMapLayers(frame,{initialCity,buildingInventory:true,
      endpoints:[`https://${initialCity?'first-map':'continued-map'}.fixture`],
      deadline:Date.now()+65000,
      cityLoader:async()=>({data:{...emptyMapData(),buildings:[roof('vector-roof',30,'vector')]},tiles:1,source:'Vector fixture'}),
      request:async(query,{budget})=>{
        if(query==='focused reference'){
          verified=true;assert.ok(budget.maxBytes>=MiB);
          budget.bytes+=MiB;
          return {elements:[]};
        }
        if(query.startsWith('[out:csv')){
          const bytes=Math.min(MiB,budget.maxBytes-budget.bytes);
          inventoryBytes+=bytes;budget.bytes+=bytes;
          return {cells:[],observed:0};
        }
        if(query.includes('->.highrises'))return {elements:[]};
        // District responses arrive quickly and can use everything allocated
        // to them before the vector tiles expose focused building references.
        const bytes=budget.maxBytes-budget.bytes;
        directBytes+=bytes;budget.bytes+=bytes;
        return {elements:[districtBuilding]};
      },
      exactBuildingLoader:async(_state,_buildings,{lookup})=>{
        await lookup('focused reference',undefined,()=>{},{});
        return {footprints:[footprint]};
      }
    });
    assert.equal(verified,true);
    assert.ok(inventoryBytes>0);
    assert.ok(directBytes>=6*MiB);
    assert.ok(result.status.buildingInventory.done.length>0);
    assert.ok(result.data.buildings.some(b=>b.id==='vector-roof'));
    assert.ok(result.data.buildings.some(b=>b.id==='way/1'&&b.height.metres===24));
    assert.ok(result.data.buildings.some(b=>b.id===footprint.id));
    assert.ok(result.status.bytes<=(initialCity?12:48)*MiB);
  }
});

test('A city survey resumes unfinished sections using allowance left after reference checks',async()=>{
  const frame={...state,outputMode:'3d',cityOverview:true,
    renderBbox:{sw:{lat:52.39,lng:13.12},ne:{lat:52.64,lng:13.70}},
    loadLayers:{buildings:true,roads:false,water:false,green:false,rivers:false,labels:false}};
  const roof={id:'vector',detailSource:'vector',footprint:4,polygons:[[[[30,20],[32,20],[32,22],[30,22],[30,20]]]]};
  const completed=new Set();
  let verified=false,borrowed=false;
  const result=await loadMapLayers(frame,{initialCity:true,buildingInventory:true,
    endpoints:['https://spare-survey.fixture'],deadline:Date.now()+65000,
    cityLoader:async()=>({data:{...emptyMapData(),buildings:[roof]},source:'Vector fixture'}),
    exactBuildingLoader:async()=>{verified=true;return {footprints:[]};},
    request:async(query,{budget})=>{
      if(!query.startsWith('[out:csv'))return {elements:[]};
      assert.equal(completed.has(query),false);
      if(completed.size>=3){assert.equal(verified,true);borrowed=true;}
      budget.bytes+=MiB;
      completed.add(query);
      return {cells:[],observed:0};
    }
  });
  assert.equal(borrowed,true);
  assert.equal(result.status.buildingInventory.done.length,completed.size);
  assert.equal(result.status.buildingInventory.pending.length,0);
  assert.equal(result.status.bytes,completed.size*MiB);
  assert.ok(result.status.bytes<=12*MiB);
  assert.ok(result.data.buildings.some(b=>b.id===roof.id));
});

test('A full tile allowance leaves room to load selected streets directly',async()=>{
  const frame={...state,renderBbox:{sw:{lat:47,lng:11},ne:{lat:47.002,lng:11.002}},
    loadLayers:{roads:true,minorRoads:true,water:true,green:false,rivers:false,labels:false,buildings:false}};
  const calls=[];
  const result=await loadMapLayers(frame,{
    cityLoader:async(_state,{budget})=>{
      budget.bytes=budget.maxBytes;
      throw Object.assign(new Error('Tile download budget reached'),{code:'size'});
    },
    request:async(query,{budget})=>{
      calls.push(query);
      assert.equal(budget.bytes,0);
      return {elements:[{type:'way',id:1,tags:{highway:'residential'},
        geometry:[{lat:47.001,lon:11},{lat:47.001,lon:11.002}]}]};
    }
  });
  assert.equal(calls.length,1);
  assert.match(calls[0],/residential/);
  assert.deepEqual(result.status.completed,['roads']);
  assert.equal(result.data.roadLines.length,1);
  assert.match(result.status.error,/water areas: Map download budget reached/);
});

test('An interrupted road never connects across missing coordinates; other features remain usable',async()=>{
  const point=i=>({lat:47.02,lon:11+i*.01});
  const elements=[
    {type:'relation',id:1,tags:{highway:'primary'},members:[null,{geometry:[point(0),point(1),null,point(3),point(4)]}]},
    {type:'way',id:2,tags:{building:'yes'},geometry:[point(0),null,point(1)]},
    {type:'way',id:3,tags:{building:'yes'},geometry:[point(0),point(1),{lat:47.03,lon:11.02},point(0)]},
    {type:'node',id:4,tags:{place:'town',name:'Missing coordinates'}}
  ];
  const result=await loadMapLayers({...state,includeBuildings:true,rawMapDetail:true},
    {endpoints:['https://gaps.fixture'],request:async()=>({elements})});
  assert.equal(result.status.error,null);assert.equal(result.data.labels.length,0);
  assert.equal(result.data.buildings.length,1);
  assert.deepEqual(result.data.roadLines.map(road=>road.points.length),[2,2]);
  assert.ok(result.data.roadLines[1].points[0][0]>result.data.roadLines[0].points[1][0]);
});

test('A valid empty response replaces a damaged cached query and can be reused offline',async()=>{
  const {cacheBytes}=await import('../src/lib/data-cache.js');
  const {buildOverpassQuery}=await import('../src/lib/map-parser.js');
  const frame={...state,rawMapDetail:true,loadLayers:{water:false,green:false,labels:true,rivers:false,roads:false,buildings:false}};
  const endpoints=['https://cache-repair.fixture'];
  const query=buildOverpassQuery(frame,'47,11,47.1,11.1',0,'labels');
  const key='osm-v2:'+JSON.stringify(endpoints)+':'+query;
  for(const bad of ['not JSON','{"elements":[null]}','{"remark":"timeout","elements":[]}']){
    await cacheBytes(key,new TextEncoder().encode(bad));
    let calls=0;
    for(let i=0;i<2;i++){
      const result=await loadMapLayers(frame,{endpoints,request:async()=>{calls++;return {elements:[]};}});
      assert.equal(result.status.error,null);assert.deepEqual(result.status.completed,['labels']);
    }
    assert.equal(calls,1);
  }
});

test('Metropolitan building continuation preserves first batch and marks completion only on the last batch',async()=>{
  const area={...state,cityOverview:true,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}},
    loadLayers:{water:false,green:false,labels:false,rivers:false,roads:false,buildings:true}};
  const coverage={start:0,done:32,total:70,zoom:13,template:'fixture',source:'fixture'};
  const footprint=id=>({id,footprint:4,polygons:[[[[0,0],[2,0],[2,2],[0,2],[0,0]]]]});
  const cityLoader=async(_s,options)=>{
    assert.ok(options.cityBuildings);
    const second=!!options.continuation;
    if(second)assert.deepEqual(options.continuation,coverage);
    return {source:'fixture',data:{buildings:[footprint(second?'b':'a')]},tiles:second?38:32,
      coverage:second?{...coverage,start:32,done:70}:coverage};
  };
  const options={cityLoader,request:async()=>{throw Error('unexpected query');}};
  const snapshots=[];
  const next=await loadMapLayers(area,{...options,progress:p=>{if(p.snapshot)snapshots.push(p.snapshot);}});
  assert.equal(snapshots[0].status.buildingCoverage.done,32);
  assert.deepEqual(snapshots[0].status.completed,[]);
  assert.deepEqual(next.data.buildings.map(b=>b.id),['a','b']);
  assert.deepEqual(next.status.completed,['buildings']);assert.equal(next.status.error,null);
  assert.equal(next.status.buildingCoverage,null);assert.equal(next.status.tiles,70);
  const failed=await loadMapLayers(area,{...options,cityLoader:(s,p)=>{
    if(p.continuation)throw Error('HTTP 429');
    return cityLoader(s,p);
  }});
  assert.match(failed.status.error,/429.*32\/70/);
  assert.deepEqual(failed.data.buildings.map(b=>b.id),['a']);
  const resumed=await loadMapLayers(area,{...options,previous:failed});
  assert.equal(resumed.status.error,null);assert.equal(resumed.data.buildings.length,2);
});

test('Long roads and rivers are clipped to the frame before simplification and budgeting',async()=>{
  const {parseMapStage}=await import('../src/lib/map-parser.js');
  const geometry=Array.from({length:201},(_,i)=>({lat:47.05,lon:10.05+i*.01}));
  const road={type:'way',id:1,tags:{highway:'primary'},geometry};
  const river={type:'way',id:2,tags:{waterway:'river'},geometry};
  const roads=parseMapStage([road],state,'roads').roadLines;
  const rivers=parseMapStage([river],state,'rivers').waterLines;
  assert.equal(roads.length,1);assert.equal(rivers.length,1);
  assert.equal(roads[0].roadClass,'primary');
  assert.equal(rivers[0].waterway,'river');
  for(const line of [roads[0].points,rivers[0].points]){
    assert.ok(line.length<20);assert.ok(Math.abs(line[0][0])<1e-8);
    assert.ok(Math.abs(line.at(-1)[0]-state.wMm)<1e-8);
  }
});

test('Dense buildings fit the remaining point budget without simplifying completed roads',async()=>{
  const area={...state,wMm:50,hMm:50,loadLayers:{water:false,green:false,labels:false,rivers:false,roads:true,buildings:true}};
  const road={roadClass:'primary',points:Array.from({length:13000},(_,i)=>[i*50/12999,25+(i%2)*.35])};
  const ring=[[1,1],[3,1],[3,3],[1,3],[1,1]];
  const buildings=Array.from({length:2500},(_,i)=>({id:String(i),polygons:[[ring]]}));
  const previous={data:{...emptyMapData(),roadLines:[road]},status:{completed:['roads'],source:'fixture'}};
  const result=await loadMapLayers(area,{previous,cityLoader:async()=>({data:{buildings},source:'fixture',tiles:1})});
  assert.deepEqual(result.status.completed,['roads','buildings']);
  assert.deepEqual(result.data.roadLines,[road]);
  assert.ok(result.data.buildings.length>0 && result.data.buildings.length<buildings.length);
  assert.equal(countMapPoints(result.data),result.status.pointStats.points);
  assert.match(result.status.error,/footprint|buildings omitted/);
});

test('Retrying a missing water layer from vector tiles preserves completed parks and labels',async()=>{
  const park={id:'park',polygons:[[[[2,2],[8,2],[8,8],[2,8],[2,2]]]]};
  const label={name:'Saved town',lat:47.05,lon:11.05,place:'town'};
  const previous={data:{...emptyMapData(),greenAreas:[park],labels:[label]},
    status:{completed:['green','labels'],source:'OpenStreetMap / Overpass'}};
  const result=await loadMapLayers({...state,loadLayers:{water:true,green:true,labels:true,buildings:false,rivers:false,roads:false}},{
    previous,cityLoader:async()=>({data:{...emptyMapData(),waterAreas:[{...park,id:'lake'}]},source:'Vector fixture',tiles:1})
  });
  assert.deepEqual(result.data.greenAreas,[park]);
  assert.deepEqual(result.data.labels,[label]);
  assert.equal(result.data.waterAreas[0].id,'lake');
});

test('An overlay retry fetches just the missing tiles and joins water across the recovered edge',async()=>{
  const coverage={signature:'overlay-fixture',next:2,done:1,total:2,start:0,missing:[1]};
  const frame={...state,includeBuildings:false,loadLayers:{water:true,green:false,labels:false,rivers:false,roads:false,buildings:false}};
  const rect=(left,right)=>({polygons:[[[[left,5],[right,5],[right,25],[left,25],[left,5]]]]});
  const first=await loadMapLayers(frame,{cityLoader:async()=>({coverage,data:{...emptyMapData(),waterAreas:[rect(0,20)]},tiles:1,source:'Tile fixture'})});
  assert.match(first.status.error,/1\/2/);
  const recovered=await loadMapLayers(frame,{previous:first,cityLoader:async(_s,options)=>{
    assert.deepEqual(options.continuation,coverage);
    return {coverage:{...coverage,start:1,done:2,missing:[]},data:{...emptyMapData(),waterAreas:[rect(20,40)]},tiles:1,source:'Tile fixture'};
  },request:async()=>{throw Error('Unexpected raw fallback');}});
  assert.equal(recovered.status.error,null);
  assert.equal(recovered.data.waterAreas.length,1);
  const xs=recovered.data.waterAreas[0].polygons[0][0].map(([x])=>x);
  assert.equal(Math.min(...xs),0);
  assert.equal(Math.max(...xs),40);
});

test('Reading a nearly expired disk tile does not give it another day in memory',async t=>{
  const ttl=86400000,saved=Date.now()-ttl+400;
  const clock=t.mock.method(Date,'now',()=>saved+ttl-100);
  const originalCaches=globalThis.caches,originalLocation=globalThis.location;
  try{
    globalThis.location={origin:'https://cache-clock.fixture'};
    globalThis.caches={open:async()=>({match:async()=>new Response(new Uint8Array([5]),{headers:{'x-saved-at':String(saved)}})})};
    const {cachedBytes}=await import('../src/lib/data-cache.js');
    assert.deepEqual(await cachedBytes('expiry-fixture'),new Uint8Array([5]));
    clock.mock.mockImplementation(()=>saved+ttl+1);
    assert.equal(await cachedBytes('expiry-fixture'),null);
  }finally{
    if(originalCaches===undefined)delete globalThis.caches;else globalThis.caches=originalCaches;
    if(originalLocation===undefined)delete globalThis.location;else globalThis.location=originalLocation;
  }
});

test('A damaged cache entry with an impossible timestamp, size or truncated body cannot become a warm hit',async()=>{
  const {cachedBytes}=await import('../src/lib/data-cache.js');
  const now=Date.now(),originalCaches=globalThis.caches,originalLocation=globalThis.location;
  try{
    globalThis.location={origin:'https://cache.fixture'};
    for(const [suffix,stamp,length,payload] of [
      ['future',now+86400000,1,[3]],['bad-length',now,-1,[3]],
      ['oversized',now,9000000,[3]],['truncated',now,2,[3]],['overrun',now,1,[3,4]]
    ]){
      globalThis.caches={open:async()=>({match:async()=>new Response(new Uint8Array(payload),
        {headers:{'x-saved-at':String(stamp),'x-bytes':String(length)}})})};
      assert.equal(await cachedBytes('invalid-cache-'+suffix),null);
    }
  }finally{
    if(originalCaches===undefined)delete globalThis.caches;else globalThis.caches=originalCaches;
    if(originalLocation===undefined)delete globalThis.location;else globalThis.location=originalLocation;
  }
});

test('Retrying a split water query reuses its successful leaves and never repeats the oversized parent',async()=>{
  const frame={...state,rawMapDetail:true,loadLayers:{water:true,green:false,labels:false,rivers:false,roads:false,buildings:false},
    renderBbox:{sw:{lat:47,lng:11},ne:{lat:47.01,lng:11.01}}};
  const calls=[];
  const ring=[{lat:47.001,lon:11.001},{lat:47.002,lon:11.001},{lat:47.002,lon:11.002},{lat:47.001,lon:11.001}];
  let online=false;
  const options={endpoints:['https://water-sections.fixture'],request:async query=>{
    calls.push(query);
    if(query===calls[0])throw Object.assign(new Error('Response too large'),{code:'size'});
    if(calls.length===3&&!online)throw Error('HTTP 502');
    return {elements:[{type:'way',id:7,tags:{natural:'water'},geometry:ring}]};
  }};
  const first=await loadMapLayers(frame,options);
  assert.equal(first.data.waterAreas.length,1);
  assert.deepEqual(first.status.completed,[]);
  assert.match(first.status.error,/1\/4/);
  assert.equal(first.status.loaded,true);
  online=true;
  const result=await loadMapLayers(frame,{...options,previous:first});
  assert.deepEqual(result.status.completed,['water']);
  assert.equal(result.status.error,null);
  assert.equal(result.data.waterAreas.length,1);
  assert.equal(calls.filter(q=>q===calls[0]).length,1);
  assert.equal(calls.filter(q=>q===calls[1]).length,1);
  assert.equal(calls.length,6);
});

test('2D preview preserves proportions within a bounded bitmap on ultrawide displays',async()=>{
  const {previewSize}=await import('../src/lib/preview2d.js');
  assert.deepEqual(previewSize(980,620),[1960,1240]);
  for(const [w,h] of [[5120,2880],[10000,1000],[1200,5200]]){
    const [width,height]=previewSize(w,h);
    assert.ok(width*height<=8388608 && Math.max(width,height)<=8192);
    assert.ok(Math.abs(width/height-w/h)<.01);
  }
});
