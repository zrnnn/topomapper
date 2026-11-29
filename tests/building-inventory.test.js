import test from 'node:test';
import assert from 'node:assert/strict';
import polygonClipping from 'polygon-clipping';
import {buildingLocationQuery,locationBins,readBuildingLocations,surveyBuildingLocations,inventoryBlocks} from '../src/lib/building-inventory.js';
import {clearBlockedGroups,coverageClearance,withoutSurveyedEstimates} from '../src/lib/urban-blocks.js';
import {boxRing} from '../src/lib/building-shapes.js';
import {emptyMapData} from '../src/lib/map-parser.js';
import {footprintArea,limitCityFootprints,mergeBuildingFootprints,prepareBuildingLod} from '../src/lib/buildings.js';
import {loadMapLayers} from '../src/lib/map-pipeline.js';
import {requestMapData} from '../src/lib/map-service.js';

const state={wMm:140,hMm:140,shape:'rect',renderBbox:{sw:{lat:0,lng:0},ne:{lat:.18,lng:.18}},
  cityOverview:true,outputMode:'3d',loadLayers:{buildings:true,roads:false,rivers:false,water:false,green:false,labels:false},
  mapFeatures:{buildings:{minArea:.25}}};
const bytes=s=>new TextEncoder().encode(s);
const survey=(lines,n=lines.length)=>bytes([...lines,'count\t\t\t'+n].join('\n')+'\n');
const building=(id,x,y,w,h,props={})=>({id,polygons:[[boxRing(x,y,x+w,y+h)]],height:{metres:9,source:'fallback'},footprint:w*h,...props});
const signal=()=>new AbortController().signal;

test('Location downloads require a valid final count, own each boundary once and respect the print frame',()=>{
  const left={sw:state.renderBbox.sw,ne:{lat:.18,lng:.09}},right={sw:{lat:0,lng:.09},ne:state.renderBbox.ne};
  const rows=['way\t0.09\t0.09\t','relation\t0.09\t0.01\t'];
  assert.equal(readBuildingLocations(survey(rows),state,left).observed,1);
  assert.equal(readBuildingLocations(survey(rows),state,right).observed,1);
  assert.equal(readBuildingLocations(survey([]),state,left).observed,0);
  assert.throws(()=>readBuildingLocations(bytes(rows.join('\n')),state,left),/missing final count/);
  assert.throws(()=>readBuildingLocations(survey(rows,3),state,left),/count mismatch/);
  assert.throws(()=>readBuildingLocations(survey(['way\tnan\t33']),state,left),/Invalid building/);
  assert.equal(readBuildingLocations(survey(['way\t0.001\t0.001']),{...state,shape:'circle'},left).observed,0);
  assert.match(buildingLocationQuery(left),/out center qt;out count;/);
});

test('A damaged location response moves to a mirror before its bytes can be cached',async()=>{
  let calls=0,saved;
  const response=await requestMapData('locations',{
    endpoints:['https://inventory-a.test','https://inventory-b.test'],preferLastSuccessful:false,
    decodeBytes:raw=>readBuildingLocations(raw,state,state.renderBbox),onBytes:b=>{saved=b;},
    fetchImpl:async()=>new Response(++calls===1?survey([],2):survey(['way\t0.09\t0.09']))
  });
  assert.equal(calls,2);assert.equal(response.observed,1);assert.equal(readBuildingLocations(saved,state,state.renderBbox).observed,1);
});

test('Retry resumes only unfinished sections and preserves locations already checked',async()=>{
  const queries=[];
  const first=await surveyBuildingLocations(state,{signal:signal(),load:async(query,_signal,_progress,decode)=>{
    queries.push(query);
    if(queries.length===2)throw Object.assign(Error('HTTP 429'),{code:'quota'});
    return decode(survey(['way\t0.01\t0.01']));
  }});
  assert.equal(first.observed,1);assert.ok(first.pending.length);assert.ok(first.reason.includes('429'));
  const next=await surveyBuildingLocations(state,{previous:first,signal:signal(),load:async(query,_s,_p,decode)=>{
    assert.notEqual(query,queries[0]);return decode(survey([]));
  }});
  assert.equal(next.pending.length,0);assert.equal(next.cells.length,1);assert.equal(next.observed,1);
  assert.equal(next.done.length,first.done.length+first.pending.length);
});

test('Geographic grouping preserves distant occupied districts and never fills open water or courtyards',()=>{
  const bins=locationBins(state);
  for(const [x,y] of [[12,12],[125,12],[125,128],[10,130],[70,70],[48,40]])for(let i=0;i<75;i++)bins.add(x,y);
  const empty=emptyMapData();empty.waterAreas=[building('lake',65,65,12,12)];
  const courtyard=building('courtyard',44,36,8,8);courtyard.polygons[0].push(boxRing(46,38,50,42));
  const inventory={cells:bins.values(),observed:450};
  const result=inventoryBlocks(state,inventory,{maxPatches:6,isClear:coverageClearance(state,[courtyard],empty)});
  assert.equal(result.patches.length,4);assert.equal(result.unplaced,150);
  const quarters=new Set();
  for(const p of result.patches){
    const [x,y]=p.polygons[0][0][0];quarters.add((x>70)+':'+(y>70));
    assert.ok(footprintArea(p.polygons[0])>.25);assert.ok(p.id.startsWith('census/'));
  }
  assert.equal(quarters.size,4);
});

test('A street cuts a mapped group without deleting the buildings on either side',()=>{
  const block=building('block',10,10,8,4,{members:20}),shared=building('survey',10,10,1,1,{detailSource:'osm'});
  const buildings=mergeBuildingFootprints([shared],[block],140,140);
  const layers=emptyMapData();layers.roadLines=[{points:[[14,6],[14,19]],roadClass:'primary'}];
  const cut=clearBlockedGroups(state,buildings,layers).find(b=>b.id==='block');
  assert.equal(cut.polygons.length,2);assert.ok(cut.footprint<32);
  assert.deepEqual(polygonClipping.intersection(cut.polygons,shared.polygons),[]);
});

test('Linked models and narrow skyscrapers get first choice of individual geometry',()=>{
  const landmark=building('linked',10,10,1,1,{landmarkModel:{},detailSource:'osm'});
  const tower=building('tower',20,20,.15,.16,{height:{metres:150,source:'height'},detailSource:'osm'});
  const warehouse=building('warehouse',40,40,8,8,{detailSource:'osm'});
  const choices=prepareBuildingLod([tower,warehouse,landmark],{prominent:true,minDimension:.4,minArea:.25}).buildings;
  const ranked=limitCityFootprints(choices,12,2,state);
  assert.deepEqual(ranked.map(b=>b.id),['linked','tower']);
  assert.equal(ranked[1].height.metres,150);assert.ok(ranked[1].footprint>=.25);
});

test('An authoritative empty section removes land-use guesses only inside that section',()=>{
  const left={sw:state.renderBbox.sw,ne:{lat:.18,lng:.09}};
  const records=[building('left',10,10,2,2,{detailSource:'urban'}),building('right',100,100,2,2,{detailSource:'urban'}),
    building('mapped',11,11,1,1,{detailSource:'vector'})];
  assert.deepEqual(withoutSurveyedEstimates(state,records,[left]).map(b=>b.id),['right','mapped']);
});

test('A failed city inventory uses vector positions discarded by footprint limits; 2D stays independent',async()=>{
  const bins=locationBins(state);bins.add(19,20);bins.add(119,120);
  const vector=building('kept',50,50,2,2,{detailSource:'vector'});
  const options={buildingInventory:true,endpoints:['https://inventory-offline.test/api'],
    cityLoader:async()=>({data:{...emptyMapData(),buildings:[vector]},buildingLocations:bins.values(),source:'Test vector tiles',tiles:1}),
    request:async()=>{throw Object.assign(Error('HTTP 429'),{code:'quota'});}};
  const result=await loadMapLayers(state,options);
  assert.equal(result.data.buildings.filter(b=>b.detailSource==='census').length,2);
  assert.equal(result.status.retryBuildingDetails,true);assert.match(result.status.buildingDetailNotice,/Retry OpenStreetMap/);
  const plain=await loadMapLayers({...state,outputMode:'2d'},options);
  assert.equal(plain.status.buildingInventory,undefined);assert.ok(plain.data.buildings.every(b=>b.detailSource!=='census'));
});

test('A block beside a kerb stays attached to its observed location and clears the street',()=>{
  const bins=locationBins(state);bins.add(20,20);bins.add(80,80);
  const protectedArea=building('road edge',10,10,9.81,20);
  const real=building('existing roof',79,79,2,2);
  const isClear=coverageClearance(state,[real],{...emptyMapData(),waterAreas:[protectedArea]});
  const result=inventoryBlocks(state,{cells:bins.values(),observed:2},{
    maxPatches:10,isClear,roofAt:(x,y)=>x===80&&y===80
  });
  assert.equal(result.patches.length,1);
  assert.equal(result.coveredGroups,1);assert.equal(result.unplacedGroups,0);
  const p=result.patches[0].polygons;
  assert.equal(polygonClipping.intersection(p,protectedArea.polygons).length,0);
  assert.ok(polygonClipping.intersection(p,[[boxRing(19.99,19.99,20.01,20.01)]]).length);
});

test('An oversized survey section splits and a completed zero count is valid coverage',async()=>{
  const complete=new Set();let parent=null;
  const result=await surveyBuildingLocations(state,{signal:signal(),load:async(query,_s,_p,decode)=>{
    if(!parent){parent=query;throw Object.assign(Error('Section exceeds limit'),{code:'size',splitRecommended:true});}
    assert.notEqual(query,parent);assert.ok(!complete.has(query));complete.add(query);
    return decode(survey([]));
  }});
  assert.equal(result.observed,0);assert.equal(result.done.length,7);assert.equal(result.pending.length,0);
});

test('A surveyed building inside a park survives; a vector-only guess in that park stays excluded',()=>{
  const bins=locationBins(state);bins.add(15,15);bins.add(110,95);
  const cells=bins.values(),osm=cells[0];
  const layers=emptyMapData();layers.greenAreas=[building('park',5,5,130,130)];
  const result=inventoryBlocks(state,{cells,observed:2},{maxPatches:10,
    isClear:coverageClearance(state,[],layers),osmAnchors:new Map([[osm[0],osm]])});
  assert.equal(result.patches.length,1);
  assert.ok(result.patches[0].polygons[0][0].every(([x,y])=>x<16&&y<16));
});
