import test from 'node:test';
import assert from 'node:assert/strict';
import init from 'manifold-3d';
import JSZip from 'jszip';
import {decodeLandmarkMesh,loadLandmarkModels,landmarkQuery} from '../src/lib/landmark-models.js';
import {splitArea} from '../src/lib/area-plan.js';
import {loadMapLayers} from '../src/lib/map-pipeline.js';
import {buildModel,defaultModel} from '../src/lib/model.js';
import {buildQuickModel} from '../src/lib/quick-model.js';
import {exportModel} from '../src/lib/model-export.js';
import {readParts} from './read-3mf-parts.js';

const engine=await init();engine.setup();
const state={wMm:200,hMm:140,shape:'rect',outputMode:'3d',renderBbox:{sw:{lat:1,lng:1},ne:{lat:1.002,lng:1.002}},
  terrainData:{cols:2,rows:2,h:[0,0,0,0],delta:0},mapFeatures:{buildings:{minArea:.04}},
  loadLayers:{terrain:false,buildings:true,roads:false,water:false,green:false,rivers:false,labels:false}};

function pyramidGlb(open=false){
  const vertices=Float32Array.of(-5,0,-3,5,0,-3,5,0,3,-5,0,3,0,10,0);
  const base=open?[]:[0,1,2,0,2,3];
  const indices=Uint16Array.of(...base,1,0,4,2,1,4,3,2,4,0,3,4);
  const bin=Buffer.concat([Buffer.from(vertices.buffer),Buffer.from(indices.buffer)]);
  const gltf={asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],nodes:[{mesh:0}],
    meshes:[{primitives:[{attributes:{POSITION:0},indices:1}]}],buffers:[{byteLength:bin.length}],
    bufferViews:[{buffer:0,byteLength:vertices.byteLength},{buffer:0,byteOffset:vertices.byteLength,byteLength:indices.byteLength}],
    accessors:[{bufferView:0,componentType:5126,count:5,type:'VEC3',min:[-5,0,-3],max:[5,10,3]},
      {bufferView:1,componentType:5123,count:indices.length,type:'SCALAR'}]};
  const json=Buffer.from(JSON.stringify(gltf)),padded=Buffer.alloc(Math.ceil(json.length/4)*4,32);
  json.copy(padded);
  const header=Buffer.alloc(20),binHeader=Buffer.alloc(8);
  [0x46546c67,2,28+padded.length+bin.length,padded.length,0x4e4f534a].forEach((n,i)=>header.writeUInt32LE(n,i*4));
  binHeader.writeUInt32LE(bin.length,0);binHeader.writeUInt32LE(0x004e4942,4);
  return Buffer.concat([header,padded,binHeader,bin]);
}

test('An open landmark surface is reconstructed as a closed printable mesh',async()=>{
  const mesh=await decodeLandmarkMesh(pyramidGlb(true),()=>engine);
  assert.equal(mesh.reconstructed,true);
  const solid=new engine.Manifold(new engine.Mesh({numProp:3,vertProperties:Float32Array.from(mesh.v.flat()),triVerts:Uint32Array.from(mesh.t.flat())}));
  try{assert.equal(solid.status(),'NoError');assert.ok(solid.volume()>0);}finally{solid.delete();}
});

const berlin={...state,renderBbox:{sw:{lat:52.338,lng:13.088},ne:{lat:52.676,lng:13.762}}};
const whole=landmarkQuery(berlin.renderBbox);
const quarters=splitArea(berlin.renderBbox,4);
const noNearby=async()=>({elements:[]});
const findLinks=(lookup,extra={})=>loadLandmarkModels(berlin,{
  signal:new AbortController().signal,budget:{bytes:0,maxBytes:32768},nearbySearch:noNearby,lookup,...extra
});

test('Berlin citywide size limits and gateway timeouts cover all four quadrants',async()=>{
  for(const failure of ['response exceeds size limit','mirror: HTTP 504']){
    const queries=[];
    const result=await findLinks(async query=>{
      queries.push(query);
      if(query===whole)throw new Error(failure);
      return {elements:[]};
    });
    assert.deepEqual(queries,[whole,...quarters.map(landmarkQuery)]);
    assert.deepEqual(result.coverage,{percent:100,found:0});
    assert.equal(result.retryable,false);
    assert.deepEqual(result.warnings,[]);
  }
});

test('Only the dense quadrant is split again; retry visits only its missing leaf and preserves the model',async()=>{
  const dense=landmarkQuery(quarters[3]),leaves=splitArea(quarters[3],4).map(landmarkQuery);
  // A feature on a section boundary can be returned by both neighbors.
  const link={type:'node',id:100,tags:{'3dmr':'9300002',name:'Boundary landmark',height:'300'},lat:52.43,lon:13.425};
  const requested=[];
  let downloads=0;
  const resources={getEngine:()=>engine,fetchImpl:async()=>{downloads++;return new Response(pyramidGlb());}};
  const first=await findLinks(async query=>{
    requested.push(query);
    if(query===whole||query===dense)throw Error('Overpass query timed out');
    if(query===leaves[0])throw Error('No response from provider');
    return {elements:quarters.slice(0,2).map(landmarkQuery).includes(query)?[link]:[]};
  },resources);
  assert.deepEqual(requested,[whole,...quarters.map(landmarkQuery),...leaves]);
  assert.equal(first.coverage.percent,93);
  assert.equal(first.coverage.found,1);
  assert.equal(first.models.length,1);
  assert.equal(first.retryable,true);
  assert.match(first.warnings[0],/93%.*No response.*Retry/);
  const retried=[];
  const second=await findLinks(async query=>{
    retried.push(query);return {elements:[]};
  },{...resources,previous:structuredClone(first.coverage)});
  assert.deepEqual(retried,[leaves[0]]);
  assert.deepEqual(second.coverage,{percent:100,found:1});
  assert.equal(second.models[0].id,'node/100');
  assert.equal(downloads,1);
});

test('Quotas, exhausted byte budgets and transport outages do not trigger subdivisions',async()=>{
  for(const error of [Error('HTTP 429 rate limit exceeded'),Error('Map download budget reached'),Object.assign(Error('response exceeds the data budget'),{code:'size',splitRecommended:false}),Object.assign(Error('request timed out'),{code:'timeout',splitRecommended:false}),Error('HTTP 502')]){
    let requests=0;
    const result=await findLinks(async()=>{requests++;throw error;});
    assert.equal(requests,1);
    assert.equal(result.coverage.percent,0);
    assert.equal(result.retryable,true);
    assert.ok(result.warnings[0].includes(error.message));
  }
});

test('Subdivision stays bounded, cancellation retains outstanding sections, and a new frame starts fresh',async()=>{
  let count=0;
  const limited=await findLinks(async()=>{count++;throw Error('response exceeds size limit');});
  assert.equal(count,21);
  assert.equal(limited.coverage.pending.length,64);
  assert.equal(limited.coverage.percent,0);
  assert.match(limited.warnings[0],/request limit/);
  const controller=new AbortController();
  const cancelled=await findLinks(async()=>{
    controller.abort();throw controller.signal.reason;
  },{signal:controller.signal});
  assert.equal(cancelled.coverage.pending.length,1);
  let query;
  const next=await loadLandmarkModels(state,{previous:limited.coverage,nearbySearch:noNearby,signal:new AbortController().signal,
    budget:{bytes:0,maxBytes:1024},lookup:async q=>{query=q;return {elements:[]};}});
  assert.equal(query,landmarkQuery(state.renderBbox));
  assert.deepEqual(next.coverage,{percent:100,found:0});
});

test('OSM-linked geometry replaces its footprint in 3D and carries source credits into exports',async()=>{
  const elements=[{type:'way',id:7,tags:{building:'yes',name:'Test monument','3dmr':'9300001',height:'20 m'},
    geometry:[[1.0009,1.0009],[1.0011,1.0009],[1.0011,1.0011],[1.0009,1.0011],[1.0009,1.0009]].map(([lon,lat])=>({lon,lat}))}];
  let downloads=0,lookups=0;
  const landmarkLoader=(state,options)=>loadLandmarkModels(state,{...options,nearbySearch:noNearby,getEngine:()=>engine,
    fetchImpl:async url=>{
      downloads++;
      assert.equal(url,'https://3dmr.eu/api/model/9300001');
      return new Response(pyramidGlb());
    }});
  const options={landmarkLoader,request:async query=>{
    if(query.includes('["3dmr"]'))lookups++;
    return {elements};
  }};
  const drawing=await loadMapLayers({...state,outputMode:'2d'},options);
  assert.equal(lookups,0);
  assert.equal(drawing.data.buildings[0].landmarkModel,undefined);

  const result=await loadMapLayers(state,options);
  assert.equal(lookups,1);
  assert.equal(downloads,1);
  assert.equal(result.data.buildings.length,1);
  assert.equal(result.data.buildings[0].landmarkModel.mesh.t.length,6);
  const render={...state,osmData:result.data,mapSource:result.status.source};
  const settings={...defaultModel(),terrain:false,roads:false,water:false,width:200,resolution:40};
  assert.equal(buildQuickModel(engine,render,settings).landmarkCount,1);
  const model=await buildModel(engine,render,settings);
  assert.equal(model.landmarkCount,1);
  assert.match(model.credits,/3D Model Repository.*\/9300001/);
  const zip=await JSZip.loadAsync(await (await exportModel(model,'3mf')).blob.arrayBuffer());
  assert.match(await zip.file('3D/3dmodel.model').async('string'),/3D Model Repository.*\/9300001/);
  assert.match(await (await exportModel(model,'obj')).blob.text(),/3D Model Repository/);
  assert.match(await (await exportModel(model,'stl')).blob.slice(0,80).text(),/3dmr\.eu/);

  const unavailable=await loadMapLayers(state,{...options,landmarkLoader:async()=>{throw Error('Service timed out');}});
  assert.equal(unavailable.data.buildings.length,1);
  assert.equal(unavailable.data.buildings[0].landmarkModel,undefined);
  assert.match(unavailable.status.landmarkNotice,/timed out/);
  assert.equal(unavailable.status.error,null);
});

test('A second landmark pass fills only the failed city section within the same load',async()=>{
  const missing=landmarkQuery(quarters[2]),seen=[];
  const result=await findLinks(async query=>{
    seen.push(query);
    if(query===whole)throw new Error('response exceeds size limit');
    if(query===missing&&seen.filter(q=>q===query).length===1)throw Object.assign(new Error('HTTP 502'),{retryEndpoints:['https://mirror.fixture']});
    return {elements:[]};
  },{deadline:Date.now()+60000});
  assert.deepEqual(seen,[whole,...quarters.map(landmarkQuery),missing]);
  assert.deepEqual(result.coverage,{percent:100,found:0});
  assert.deepEqual(result.warnings,[]);
});

test('Linked meshes retry a disconnected transfer without repeating discovery or permanent failures',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1800000000000});
  let queries=0;
  const attempts=[],waiting=Promise.withResolvers();
  const links=[93,94].map((id,i)=>({type:'node',id,lat:52.43,lon:13.425+i*.01,
    tags:{'3dmr':String(9310000+id),name:'Test landmark '+id,height:'300'}}));
  const job=findLinks(async()=>{queries++;return {elements:links};},{deadline:Date.now()+30000,getEngine:()=>engine,
    progress:message=>{if(message.startsWith('Retrying'))waiting.resolve();},
    fetchImpl:async url=>{
      const id=url.split('/').at(-1);
      attempts.push(id);
      if(id==='9310093')return new Response(null,{status:404});
      if(attempts.length===2)throw new TypeError('Connection interrupted');
      return new Response(pyramidGlb());
    }});
  await waiting.promise;
  t.mock.timers.tick(1500);
  const result=await job;
  assert.equal(queries,1);
  assert.deepEqual(attempts,['9310093','9310094','9310094']);
  assert.deepEqual(result.models.map(model=>model.id),['node/94']);
  assert.equal(result.retryable,false);
  assert.match(result.warnings.join(' '),/HTTP 404/);
});

test('A real catalog tower keeps its antenna, observation sphere and shaft in the exported city-size Buildings part',async()=>{
  const {readFile}=await import('node:fs/promises');
  const {nearbyLandmarks}=await import('../src/lib/landmark-catalog.js');
  const calls=[];
  const frame={...berlin,shape:'rect',wMm:240,hMm:200};
  const asset=await readFile(new URL('./fixtures/berlin-fernsehturm-far.glb',import.meta.url));
  const fetchImpl=async url=>{
    calls.push(url);
    if(url.endsWith('/search/full'))return Response.json([]);
    if(url.endsWith('/berlin-fernsehturm-far.glb'))return new Response(asset);
    return new Response(null,{status:404});
  };
  const result=await loadMapLayers(frame,{
    previous:{data:{buildings:[],roadLines:[],waterAreas:[],waterLines:[],greenAreas:[],labels:[]},status:{completed:['buildings'],loaded:true,retryLandmarks:true}},
    request:async()=>({elements:[]}),landmarkLoader:(s,o)=>loadLandmarkModels(s,{...o,getEngine:()=>engine,nearbySearch:nearbyLandmarks,fetchImpl})
  });
  assert.equal(result.status.landmarkCoverage.found,0);
  assert.ok(calls.some(url=>url.endsWith('/berlin-fernsehturm-far.glb')));
  const tower=result.data.buildings.find(b=>b.name==='Berlin Fernsehturm');
  assert.ok(tower.landmarkModel.mesh.t.length>1000);
  const render={...frame,osmData:result.data,mapSource:result.status.source};
  const settings={...defaultModel(),terrain:false,roads:false,water:false,width:240,resolution:40};
  assert.equal(buildQuickModel(engine,render,settings).landmarkCount,1);
  const model=await buildModel(engine,render,settings);
  assert.equal(model.landmarkFallbacks,0);assert.equal(model.landmarkCount,1);
  const parts=await readParts(engine,model);
  const shells=parts.get('Buildings').decompose();
  try{
    assert.equal(parts.get('Buildings').status(),'NoError');
    assert.equal(shells.length,1,'the exported antenna and observation deck must join the shaft');
  }finally{
    shells.forEach(shell=>shell.delete());
    parts.forEach(part=>part.delete());
  }
  const zip=await JSZip.loadAsync(await (await exportModel(model,'3mf')).blob.arrayBuffer());
  const xml=await zip.file('3D/3dmodel.model').async('string');
  assert.match(xml,/Codriver.*creativecommons.org/);
  const object=xml.split('<object ').find(o=>o.match(/^[^>]*name="Buildings"/));
  const points=Array.from(object.matchAll(/<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"/g),m=>m.slice(1).map(Number));
  const top=Math.max(...points.map(p=>p[2])),low=Math.min(...points.map(p=>p[2]));
  const widthAt=(lo,hi)=>{
    const xs=points.filter(p=>{const h=(p[2]-low)/(top-low);return h>=lo && h<=hi;}).map(p=>p[0]);
    assert.ok(xs.length);return Math.max(...xs)-Math.min(...xs);
  };
  const sphere=widthAt(.50,.65);
  assert.ok(sphere>=.39 && sphere<.41);
  assert.ok(widthAt(.07,.45)<sphere*.8);
  assert.ok(widthAt(.83,1)<sphere*.4);
});

test('A known catalog mesh is published while both remote landmark searches are pending',async()=>{
  const {readFile}=await import('node:fs/promises');
  const asset=await readFile(new URL('./fixtures/berlin-fernsehturm-far.glb',import.meta.url));
  const osm=Promise.withResolvers(),nearby=Promise.withResolvers(),published=Promise.withResolvers();
  const frame={...berlin,shape:'rect',wMm:240,hMm:200};
  const job=loadLandmarkModels(frame,{
    lookup:()=>osm.promise,signal:new AbortController().signal,deadline:Date.now()+30000,
    budget:{bytes:0,maxBytes:65536},getEngine:()=>engine,onModels:published.resolve,
    fetchImpl:async url=>{
      if(url.endsWith('/search/full'))return nearby.promise;
      if(url.endsWith('/berlin-fernsehturm-far.glb'))return new Response(asset);
      return new Response(null,{status:404});
    }
  });
  const first=await Promise.race([published.promise,new Promise((_,reject)=>{
    setTimeout(()=>reject(new Error('Known model waited for remote discovery')),3000).unref();
  })]);
  assert.equal(first[0].name,'Berlin Fernsehturm');
  osm.resolve({elements:[]});
  nearby.resolve(Response.json([]));
  const result=await job;
  assert.equal(result.models.filter(model=>model.name==='Berlin Fernsehturm').length,1);
});

test('Repository location search accepts only georeferenced models inside the selected frame',async()=>{
  const {nearbyLandmarks}=await import('../src/lib/landmark-catalog.js');
  const rows=[[75,1.001,1.001,'Mesh by location'],[77,6,6,'Elsewhere'],['bad',1.001,1.001,'Invalid']];
  const result=await nearbyLandmarks(state,{signal:new AbortController().signal,budget:{bytes:0,maxBytes:10000},fetchImpl:async(url,init)=>{
    const req=new Request(url,init);
    assert.match(req.headers.get('Content-Type'),/^text\/plain/);
    assert.deepEqual((await req.json()).format,['id','latitude','longitude','title']);
    return Response.json(rows);
  }});
  assert.deepEqual(result.elements.map(e=>[e.type,e.id]),[['repository',75]]);
});

test('Malformed repository locations stay retryable and warm empty searches expire at their original time',async t=>{
  const {nearbyLandmarks}=await import('../src/lib/landmark-catalog.js');
  const frame={...state,renderBbox:{sw:{lat:33,lng:8},ne:{lat:33.02,lng:8.02}}};
  let now=Date.now(),calls=0;
  t.mock.method(Date,'now',()=>now);
  const run=()=>nearbyLandmarks(frame,{signal:new AbortController().signal,budget:{bytes:0,maxBytes:10000},
    fetchImpl:async()=>Response.json(++calls===1?[[13,181,-200,'invalid']]:[])});
  assert.match((await run()).warning,/unusable coordinates/);
  assert.equal((await run()).warning,undefined);
  now+=86400000-1000;
  assert.deepEqual((await run()).elements,[]);
  assert.equal(calls,2);
  now+=2000;
  assert.deepEqual((await run()).elements,[]);
  assert.equal(calls,3);
});

test('An OSM placement and slightly offset catalog copies resolve to one mesh while neighboring landmarks survive',async()=>{
  const linked={type:'node',id:501,lat:1.001,lon:1.001,tags:{'3dmr':'9300733',height:'20',name:'Tour'}};
  const directory=[
    {type:'repository',id:9300733,lat:1.00101,lon:1.00101,tags:{'3dmr':'9300733',height:'20',name:'Tower'}},
    {type:'codriver',id:'test-tower',lat:1.00101,lon:1.00101,tags:{height:'20',name:'Tower'}},
    {type:'node',id:502,lat:1.0017,lon:1.0017,tags:{'3dmr':'9300733',height:'20',name:'Other tower'}}
  ];
  const result=await loadLandmarkModels(state,{lookup:async()=>({elements:[linked]}),nearbySearch:async()=>({elements:directory}),
    signal:new AbortController().signal,budget:{bytes:0,maxBytes:90000},getEngine:()=>engine,fetchImpl:async()=>new Response(pyramidGlb())});
  assert.deepEqual(result.models.map(m=>m.id),['node/501','node/502']);
});
