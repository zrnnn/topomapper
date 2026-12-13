import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareBuildingLod,separateBuildingParts,footprintArea,limitCityFootprints,extraVectorFootprints} from '../src/lib/buildings.js';
import {applyMapPointBudget} from '../src/lib/map-lod.js';
import {parseMapStage,buildOverpassQuery,mapProjection,emptyMapData} from '../src/lib/map-parser.js';
import {addNYCHeights,useNYCHeights} from '../src/lib/nyc-buildings.js';
import {personalEndpoint,keyedProviders,regionalEndpoint} from '../src/lib/map-providers.js';
import {loadMapLayers} from '../src/lib/map-pipeline.js';
import {focusedBuildingTiles,loadExactCityBuildings} from '../src/lib/osm-building-detail.js';
import {simpleVectorBuilding} from '../src/lib/building-shapes.js';
import {buildUrbanBlocks,removeSurveyedEstimates} from '../src/lib/urban-blocks.js';
import {yLatitude} from '../src/lib/terrain.js';
import polygonClipping from 'polygon-clipping';

const state={wMm:200,hMm:140,shape:'rect',renderBbox:{sw:{lat:40.7474,lng:-73.9865},ne:{lat:40.7489,lng:-73.9848}},
  cityOverview:false,outputMode:'3d',loadLayers:{buildings:true,roads:false,water:false,rivers:false,green:false,labels:false},mapFeatures:{buildings:{minArea:0}}};
const rect=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]];
const feature=(id,tags)=>({id,type:'way',tags,geometry:rect(-73.986,40.748,.0002,.0003).map(([lon,lat])=>({lon,lat}))});
const b=(id,width,props={})=>({id,polygons:[[rect(0,0,width,2)]],...props});

test('A dense 3D frame spends its point budget on a printable vector roof ahead of a sub-nozzle original',()=>{
  const candidates=[
    b('surveyed shed',.1,{detailSource:'osm'}),
    b('printable house',1,{detailSource:'vector'}),
    b('mapped landmark',2,{detailSource:'osm',landmark:true})
  ];
  const selected=limitCityFootprints(candidates,10,Infinity,state);
  assert.deepEqual(selected.map(b=>b.id),['mapped landmark','printable house']);
  assert.equal(limitCityFootprints(candidates,15,Infinity,state).length,3);
});

test('Printable landmarks and known heights survive both city cutoffs',()=>{
  const records=[b('warehouse',40),b('landmark',3,{landmark:true}),b('measured',4,{height:{estimated:false}}),b('tiny',.01,{landmark:true})];
  const result=prepareBuildingLod(records,{minArea:.2,maxBuildings:3}).buildings;
  assert.deepEqual(result.map(b=>b.id),['landmark','measured','warehouse']);
  assert.deepEqual(limitCityFootprints(result,10).map(b=>b.id),['landmark','measured']);
  const limited=applyMapPointBudget({...emptyMapData(),buildings:records},{maxPoints:10,minBuildingArea:.2,fitBuildings:true});
  assert.equal(limited.stats.omittedForBudget,1);assert.equal(limited.stats.points,10);
});

test('Only detailed local 3D building queries request grounded, height-bearing sections',()=>{
  assert.match(buildOverpassQuery(state,'bbox',0,'buildings'),/"building:part"/);
  for(const patch of [{outputMode:'2d'},{cityOverview:true},{renderBbox:{sw:{lat:40,lng:1},ne:{lat:41,lng:2}}}])
    assert.doesNotMatch(buildOverpassQuery({...state,...patch},'bbox',0,'buildings'),/"building:part"/);
  const tags={'building:part':'yes',height:'15'};
  const records=[feature(1,{building:'yes'}),feature(2,tags),feature(3,{...tags,min_height:'3 m'}),feature(4,{'building:part':'roof',height:'15'}),feature(5,{'building:part':'yes'}),feature(6,{...tags,'building:min_level':'unknown'})];
  const parts=parseMapStage(records,state,'buildings').buildings;
  assert.deepEqual(parts.map(b=>[b.id,!!b.part]),[['way/1',false],['way/2',true]]);
  assert.equal(parseMapStage(records,{...state,outputMode:'2d'},'buildings').buildings.length,1);
});

test('A lower wing cuts its own area from the parent after print filtering',()=>{
  const outline=b('parent',10),wing=b('wing',3,{part:true,footprint:6});
  const result=separateBuildingParts([outline,wing],100,100);
  assert.equal(footprintArea(result[0].polygons[0]),14);
  assert.equal(footprintArea(result[1].polygons[0]),6);
  assert.deepEqual(separateBuildingParts([outline],100,100),[outline]);
});

test('City roofs match unambiguous footprints, convert feet, cache and preserve mapped heights',async()=>{
  const ring=rect(-73.986,40.748,.0002,.0003),project=mapProjection(state);
  const roof={type:'Feature',geometry:{type:'Polygon',coordinates:[ring]},properties:{height_roof:'50',name:'Test'}};
  const building={id:'a',polygons:[[ring.map(([lng,lat])=>project(lat,lng))]],height:{estimated:true,source:'tile'}};
  const measured={...building,height:{estimated:false,source:'height'}};
  let calls=0;
  const options={progress(){},fetchImpl:async()=>{calls++;return Response.json({type:'FeatureCollection',features:[roof]});}};
  const first=await addNYCHeights(state,[building,measured],options);
  assert.equal(first.count,1);assert.equal(first.buildings[0].height.metres,15.24);assert.equal(first.buildings[1],measured);
  assert.equal((await addNYCHeights(state,[building,{...building,id:'b'}],options)).count,0);
  assert.equal(calls,1);assert.equal(useNYCHeights(state),true);assert.equal(useNYCHeights({...state,outputMode:'2d'}),false);
});

test('An unavailable city height service preserves a completed building layer and warning',async()=>{
  const data={...emptyMapData(),buildings:[b('building',5,{height:{estimated:true,source:'tile'}})]};
  const result=await loadMapLayers(state,{cityLoader:async()=>({data,source:'test tiles',tiles:1}),request:async()=>{throw Error('OSM unavailable');},roofLoader:async()=>{throw Error('HTTP 429 rate limit exceeded');}});
  assert.deepEqual(result.status.completed,['buildings']);assert.equal(result.data.buildings.length,1);assert.match(result.status.error,/429/);
});

test('A complete bounded local OpenStreetMap building response needs no footprint tiles',async()=>{
  const result=await loadMapLayers(state,{
    request:async(query,options)=>{
      assert.match(query,/out geom 801;/);
      assert.equal(options.maxBytes,1536*1024);
      return {elements:[feature(5,{building:'yes',height:'27'})]};
    },cityLoader:async()=>assert.fail('Local buildings should not need tile downloads')
  });
  assert.deepEqual(result.status.completed,['buildings']);
  assert.equal(result.data.buildings[0].detailSource,'osm');
  assert.equal(result.data.buildings[0].height.metres,27);
});

test('City footprints load alongside detailed buildings and either source can supply partial coverage',async()=>{
  const city={...state,outputMode:'2d',cityOverview:true,renderBbox:{sw:{lat:40.71,lng:-74.02},ne:{lat:40.77,lng:-73.95}}};
  const raw=feature(6,{building:'stadium',height:'30'});
  const project=mapProjection(city);
  const tileCopy={id:'tile copy',polygons:[[raw.geometry.map(({lat,lon})=>project(lat,lon))]]};
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  let tilesStarted=false;
  const options={request:async query=>{
    assert.match(query,/wikidata/);
    assert.match(query,/out geom 301;/);
    started.resolve();
    await release.promise;
    return {elements:[raw]};
  }};
  const pending=loadMapLayers(city,{...options,cityLoader:async()=>{tilesStarted=true;throw Error('HTTP 502');}});
  try{
    await started.promise;
    await new Promise(resolve=>setImmediate(resolve));
    assert.ok(tilesStarted,'City tiles must start before the detailed request returns');
  }finally{release.resolve();}
  const partial=await pending;
  assert.equal(partial.data.buildings.length,1);
  assert.equal(partial.status.loaded,true);
  assert.deepEqual(partial.status.completed,[]);
  assert.match(partial.status.error,/Vector footprints unavailable.*502/);
  const resumed=await loadMapLayers(city,{...options,previous:partial,cityLoader:async()=>({
    data:{...emptyMapData(),buildings:[tileCopy,b('other tile',5)]},tiles:2,source:'Vector test tiles'
  })});
  assert.deepEqual(resumed.status.completed,['buildings']);
  assert.deepEqual(resumed.data.buildings.map(b=>b.id),['way/6','other tile']);
  assert.match(resumed.status.source,/OpenStreetMap/);
  assert.match(resumed.status.source,/Vector test tiles/);
});

test('A Berlin-sized model searches real buildings and upgrades the same tiles after a provider outage',async()=>{
  const frame={...state,cityOverview:true,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}}};
  const osm={...feature(855,{building:'stadium',height:'32'}),geometry:rect(13.36,52.5,.0009,.0009).map(([lon,lat])=>({lon,lat}))};
  const tile=b('retained vector',5),firstQueries=[];
  const first=await loadMapLayers(frame,{
    endpoints:['https://configured-buildings.fixture/opaque-key'],
    cityLoader:async()=>({data:{...emptyMapData(),buildings:[tile]},tiles:1,source:'Fixture tiles'}),
    request:async(query,options)=>{
      firstQueries.push(query);
      options.onAccessDenied('configured-buildings.fixture');
      throw Error('Overpass HTTP 502');
    }
  });
  assert.deepEqual(first.status.completed,['buildings']);
  assert.equal(first.data.buildings[0].id,tile.id);
  assert.equal(first.status.retryBuildingDetails,true);
  assert.deepEqual(first.status.accessDenied,['configured-buildings.fixture']);
  assert.equal(firstQueries.length,1);
  assert.equal((firstQueries[0].match(/out geom 140;/g)||[]).length,8);
  assert.doesNotMatch(first.status.buildingDetailNotice,/opaque-key/);
  const result=await loadMapLayers(frame,{previous:first,
    request:async()=>({elements:[osm]}),
    cityLoader:async()=>assert.fail('An upgrade should reuse the completed vector footprints')});
  assert.equal(result.status.retryBuildingDetails,false);
  assert.equal(result.status.buildingDetailNotice,null);
  assert.deepEqual(result.data.buildings.map(record=>[record.id,record.detailSource]),[['way/855','osm'],[tile.id,undefined]]);
});

test('Focused city tiles verify direct OSM geometry by identity and overlap',async()=>{
  const osm=feature(571,{building:'yes',height:'26'});
  const candidate={id:'tile/ref',osmRef:'way/571',polygons:[[osm.geometry.map(({lat,lon})=>mapProjection(state)(lat,lon))]]};
  const forged={...candidate,id:'tile/unmatched',osmRef:'way/572'};
  const far={...feature(572,{building:'yes'}),geometry:rect(-73.9849,40.7486,.0001,.0001).map(([lon,lat])=>({lon,lat}))};
  const targets=focusedBuildingTiles(state,[candidate,forged]);
  assert.equal(targets.length,1);
  assert.equal(targets[0].z,14);
  const result=await loadExactCityBuildings(state,[candidate,forged],{
    signal:new AbortController().signal,budget:{bytes:0,maxBytes:1024},
    loadTiles:async(_state,{targetTiles})=>{
      assert.deepEqual(targetTiles,targets);
      return {data:{buildings:[candidate,forged]}};
    },
    lookup:async query=>{
      assert.match(query,/way\(id:571,572\)/);
      return {elements:[osm,far]};
    }
  });
  assert.deepEqual(result.footprints.map(record=>[record.id,record.detailSource,record.height.metres]),[['way/571','osm',26]]);
});

test('Focused OSM lookups cover peripheral districts and split only an oversized batch',async()=>{
  const project=mapProjection(state);
  const elements=Array.from({length:270},(_,i)=>feature(1000+i,{building:'yes'}));
  const outside={...feature(1300,{building:'yes'}),geometry:rect(-73.98497,40.74865,.000025,.000025).map(([lon,lat])=>({lon,lat}))};
  elements.push(outside);
  const candidates=elements.map(el=>({
    id:'tile/'+el.id,osmRef:'way/'+el.id,polygons:[[el.geometry.map(({lat,lon})=>project(lat,lon))]]
  }));
  const context={signal:new AbortController().signal,budget:{bytes:0,maxBytes:1024},
    loadTiles:async()=>({data:{buildings:[...candidates,...candidates.slice(0,20)]}})};
  const requests=[];
  const result=await loadExactCityBuildings(state,candidates,{...context,lookup:async query=>{
    const ids=query.match(/way\(id:([\d,]+)\)/)[1].split(',').map(Number);
    requests.push(ids);
    if(requests.length===1)throw Object.assign(new Error('Response too large'),{code:'size',splitRecommended:true});
    return {elements:elements.filter(el=>ids.includes(el.id))};
  }});
  assert.ok(requests[0].includes(outside.id),'The first request should represent the small peripheral district');
  assert.deepEqual(requests.map(ids=>ids.length),[80,80,80,40,40]);
  assert.deepEqual(requests.slice(-2).flat(),requests[0]);
  assert.equal(new Set(requests.slice(1).flat()).size,240,'Each successful request should check a distinct reference');
  assert.equal(result.footprints.length,240);
  assert.match(result.warning,/31 mapped building references remain/);
  const resumed=await loadExactCityBuildings(state,candidates,{...context,previous:result.coverage,lookup:async query=>{
    const ids=query.match(/way\(id:([\d,]+)\)/)[1].split(',').map(Number);
    assert.equal(ids.length,31);
    assert.ok(ids.every(id=>!result.coverage.checked.includes(`way/${id}`)));
    return {elements:[]};
  }});
  assert.equal(resumed.warning,undefined);
  assert.equal(resumed.coverage.checked.length,271);
  const finished=await loadExactCityBuildings(state,candidates,{...context,previous:resumed.coverage,
    lookup:async()=>assert.fail('A valid empty response also completes its references')});
  assert.equal(finished.coverage.checked.length,271);
  assert.equal(finished.warning,undefined);
  let quotaRequests=0;
  const limited=await loadExactCityBuildings(state,candidates,{...context,lookup:async()=>{
    quotaRequests++;
    throw new Error('HTTP 429 rate limit exceeded');
  }});
  assert.equal(quotaRequests,1);
  assert.match(limited.warning,/429/);
  assert.equal(limited.footprints.length,0);
  assert.ok(limited.vectors.length>0);
});

test('A verified reference publishes while unrelated city building requests are pending',async()=>{
  const frame={...state,cityOverview:true,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}}};
  const {promise,resolve}=Promise.withResolvers();
  const footprint={...b('way/410',5),detailSource:'osm'};
  const vector={...b('tile/410',5),osmRef:footprint.id,detailSource:'vector'};
  let districtFinished=false,publishedDuringSearch=false;
  const escape=setTimeout(resolve,1000);
  try{
    const result=await loadMapLayers(frame,{
      endpoints:['https://focused-concurrency.example/api'],
      request:async()=>{await promise;districtFinished=true;return {elements:[]};},
      cityLoader:async()=>({source:'Vector fixture',data:{...emptyMapData(),buildings:[vector]}}),
      exactBuildingLoader:async()=>({footprints:[footprint]}),
      progress:({snapshot})=>{
        if(snapshot?.data.buildings.some(b=>b.detailSource==='osm')){
          publishedDuringSearch ||= !districtFinished;
          resolve();
        }
      }
    });
    assert.ok(publishedDuringSearch,'The original footprint must be kept before the broad query completes');
    assert.deepEqual(result.data.buildings.map(b=>b.id),[footprint.id]);
  }finally{clearTimeout(escape);resolve();}
});

test('A city verifies original references while later footprint tiles are still loading',async()=>{
  const frame={...state,cityOverview:true,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}}};
  const footprint={...b('way/410',5),detailSource:'osm'};
  const first={...b('first',5),osmRef:footprint.id,detailSource:'vector'};
  const second={...b('second',5),polygons:[[rect(30,40,5,2)]],detailSource:'vector'};
  const started=Promise.withResolvers();
  let published=false,publishedBeforeSecond=false;
  const escape=setTimeout(started.resolve,250);
  try{
    const result=await loadMapLayers(frame,{
      endpoints:['https://early-reference.fixture'],
      request:async()=>({elements:[]}),
      cityLoader:async(_state,{continuation})=>{
        if(continuation){
          await started.promise;
          publishedBeforeSecond=published;
          return {data:{...emptyMapData(),buildings:[second]},coverage:{start:1,done:2,total:2,next:2}};
        }
        return {data:{...emptyMapData(),buildings:[first]},coverage:{start:0,done:1,total:2,next:1}};
      },
      exactBuildingLoader:async()=>({footprints:[footprint]}),
      progress:({snapshot})=>{
        if(snapshot?.data.buildings.some(b=>b.id===footprint.id)){published=true;started.resolve();}
      }
    });
    assert.equal(publishedBeforeSecond,true);
    assert.deepEqual(result.data.buildings.map(b=>b.id),[footprint.id,second.id]);
  }finally{clearTimeout(escape);started.resolve();}
});

test('A fine building reference can be verified before the final print-width filter',async()=>{
  const frame={...state,mapFeatures:{buildings:{minArea:.16}}};
  const narrow={...feature(411,{building:'yes',height:'12'}),
    geometry:rect(-73.986,40.748,.0000028,.000003).map(([lon,lat])=>({lon,lat}))};
  const project=mapProjection(frame),ring=narrow.geometry.map(({lat,lon})=>project(lat,lon));
  const candidate={id:'tile/411',osmRef:'way/411',polygons:[[ring]],footprint:footprintArea([ring])};
  const result=await loadExactCityBuildings(frame,[candidate],{
    signal:new AbortController().signal,
    loadTiles:async state=>({data:{buildings:state.mapFeatures.buildings.minArea<=candidate.footprint?[candidate]:[]}}),
    lookup:async query=>{assert.match(query,/way\(id:411\)/);return {elements:[narrow]};}
  });
  assert.deepEqual(result.footprints.map(b=>b.id),['way/411']);
  assert.deepEqual(result.vectors,[]);
});

test('Regional routing checks the entire frame and each global key stays on its selected host',()=>{
  assert.match(regionalEndpoint(state.renderBbox),/api-na/);
  assert.match(regionalEndpoint({sw:{lat:48,lng:10},ne:{lat:49,lng:11}}),/api\/interpreter/);
  assert.equal(regionalEndpoint({sw:{lat:48,lng:10},ne:{lat:56,lng:40}}),null);
  for(const [name,template] of keyedProviders){
    const url=new URL(personalEndpoint(name,'demo/?#'));
    assert.equal(url.hostname,new URL(template).hostname);assert.equal(url.search,'');assert.match(url.pathname,/demo%2F%3F%23/);
    assert.equal(personalEndpoint(name,''),null);
  }
});

test('Missing city footprints get bounded 3D blocks without covering parks, water, or mapped buildings',async()=>{
  const city={...state,wMm:100,hMm:100,cityOverview:true,
    renderBbox:{sw:{lat:52.4,lng:13.2},ne:{lat:52.6,lng:13.6}}};
  const measured={id:'measured',polygons:[[rect(10,10,3,3)]],height:{metres:30,source:'tile'}};
  const park={polygons:[[rect(18,8,10,30)]]},water={polygons:[[rect(35,8,10,30)]]};
  const roads=[{roadClass:'primary',points:[[10,22],[50,22]]}];
  const urbanAreas=[{polygons:[[rect(8,8,42,30)]]}];
  const cityLoader=async(_state,{cityBuildings,urbanFallback})=>{
    if(cityBuildings)throw new Error('Footprint tiles unavailable');
    assert.ok(urbanFallback);
    return {data:{...emptyMapData(),waterAreas:[water],greenAreas:[park],roadLines:roads},urbanAreas,source:'Vector fixture'};
  };
  const options={cityLoader,request:async()=>{throw new Error('Provider unavailable');}};
  const partial=await loadMapLayers(city,options);
  assert.ok(partial.status.urbanBlocks>0);
  assert.equal(partial.status.loaded,true);
  assert.match(partial.status.error,/Footprint tiles unavailable/);
  const retry=await loadMapLayers(city,{...options,previous:partial,cityLoader:async(s,p)=>p.cityBuildings?
    {data:{...emptyMapData(),buildings:[measured]},tiles:1,source:'Vector fixture'}:cityLoader(s,p)});
  const estimates=retry.data.buildings.filter(b=>b.detailSource==='urban');
  assert.equal(estimates.length,0);
  assert.equal(retry.status.urbanBlocks,0);
  assert.deepEqual(retry.status.completed,['buildings']);
  assert.deepEqual(retry.data.waterAreas,[]);
  assert.deepEqual(retry.data.greenAreas,[]);
  const corridor={polygons:[[rect(10,21.8,40,.4)]]};
  for(const block of partial.data.buildings.filter(b=>b.detailSource==='urban'))for(const protectedArea of [park,water,corridor]){
    assert.equal(polygonClipping.intersection(block.polygons,protectedArea.polygons).length,0);
  }
  const flat=await loadMapLayers({...city,outputMode:'2d'},{...options,cityLoader:async(_s,p)=>{
    assert.ok(p.cityBuildings);
    return {data:{...emptyMapData(),buildings:[measured]},tiles:1,source:'Vector fixture'};
  }});
  assert.deepEqual(flat.data.buildings.map(b=>b.id),['measured']);
});

test('A compact cluster aggregates at city scale while a tall building stays individual',async()=>{
  const {aggregateBuildingBlocks}=await import('../src/lib/print-detail.js');
  const small=[0,.45,.9].map((x,i)=>({id:String(i),polygons:[[rect(x,0,.35,.8)]],footprint:.28,height:{metres:9+i}}));
  const high={id:'tall',polygons:[[rect(1.4,0,.4,.8)]],footprint:.32,height:{metres:60}};
  const result=aggregateBuildingBlocks([...small,high],{blockSize:2,minDimension:.5});
  assert.equal(result.length,2);
  assert.equal(result[0],high);
  assert.equal(result[1].members,3);
  assert.equal(result[1].height.metres,10);
  assert.equal(aggregateBuildingBlocks(small,{blockSize:0,minDimension:.2}),small);
});

test('A 3D landmark is published before direct footprints, survives a quota and wins over a matching vector',async()=>{
  const frame={...state,cityOverview:true,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}}};
  const outline=b('way/191',4),order=[],snapshots=[],updates=[];
  const direct={...feature(845,{building:'yes',height:'22'}),geometry:rect(13.45,52.52,.002,.001).map(([lon,lat])=>({lon,lat}))};
  let calls=0;
  const result=await loadMapLayers(frame,{
    endpoints:['https://priority-test.example/api'],
    landmarkLoader:async()=>{order.push('landmarks');return {models:[{...outline,original:outline,mesh:{v:[[0,0,0],[4,2,1]],t:[]},name:'Monument',heightMetres:55}],warnings:[]};},
    request:async()=>{order.push('direct');if(calls++)throw Error('HTTP 429 rate limit exceeded');return {elements:[direct]};},
    exactBuildingLoader:async(_s,_buildings,{verify})=>{
      assert.equal(verify,false,'a provider quota stops further OSM requests');
      return {footprints:[],vectors:[]};
    },
    cityLoader:async()=>{order.push('vector');return {source:'Test vectors',data:{...emptyMapData(),buildings:[
      {...outline,id:'copy',osmRef:'way/191',detailSource:'vector'},
      {...b('house',2),polygons:[[rect(14,14,3,2)]],detailSource:'vector'}
    ]}};},
    progress:update=>{updates.push(update);if(update.snapshot)snapshots.push(update.snapshot.data.buildings);}
  });
  assert.equal(order[0],'landmarks');
  assert.deepEqual(order.slice(1).sort(),['direct','direct','vector']);
  assert.ok(updates.some(update=>update.detailDeadline>Date.now()&&update.fraction<.8));
  assert.equal(updates.at(-1).detailDeadline,0);
  assert.ok(snapshots[0].some(b=>b.landmarkModel));
  assert.deepEqual(result.data.buildings.map(b=>b.id),['way/191','way/845','house']);
  assert.equal(result.data.buildings[2].vectorRectangle,true);
  assert.match(result.status.buildingDetailNotice,/429/);
});

test('Vector rectangles follow the actual facade and stay inside the original; courtyards and wings survive',()=>{
  const turn=([x,y])=>[8+x*.8-y*.6,5+x*.6+y*.8];
  const outline=[[0,0],[5,0],[5,1],[5.15,1],[5.15,1.3],[5,1.3],[5,2],[0,2],[0,0]];
  const record={...b('way',3),detailSource:'vector',polygons:[[outline.map(turn)]]};
  const simple=simpleVectorBuilding(record,.4),ring=simple.polygons[0][0];
  assert.equal(ring.length,5);assert.ok(simple.vectorRectangle);
  assert.ok(Math.abs(footprintArea(simple.polygons[0])-10)<1e-6);
  assert.ok(polygonClipping.difference(simple.polygons,record.polygons).reduce((n,p)=>n+footprintArea(p),0)<1e-6);
  for(const protectedRecord of [
    {...record,detailSource:'osm'},{...record,landmark:true},{...record,part:true},
    {...record,polygons:[[rect(0,0,4,4),rect(1,1,2,2)]]},
    {...record,polygons:[[[[0,0],[5,0],[5,1],[1,1],[1,4],[0,4],[0,0]]]]}
  ])assert.equal(simpleVectorBuilding(protectedRecord,.4),protectedRecord);
});

test('Dense city budgets preserve direct records and cover separate districts',()=>{
  const vector=(id,x,width)=>({id,footprint:width,detailSource:'vector',polygons:[[rect(x,1,width,1)]]});
  const records=[...Array.from({length:12},(_,i)=>vector('west'+i,0,6-i/5)),vector('east',80,1),{...vector('osm',3,.8),detailSource:'osm'}];
  const kept=limitCityFootprints(records,15,3,{wMm:100,hMm:100});
  assert.deepEqual(kept.map(b=>b.id),['osm','west0','east']);
});

test('Estimated rectangles fit only missing tiles, retain setbacks and avoid buildings, regardless of layer visibility',()=>{
  const frame={...state,wMm:100,hMm:100,renderBbox:{sw:{lng:0,lat:yLatitude(.5)},ne:{lng:90,lat:yLatitude(.25)}}};
  const urban={polygons:[[rect(0,0,100,100)]]},mapped={polygons:[[rect(58,16,12,18)]]};
  const exclusions={waterAreas:[{polygons:[[rect(65,4,12,10)]]}],greenAreas:[{polygons:[[rect(84,0,8,45)]]}],
    roadLines:[{roadClass:'residential',points:[[15,5],[96,42]]}]};
  const blocks=buildUrbanBlocks(frame,[urban],[mapped],exclusions,{maxCount:25,maxPoints:125,gaps:[{z:3,x:5,y:2}]});
  assert.equal(blocks.length,25);
  for(const block of blocks){
    assert.equal(block.polygons[0][0].length,5);
    for(const [x,y] of block.polygons[0][0])assert.ok(x>=50&&y<=50);
    for(const excluded of [mapped,...exclusions.greenAreas,...exclusions.waterAreas])assert.deepEqual(polygonClipping.intersection(block.polygons,excluded.polygons),[]);
  }
});

test('Detailed 3D mode can download vectors after a direct failure and upgrade the same selection on retry',async()=>{
  const frame={...state,rawMapDetail:true},tile={...b('fallback',2),detailSource:'vector'};
  const options={endpoints:['https://raw-priority.example/api'],cityLoader:async()=>({data:{...emptyMapData(),buildings:[tile]},source:'Fixture vectors'})};
  const first=await loadMapLayers(frame,{...options,request:async()=>{throw Error('HTTP 429');}});
  assert.equal(first.data.buildings[0].vectorRectangle,true);
  assert.equal(first.status.retryBuildingDetails,true);
  const second=await loadMapLayers(frame,{...options,previous:first,request:async()=>({elements:[feature(345,{building:'yes'})]})});
  assert.deepEqual(second.data.buildings.map(b=>b.id),['way/345']);
  assert.equal(second.status.retryBuildingDetails,false);
});


test('Detailed vector tiles contribute missing buildings even when OSM verification is paused',async()=>{
  const mapped={...b('courtyard',6),polygons:[[rect(0,0,8,8),rect(2,2,3,3)]]};
  const candidates=[{...b('inside court',1),polygons:[[rect(3,3,1,1)]]},
    {...b('overlap',3),polygons:[[rect(7,2,3,3)]]},
    {...b('outside',2),detailSource:'vector',polygons:[[rect(12,0,2,2)]]}];
  const result=await loadExactCityBuildings(state,[mapped],{verify:false,signal:new AbortController().signal,
    budget:{bytes:0,maxBytes:1024},loadTiles:async()=>({data:{buildings:candidates},source:'Fixture vectors'}),
    lookup:()=>assert.fail('no OSM calls after a quota')});
  assert.equal(result.vectors.length,3);
  assert.deepEqual(extraVectorFootprints([mapped],result.vectors,state.wMm,state.hMm).map(b=>b.id),['outside']);
});

test('Coarse land use needs street evidence and cannot populate full-detail tiles or mapped rivers',()=>{
  const frame={...state,wMm:100,hMm:100,renderBbox:{sw:{lng:0,lat:yLatitude(.5)},ne:{lng:90,lat:yLatitude(.25)}}};
  const urban=[{polygons:[[rect(0,0,100,100)]]}],options={generalized:true,maxPoints:500,maxCount:100,surveyedTiles:[{z:3,x:5,y:2}]};
  const emptyTileEstimate={...b('guess',2),detailSource:'urban',polygons:[[rect(60,20,2,1)]]};
  const real={...emptyTileEstimate,id:'verified',detailSource:'osm'};
  assert.deepEqual(removeSurveyedEstimates(frame,[real,emptyTileEstimate],options.surveyedTiles),[real]);
  assert.equal(buildUrbanBlocks(frame,urban,[],{},options).length,0);
  const roadLines=[{roadClass:'secondary',points:[[5,25],[95,25]]}];
  const blocks=buildUrbanBlocks(frame,urban,[],{roadLines,waterLines:[{waterway:'river',points:[[25,5],[25,95]]}]},options);
  assert.ok(blocks.length>0);
  for(const b of blocks){
    assert.deepEqual(polygonClipping.intersection(b.polygons,[[rect(50,0,50,50)]]),[]);
    assert.deepEqual(polygonClipping.intersection(b.polygons,[[rect(24.8,5,.4,90)]]),[]);
  }
});

test('An overlay snapshot cannot skip direct footprints still waiting to be published',async()=>{
  const frame={...state,cityOverview:true,loadLayers:{...state.loadLayers,water:true},
    renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}}};
  const osm={...feature(1402,{building:'yes'}),geometry:rect(13.4,52.52,.004,.003).map(([lon,lat])=>({lon,lat}))};
  const firstBatch=Promise.withResolvers(),overlayReady=Promise.withResolvers();
  const snapshots=[];
  let queries=0;
  const result=await loadMapLayers(frame,{
    endpoints:['https://checkpoint.fixture/osm'],
    request:async()=>{
      if(++queries===1)return {elements:[osm]};
      firstBatch.resolve();
      await overlayReady.promise;
      throw Error('HTTP 429 rate limit exceeded');
    },
    cityLoader:async()=>{
      await firstBatch.promise;
      return {data:emptyMapData(),tiles:1,source:'Fixture tiles'};
    },
    progress:update=>{
      if(!update.snapshot)return;
      snapshots.push(update.snapshot);
      overlayReady.resolve();
    }
  });
  for(const {data,status} of snapshots){
    if(status.buildingSections?.checked)assert.ok(data.buildings.some(b=>b.id==='way/1402'));
  }
  assert.equal(queries,2);
  assert.equal(result.status.buildingSections.checked,8);
  assert.ok(result.data.buildings.some(b=>b.id==='way/1402'));
});

test('The first city district batch is recoverable while the next request is pending',async()=>{
  const frame={...state,cityOverview:true,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}}};
  const osm={...feature(1403,{building:'yes'}),geometry:rect(13.4,52.52,.004,.003).map(([lon,lat])=>({lon,lat}))};
  for(const elements of [[osm],[]]){
    const waiting=Promise.withResolvers(),release=Promise.withResolvers();
    const snapshots=[];
    let queries=0;
    const load=loadMapLayers(frame,{
      initialCity:true,endpoints:[`https://checkpoint-${elements.length}.fixture/osm`],
      cityLoader:async()=>({data:emptyMapData(),tiles:1,source:'Fixture'}),
      request:async query=>{
        if(!query.includes('out geom 140;'))return {elements:[]};
        if(++queries===1)return {elements};
        waiting.resolve();
        await release.promise;
        throw Error('HTTP 503');
      },
      progress:update=>{if(update.snapshot)snapshots.push(update.snapshot);}
    });
    try {
      await Promise.race([waiting.promise,load.then(()=>assert.fail('The next district request never started'))]);
      const checkpoint=snapshots.find(({status})=>status.buildingSections?.checked===4);
      assert.ok(checkpoint,'Keep completed districts even if the worker is stopped during its next request');
      assert.deepEqual(checkpoint.data.buildings.map(b=>b.id),elements.map(b=>'way/'+b.id));
      assert.equal(checkpoint.status.retryBuildingDetails,true);
    } finally {
      release.resolve();
      await load;
    }
  }
});

test('A full local OSM result triggers smaller area searches and keeps distinct roofs beyond the first 800',async()=>{
  const many=Array.from({length:805},(_,i)=>feature(10000+i,{building:'yes',height:'18'}));
  const queries=[];
  const result=await loadMapLayers(state,{endpoints:['https://capped-roofs.fixture'],request:async q=>{
    queries.push(q);
    return {elements:queries.length===1?many.slice(0,801):[many[0],many[799+queries.length]]};
  },cityLoader:async()=>assert.fail('Complete original coverage should supply this local area')});
  assert.equal(new Set(queries).size,5);
  assert.equal(result.data.buildings.filter(b=>b.detailSource==='osm').length,805);
  assert.equal(result.status.retryBuildingDetails,false);
});

test('The whole selected area must fit a documented regional route',()=>{
  for(const [lat,lng,route] of [[14.62,-90.51,'ca'],[-23.55,-46.63,'sa'],[35.68,139.69,'as'],[-1.29,36.82,'af'],[-33.87,151.21,'oc']]){
    assert.equal(regionalEndpoint({sw:{lat,lng},ne:{lat:lat+.02,lng:lng+.02}}),'https://ovp.dresel.systems/api-'+route+'/interpreter');
  }
  assert.equal(regionalEndpoint({sw:{lat:-33,lng:150},ne:{lat:35,lng:151}}),null);
  assert.equal(regionalEndpoint({sw:{lat:-20,lng:179},ne:{lat:-19,lng:-179}}),null);
});

test('A per-response size limit subdivides a local OSM query while a shared byte limit stops it',async()=>{
  for(const splittable of [true,false]){
    const calls=[];
    const result=await loadMapLayers(state,{endpoints:['https://size-roofs-'+splittable+'.fixture'],
      request:async query=>{
        calls.push(query);
        if(calls.length===1)throw Object.assign(new Error('Response exceeds available bytes'),{code:'size',splitRecommended:splittable});
        return {elements:[feature(calls.length,{building:'yes'})]};
      },cityLoader:async()=>({source:'Vector tiles',data:emptyMapData()})});
    assert.equal(calls.length,splittable?5:1);
    assert.equal(result.data.buildings.filter(b=>b.detailSource==='osm').length,splittable?4:0);
    assert.equal(result.status.retryBuildingDetails,!splittable);
  }
});

test('A 3D city retries only missing vector tiles and keeps the successful districts',async()=>{
  const frame={...state,cityOverview:true,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}}};
  const optionsSeen=[];
  const result=await loadMapLayers(frame,{endpoints:['https://replay-gaps.fixture'],request:async()=>({elements:[]}),
    cityLoader:async(_s,{retryIndices})=>{
      optionsSeen.push(retryIndices);
      const retried=!!retryIndices,shape={...b(retried?'east':'west',3),polygons:[[rect(retried?30:15,20,3,3)]]};
      return {source:'Vector tiles',data:{...emptyMapData(),buildings:[shape]},tiles:1,
        coverage:{next:2,total:2,done:retried?2:1,start:retried?1:0,attempted:retried?1:2,missing:retried?[]:[1]}};
    }});
  assert.deepEqual(optionsSeen,[undefined,[1]]);
  assert.deepEqual(result.data.buildings.map(b=>b.id).sort(),['east','west']);
  assert.equal(result.status.buildingCoverage,null);
});

test('A saturated district sample opens a wider footprint survey in a medium city',async()=>{
  const area={...state,cityOverview:true,renderBbox:{sw:{lat:40.70,lng:-74.01},ne:{lat:40.77,lng:-73.94}}};
  let samples=0,full=0;
  const result=await loadMapLayers(area,{endpoints:['https://medium-district.fixture'],request:async q=>{
    if(q.includes('out geom 140;')){
      samples++;
      return {elements:samples===1?Array.from({length:140},(_,i)=>feature(500+i,{building:'yes'})):[]};
    }
    if(q.includes('["historic"]')||q.includes('["tourism"]'))return {elements:[]};
    full++;
    return {elements:[feature(5000+full,{building:'yes',height:'15'})]};
  },cityLoader:async()=>({source:'vector',data:emptyMapData()})});
  assert.equal(samples,4);
  assert.equal(full,4);
  assert.ok(result.data.buildings.some(b=>b.id==='way/5004'&&b.detailSource==='osm'));
});

test('A district can borrow unused time when a mirror cooldown exceeds its first allowance',async()=>{
  const area={...state,cityOverview:true,renderBbox:{sw:{lat:40.70,lng:-74.01},ne:{lat:40.77,lng:-73.94}}};
  const calls=[];
  const result=await loadMapLayers(area,{deadline:Date.now()+200000,endpoints:['https://district-cooldown.fixture'],
    request:async(query,options)=>{
      calls.push({query,end:options.retryDeadline});
      if(calls.length===1)throw Object.assign(new Error('HTTP 429 rate limit exceeded'),{code:'quota',retryAt:options.retryDeadline+10000});
      return {elements:[feature(9042,{building:'yes',height:'26'})]};
    },cityLoader:async()=>({source:'vectors',data:emptyMapData()})});
  assert.equal(calls[0].query,calls[1].query);
  assert.ok(calls[1].end>calls[0].end+10000);
  assert.equal(result.status.retryBuildingDetails,false);
  assert.ok(result.data.buildings.some(b=>b.id==='way/9042'));
});

test('Berlin survey matches metres and roof type once and never requests data outside its local coverage',async()=>{
  const {addRegionalHeights}=await import('../src/lib/nyc-buildings.js');
  const local={...state,renderBbox:{sw:{lng:13.408,lat:52.52},ne:{lng:13.411,lat:52.522}}};
  const ring=rect(13.409,52.521,.0002,.0003),project=mapProjection(local);
  const building={polygons:[[ring.map(([lon,lat])=>project(lat,lon))]],height:{estimated:true}};
  let calls=0;
  const options={fetchImpl:async url=>{
    calls++;
    assert.equal(url.host,'gdi.berlin.de');assert.equal(url.searchParams.get('srsName'),'CRS:84');
    return Response.json({type:'FeatureCollection',features:[{type:'Feature',geometry:{type:'Polygon',coordinates:[ring]},
      properties:{hoehe:22.4,edachart_txt:'Hip roof'}}]});
  }};
  const result=await addRegionalHeights(local,[building],options);
  assert.deepEqual(result.buildings[0].height,{metres:22.4,estimated:false,source:'berlin-roof'});
  assert.equal(result.buildings[0].roofShape,'hipped');
  for(const other of [{...local,outputMode:'2d'},{...local,renderBbox:{sw:{lng:113.09,lat:22},ne:{lng:113.092,lat:22.001}}}]){
    assert.equal((await addRegionalHeights(other,[building],options)).count,0);
  }
  assert.equal(calls,1);
});

test('An exact Overture reference adds measured detail without replacing the OSM outline or duplicating its wings',async()=>{
  const {mergeBuildingFootprints}=await import('../src/lib/buildings.js');
  const outline=b('way/12',10,{height:{estimated:true,metres:9,source:'fallback'}});
  const roof=b('overture/full',10,{osmRef:'way/12',overtureId:'parent',height:{metres:25,estimated:false,source:'height'},roofShape:'hipped'});
  const wing=b('overture/part',3,{part:true,overtureParent:'parent',footprint:6,height:{metres:8,estimated:false}});
  const parts=mergeBuildingFootprints([outline],[roof,wing],100,100);
  assert.deepEqual(parts.map(r=>r.id),['way/12','overture/part']);
  assert.equal(parts[0].polygons,outline.polygons);assert.equal(parts[0].height.metres,25);
  assert.equal(parts[0].roofShape,'hipped');
  assert.equal(footprintArea(separateBuildingParts(parts,100,100)[0].polygons[0]),14);
  const known={...outline,height:{metres:31,estimated:false,source:'height'}};
  const existing={...wing,id:'way/13',overtureParent:undefined};
  const repeated=mergeBuildingFootprints([known,existing],[roof,wing],100,100);
  assert.deepEqual(repeated.map(r=>r.id),['way/12','way/13']);
  assert.equal(repeated[0].height.metres,31);
});

test('3DBAG uses roof height above local ground and retains existing footprints on missing survey evidence',async()=>{
  const {addRegionalHeights}=await import('../src/lib/nyc-buildings.js');
  const local={...state,renderBbox:{sw:{lng:4.366,lat:52.011},ne:{lng:4.37,lat:52.014}}};
  const project=mapProjection(local);
  const props={b3_h_70p:12.5,b3_h_maaiveld:-2.5,b3_extrusie:'standard',b3_pw_onvoldoende:false};
  const features=[props,{...props,b3_h_maaiveld:null},{...props,b3_pw_onvoldoende:true},props].map((properties,i)=>({
    type:'Feature',properties,geometry:{type:'Polygon',coordinates:[rect(4.3663+i*.00065,52.012,.0003,.0002)]}}));
  const buildings=features.map(({geometry},i)=>({id:String(i),polygons:[geometry.coordinates.map(r=>r.map(([x,y])=>project(y,x)))],
    height:i===3?{metres:23,estimated:false,source:'height'}:{metres:9,estimated:true,source:'fallback'}}));
  let calls=0;
  const options={fetchImpl:async url=>{
    calls++;
    assert.equal(url.host,'data.3dbag.nl');assert.equal(url.searchParams.get('typeNames'),'BAG3D:lod12');
    return Response.json({type:'FeatureCollection',features});
  }};
  const result=await addRegionalHeights(local,buildings,options);
  assert.deepEqual(result.buildings[0].height,{metres:15,source:'3dbag-roof',estimated:false});
  assert.equal(result.count,1);
  for(let i=1;i<buildings.length;i++)assert.equal(result.buildings[i],buildings[i]);
  assert.equal((await addRegionalHeights(local,[buildings[0],buildings[0]],options)).count,0);
  assert.equal((await addRegionalHeights({...local,outputMode:'2d'},buildings,options)).count,0);
  assert.equal(calls,1);
});

test('City roof heights page through the source and keep earlier pages when a later one fails',async()=>{
  const roofAt=i=>{
    const ring=rect(-73.9864+i*.00001,40.7475,.000008,.00001);
    return {ring,feature:{type:'Feature',geometry:{type:'Polygon',coordinates:[ring]},properties:{height_roof:String(10+i)}}};
  };
  const roofs=Array.from({length:401},(_,i)=>roofAt(i));
  // Footprints are projected for the frame they are matched in.
  const buildingsIn=frame=>{const project=mapProjection(frame);
    return [0,400].map(i=>({id:'p'+i,polygons:[[roofs[i].ring.map(([lng,lat])=>project(lat,lng))]],height:{estimated:true,source:'tile'}}));};
  const offsets=[];
  const fetchImpl=async url=>{
    const offset=Number(new URL(url).searchParams.get('$offset')??0);offsets.push(offset);
    return Response.json({type:'FeatureCollection',features:roofs.slice(offset,offset+400).map(r=>r.feature)});
  };
  // Distinct frames keep this test independent of cached pages.
  const frame=lat=>({...state,renderBbox:{...state.renderBbox,sw:{...state.renderBbox.sw,lat}}});
  const paged=await addNYCHeights(frame(40.74742),buildingsIn(frame(40.74742)),{fetchImpl});
  assert.deepEqual(offsets,[0,400]);
  assert.equal(paged.complete,true);assert.equal(paged.count,2);
  const failing=async url=>{if(new URL(url).searchParams.has('$offset'))throw new DOMException('slow','TimeoutError');return fetchImpl(url);};
  const partial=await addNYCHeights(frame(40.74743),buildingsIn(frame(40.74743)),{fetchImpl:failing});
  assert.equal(partial.complete,false);assert.equal(partial.count,1);
});

test('City roof paging drops repeated rows, stops when the server ignores the offset and rethrows a user abort',async()=>{
  const roofAt=i=>{
    const ring=rect(-73.9864+i*.00001,40.7475,.000008,.00001);
    return {ring,feature:{type:'Feature',geometry:{type:'Polygon',coordinates:[ring]},properties:{height_roof:String(10+i),doitt_id:i}}};
  };
  const roofs=Array.from({length:900},(_,i)=>roofAt(i));
  const buildingsIn=frame=>{const project=mapProjection(frame);
    return [0,399,400,899].map(i=>({id:'p'+i,polygons:[[roofs[i].ring.map(([lng,lat])=>project(lat,lng))]],height:{estimated:true,source:'tile'}}));};
  const frame=lat=>({...state,renderBbox:{...state.renderBbox,sw:{...state.renderBbox.sw,lat}}});
  const serve=shift=>{const f=async url=>{const o=shift(Number(new URL(url).searchParams.get('$offset')??0));f.calls++;
    return Response.json({type:'FeatureCollection',features:roofs.slice(o,o+400).map(r=>r.feature)});};f.calls=0;return f;};
  // One row inserted upstream between pages repeats the last row of page one.
  let f=serve(o=>o?o-1:0),local=frame(40.74771);
  let result=await addNYCHeights(local,buildingsIn(local),{fetchImpl:f});
  assert.equal(result.count,4,'The repeated roof still matches only its own building');
  // A server ignoring the offset repeats page one forever.
  f=serve(()=>0);local=frame(40.74772);
  result=await addNYCHeights(local,buildingsIn(local),{fetchImpl:f});
  assert.equal(f.calls,2);
  assert.equal(result.complete,false);
  assert.equal(result.count,2);
  // Cancelling during a later page cancels the job instead of returning a partial result.
  const controller=new AbortController();local=frame(40.74773);
  let calls=0;const first=serve(o=>o);
  await assert.rejects(addNYCHeights(local,buildingsIn(local),{signal:controller.signal,fetchImpl:async url=>{
    if(calls++){controller.abort();throw controller.signal.reason;}
    return first(url);
  }}),{name:'AbortError'});
});
