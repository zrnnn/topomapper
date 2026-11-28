import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareBuildingLod,separateBuildingParts,footprintArea,limitCityFootprints} from '../src/lib/buildings.js';
import {applyMapPointBudget} from '../src/lib/map-lod.js';
import {parseMapStage,buildOverpassQuery,mapProjection,emptyMapData} from '../src/lib/map-parser.js';
import {addNYCHeights,useNYCHeights} from '../src/lib/nyc-buildings.js';
import {personalEndpoint,keyedProviders,regionalEndpoint} from '../src/lib/map-providers.js';
import {loadMapLayers} from '../src/lib/map-pipeline.js';
import polygonClipping from 'polygon-clipping';

const state={wMm:200,hMm:140,shape:'rect',renderBbox:{sw:{lat:40.7474,lng:-73.9865},ne:{lat:40.7489,lng:-73.9848}},
  cityOverview:false,outputMode:'3d',loadLayers:{buildings:true,roads:false,water:false,rivers:false,green:false,labels:false},mapFeatures:{buildings:{minArea:0}}};
const rect=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]];
const feature=(id,tags)=>({id,type:'way',tags,geometry:rect(-73.986,40.748,.0002,.0003).map(([lon,lat])=>({lon,lat}))});
const b=(id,width,props={})=>({id,polygons:[[rect(0,0,width,2)]],...props});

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
  assert.match(resumed.status.source,/OpenStreetMap.*Vector test tiles/);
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
  assert.ok(estimates.length>0&&estimates.length<partial.status.urbanBlocks);
  assert.deepEqual(retry.status.completed,['buildings']);
  assert.deepEqual(retry.data.waterAreas,[]);
  assert.deepEqual(retry.data.greenAreas,[]);
  const corridor={polygons:[[rect(10,21.8,40,.4)]]};
  for(const block of estimates)for(const protectedArea of [park,water,measured,corridor]){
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
