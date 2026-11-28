import test from 'node:test';
import assert from 'node:assert/strict';
import init from 'manifold-3d';
import JSZip from 'jszip';
import {decodeLandmarkMesh,loadLandmarkModels} from '../src/lib/landmark-models.js';
import {loadMapLayers} from '../src/lib/map-pipeline.js';
import {buildModel,defaultModel} from '../src/lib/model.js';
import {buildQuickModel} from '../src/lib/quick-model.js';
import {exportModel} from '../src/lib/model-export.js';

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

test('Whole-city landmark size and gateway failures retry the city center',async()=>{
  const city={...state,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}}};
  for(const rejection of ['Response exceeds size limit','Mirror: HTTP 504']){
    const queries=[];
    const result=await loadLandmarkModels(city,{
      signal:new AbortController().signal,budget:{bytes:0,maxBytes:1024},
      lookup:async(query,_signal,_progress,options)=>{
        queries.push(query);
        if(queries.length===1){
          assert.equal(options.retryTransient,true);
          throw new Error(rejection);
        }
        assert.equal(options.retryTransient,false);
        return {elements:[]};
      }
    });
    assert.equal(queries.length,2);
    assert.match(queries[0],/52\.34,13\.09,52\.68,13\.76/);
    assert.doesNotMatch(queries[1],/52\.34,13\.09,52\.68,13\.76/);
    assert.equal(result.retryable,true);
    assert.match(result.warnings[0],/city center/);
  }
});

test('OSM-linked geometry replaces its footprint in 3D and carries source credits into exports',async()=>{
  const elements=[{type:'way',id:7,tags:{building:'yes',name:'Test monument','3dmr':'9300001',height:'20 m'},
    geometry:[[1.0009,1.0009],[1.0011,1.0009],[1.0011,1.0011],[1.0009,1.0011],[1.0009,1.0009]].map(([lon,lat])=>({lon,lat}))}];
  let downloads=0,lookups=0;
  const landmarkLoader=(state,options)=>loadLandmarkModels(state,{...options,getEngine:()=>engine,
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
