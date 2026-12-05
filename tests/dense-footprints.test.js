import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyMapData} from '../src/lib/map-parser.js';
import {loadMapLayers} from '../src/lib/map-pipeline.js';
import {mapLoadAllowance,MAP_TOTAL_TIMEOUT_MS} from '../src/lib/map-service.js';
import {regionalEndpoint,localMirror} from '../src/lib/map-providers.js';
import {surveyDenseFootprints} from '../src/lib/dense-footprints.js';

const bounds={sw:{lat:35.71,lng:139.79},ne:{lat:35.72,lng:139.80}};
const state={wMm:220,hMm:190,shape:'rect',outputMode:'3d',renderBbox:bounds,mapFeatures:{buildings:{minArea:0}},
  loadLayers:{terrain:false,water:false,green:false,rivers:false,roads:false,buildings:true,labels:false}};

const roof=id=>{
  const x=139.7901+(id%60)*.00016,y=35.7101+Math.floor((id-1)/60)*.00016;
  const geometry=[[0,0],[.00008,0],[.00008,.00008],[0,.00008],[0,0]].map(([dx,dy])=>({lon:x+dx,lat:y+dy}));
  return {id,type:'way',tags:{building:'yes'},geometry};
};

test('Dense 3D selection keeps printable originals beyond 3,000 and resumes only geometry missing on every mirror',async()=>{
  const ways=Array.from({length:3600},(_,i)=>roof(i+1));
  const relation={id:3500,type:'relation',tags:{type:'multipolygon',building:'yes'},members:[{type:'way',role:'outer',ref:7,geometry:roof(7).geometry}]};
  const providers=['https://first.dense.fixture','https://second.dense.fixture','https://third.dense.fixture'];
  const missing=3437;
  const attempted=[],geometryCounts=new Map(),pages=[],inventoryHosts=[];
  let queries=0,areas=0,recovered=false;
  const options={endpoints:providers,cityLoader:async()=>({source:'Vector test tiles',tiles:1,data:emptyMapData()}),
    request:async(q,o)=>{
      queries++;
      const host=o.endpoints[0];o.onSuccess?.(host);
      if(q.includes('out ids')){
        const cursor=q.match(/way\.roofs\(if:id\(\)>(\d+)\)/);
        pages.push(Number(cursor[1]));
        inventoryHosts.push(host);
        if(pages.length===1)return {elements:[]}; // A lagging mirror already contradicted by 801 surveyed roofs.
        const ids=ways.slice(Number(cursor[1]),Number(cursor[1])+1025).map(({type,id})=>({type,id}));
        if(q.includes('relation.roofs'))ids.push({id:relation.id,type:'relation'});
        return {elements:ids};
      }
      if(q.includes('(id:')){
        const ids=q.match(/way\(id:([\d,]+)\)/)?.[1].split(',').map(Number)??[];
        const elements=ids.map(id=>{
          geometryCounts.set(id,(geometryCounts.get(id)??0)+1);
          if(id===missing){attempted.push(host);if(!recovered)return {type:'way',id};}
          return ways[id-1];
        });
        if(q.includes('relation(id:3500)'))elements.push(relation);
        return {elements};
      }
      return {elements:++areas<=2?ways.slice(0,801):ways.slice(0,3)};
    }};
  const first=await loadMapLayers(state,options);
  assert.deepEqual(pages,[0,0,1024,2048,3072]);
  assert.notEqual(inventoryHosts[0],inventoryHosts[1]);
  assert.equal(geometryCounts.has(801),false,'A footprint supplied by the first query should never be downloaded again');
  assert.equal(geometryCounts.get(3500),1);
  assert.equal(new Set(attempted).size,3);
  assert.equal(first.status.footprintSurvey.records,3600);
  assert.equal(first.status.footprintSurvey.pending.length,1);
  assert.deepEqual(first.status.footprintSurvey.pending[0].refs,[missing]);
  assert.equal(first.status.retryBuildingDetails,true);
  assert.equal(first.data.buildings.filter(b=>b.detailSource==='osm').length,3600);
  const before=queries;
  recovered=true;
  const final=await loadMapLayers(state,{...options,previous:first});
  assert.equal(queries-before,1);
  assert.equal(final.data.buildings.filter(b=>b.detailSource==='osm').length,3601);
  assert.equal(final.status.footprintSurvey.records,3601,'A way and a relation can have the same OSM ID');
  assert.deepEqual(final.status.footprintSurvey.pending,[]);
  assert.deepEqual(final.status.footprintSurvey.seen,[]);
  assert.equal(final.status.retryBuildingDetails,false);
  assert.equal(final.status.buildingDetailNotice,null);
  assert.equal(final.status.error,null);
});

test('A quota or exhausted data allowance preserves outstanding geographic sections',async()=>{
  const budget={bytes:0,maxBytes:1024},common={bounds,budget,signature:'region',previous:null,seed:[],limit:800,
    query:extent=>JSON.stringify(extent),parallel:1,mirrorCount:1,signal:new AbortController().signal,
    accept(){},publish(){},report(){}};
  const visited=[];
  const first=await surveyDenseFootprints({...common,load:async q=>{
    visited.push(q);
    if(visited.length===2)throw new Error('HTTP 429 rate limit exceeded');
    return {elements:[roof(90)],provider:0};
  }});
  assert.equal(visited.length,2);assert.equal(first.pending.length,3);assert.match(first.reason,/429/);
  const resumed=[];
  const partial=await surveyDenseFootprints({...common,previous:first,load:async q=>{
    resumed.push(q);budget.bytes=budget.maxBytes;return {elements:[],provider:0};
  }});
  assert.equal(resumed.length,1);assert.ok(!resumed.includes(visited[0]));
  assert.equal(partial.records,1);assert.equal(partial.pending.length,2);assert.match(partial.reason,/download allowance/);
});

test('Cancelling concurrent sections keeps successful geometry and visits only the unfinished sections on retry',async()=>{
  const controller=new AbortController(),successful=[],visited=[];
  const common={bounds,signature:'cancel',seed:[],limit:800,query:JSON.stringify,parallel:2,mirrorCount:2,
    budget:{bytes:0,maxBytes:2048},publish(){},report(){},accept:rows=>successful.push(...rows)};
  const first=await surveyDenseFootprints({...common,signal:controller.signal,load:async q=>{
    visited.push(q);
    if(visited.length===2){controller.abort();throw controller.signal.reason;}
    return {elements:[roof(10)],provider:0};
  }});
  assert.match(first.reason,/interrupted/);
  assert.equal(first.records,1);assert.deepEqual(first.seen,[10]);assert.equal(first.pending.length,3);
  const again=[];
  const final=await surveyDenseFootprints({...common,previous:first,signal:new AbortController().signal,load:async q=>{
    again.push(q);return {elements:[roof(10),roof(20)],provider:1};
  }});
  assert.equal(again.length,3);assert.ok(!again.includes(visited[0]));
  assert.deepEqual(successful.map(el=>el.id),[10,20]);assert.equal(final.records,2);assert.equal(final.pending.length,0);
});

test('3D buildings receive a longer time window and regional mirrors stay inside their areas',()=>{
  assert.equal(mapLoadAllowance('3d',{buildings:true}),480000);
  assert.equal(mapLoadAllowance('3d',{buildings:true},{dense:true}),120000);
  assert.equal(mapLoadAllowance('3d',{buildings:true},{dense:true,continuation:true}),480000);
  assert.equal(mapLoadAllowance('3d',{buildings:false}),MAP_TOTAL_TIMEOUT_MS);
  assert.equal(mapLoadAllowance('2d',{buildings:true}),MAP_TOTAL_TIMEOUT_MS);
  assert.equal(mapLoadAllowance('2d',{buildings:false},{dense:true}),120000);
  const box=(lat,lng)=>({sw:{lat,lng},ne:{lat:lat+.02,lng:lng+.02}});
  assert.match(regionalEndpoint(box(41.89,12.49)),/dresel/);
  assert.match(localMirror(box(4.60,-74.08)),/osm\.lat/);
  assert.match(localMirror(box(37.53,-77.44)),/maprva/);
  assert.equal(localMirror({sw:{lat:37.53,lng:-77.44},ne:{lat:40,lng:-74}}),null);
  assert.equal(localMirror(box(52.51,13.35)),null);
});
