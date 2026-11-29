import test from 'node:test';
import assert from 'node:assert/strict';
import init from 'manifold-3d';
import {buildModel,defaultModel} from '../src/lib/model.js';
import {buildQuickModel} from '../src/lib/quick-model.js';
import {manifoldMesh} from '../src/lib/mesh.js';
import {metresPerPrintMm} from '../src/lib/print-detail.js';
import {boxRing} from '../src/lib/building-shapes.js';
import {parseMapStage} from '../src/lib/map-parser.js';
import {stitchTileWater} from '../src/lib/city-tiles.js';
import {waterElevation} from '../src/lib/water-elevation.js';
import {readParts} from './read-3mf-parts.js';
import {waterDrawingOutlines} from '../src/lib/water-outlines.js';

const engine=await init();engine.setup();
const frame={wMm:100,hMm:100,shape:'rect',renderBbox:{sw:{lng:0,lat:0},ne:{lng:.01,lat:.01}}};
const settings={...defaultModel(),width:100,resolution:40,water:true,buildings:false,green:false,roads:false,rivers:false,base:4};
const dem={rows:2,cols:2,min:100,delta:100,h:[0,100,0,100]};
const rect=(x,y,X,Y,level)=>({polygons:[[boxRing(x,y,X,Y)]],...(level===undefined?{}:{waterLevelM:level})});
const near=(actual,expected,tolerance=.0005)=>assert.ok(Math.abs(actual-expected)<tolerance,`${actual} should equal ${expected}`);
const part=(result,name)=>manifoldMesh(engine,result.parts.find(p=>p.name===name).mesh);
const hits=(solid,x,y)=>solid.rayCast([x,100-y,-1],[x,100-y,100]).map(h=>h.position[2]);

function visibleFace(mesh,x,y){
  let visible;
  for(const [i,face] of mesh.t.entries()){
    const [a,b,c]=face.map(id=>mesh.v[id]);
    const det=(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
    if(det<=1e-8)continue;
    const u=((x-a[0])*(c[1]-a[1])-(100-y-a[1])*(c[0]-a[0]))/det;
    const v=((b[0]-a[0])*(100-y-a[1])-(b[1]-a[1])*(x-a[0]))/det;
    if(u<0||v<0||u+v>1)continue;
    const height=a[2]+u*(b[2]-a[2])+v*(c[2]-a[2]);
    if(!visible||height>visible.height)visible={height,color:mesh.colors[i]};
  }
  return visible;
}

test('Steep shorelines blend to the lake datum in the preview and in the printable terrain',async()=>{
  const lake=rect(40,18,75,82,145);
  lake.polygons[0].push(boxRing(52,30,64,65).reverse());
  const area={...frame,terrainData:dem,osmData:{waterAreas:[lake]}};
  const config={...settings,base:2,resolution:80,relief:400};
  const terrainScale=config.relief/100/metresPerPrintMm(frame.renderBbox,100);
  const level=config.base+45*terrainScale;
  const preview=buildQuickModel(engine,area,config).mesh;
  const parts=await readParts(engine,await buildModel(engine,area,config));
  try{
    const water=parts.get('Water'),ground=parts.get('Terrain');
    for(const y of [33.21,49.37,73.15]){
      near(hits(water,45,y).at(-1),level);
      near(hits(water,45,y)[0],level-1);
      assert.equal(visibleFace(preview,45,y)?.color,'#6A9EA9');
      for(const x of [39.99,75.01]){
        near(hits(ground,x,y).at(-1),level,1.25);
        near(visibleFace(preview,x,y)?.height,level,1.25);
      }
    }
    assert.equal(hits(water,58,49.37).length,0);
    near(hits(ground,58,49.37).at(-1),config.base+58*terrainScale);
    near(hits(ground,86,49.37).at(-1),config.base+86*terrainScale);
  }finally{
    for(const solid of parts.values())solid.delete();
  }
});

test('Mapped water levels survive OSM parsing and tile stitching, including sea level and signed elevations',()=>{
  const coords=[{lat:.002,lon:.002},{lat:.002,lon:.008},{lat:.008,lon:.008},{lat:.008,lon:.002},{lat:.002,lon:.002}];
  const data=parseMapStage([{type:'way',id:5,tags:{natural:'water',ele:'-25 m'},geometry:coords}],frame,'water');
  assert.equal(data.waterAreas[0].waterLevelM,-25);
  assert.equal(waterElevation({ele:'100 ft'}).waterLevelM,30.48);
  assert.equal(waterElevation({depth:'40'}).waterLevelM,undefined);
  assert.equal(waterElevation({ele:'unknown'}).waterLevelM,undefined);
  assert.deepEqual(waterElevation({class:'ocean'}),{waterLevelM:0});
  assert.deepEqual(waterElevation({water:'lake',place:'sea',ele:'-28'}),{waterLevelM:-28});
  const stitched=stitchTileWater([rect(0,0,5,5,0),rect(0,0,5,5),rect(5,0,10,5,0)]);
  assert.equal(stitched.length,1);assert.equal(stitched[0].waterLevelM,0);
});

test('OSM river polygons retain their type, including legacy riverbanks and area-tagged canals',()=>{
  const geometry=[{lat:0,lon:0},{lat:0,lon:.008},{lat:.008,lon:.008},{lat:.008,lon:0},{lat:0,lon:0}];
  for(const tags of [{water:'river',ele:'750'},{waterway:'riverbank'},{natural:'water',water:'stream'},{waterway:'canal',area:'yes'}]){
    const data=parseMapStage([{type:'way',id:7,tags,geometry}],frame);
    assert.equal(data.waterAreas[0].waterProfile,'flowing');
    assert.equal(data.waterAreas[0].waterLevelM,undefined);
    assert.equal(data.waterLines.length,0);
  }
  const channel={waterway:'river',water:'river'};
  for(const [line,expected] of [[geometry,0],[geometry.slice(0,3),1]]){
    const data=parseMapStage([{type:'way',id:8,tags:channel,geometry:line}],frame,'rivers');
    assert.equal(data.waterLines.length,expected);
  }
  const river=(x,X)=>({...rect(x,10,X,80),waterProfile:'flowing'});
  const stitched=stitchTileWater([river(20,55),river(55,80),rect(25,10,45,80),rect(75,10,95,80,0)]);
  assert.equal(stitched.length,2);
  const reach=stitched.find(r=>r.waterProfile==='flowing');
  assert.equal(Math.min(...reach.polygons.flat(2).map(p=>p[0])),20);
  assert.equal(Math.max(...reach.polygons.flat(2).map(p=>p[0])),75);
  const outlines=waterDrawingOutlines(stitched);
  assert.equal(outlines.length,1);
  assert.equal(outlines[0].polygons[0].length,1);
  assert.ok(outlines[0].polygons[0][0].every(([x])=>x===20||x===95));
});

test('Quick preview and reopened 3MF keep a sloping river between a level lake and sea',async()=>{
  const flowing={...rect(24,12,78,62),waterProfile:'flowing'};
  const lake=rect(4,12,26,62,72),sea=rect(73,12,96,62,0);
  const heightData={...dem,min:0,h:[100,0,100,0]};
  const scale=1/metresPerPrintMm(frame.renderBbox,100);
  // The unclassified duplicate and overlapping banks represent different providers.
  // Exercise a single river too, where no horizontal caps need to be generated.
  for(const records of [[flowing,lake,sea,rect(30,12,68,62)],[flowing]]){
    const area={...frame,terrainData:heightData,osmData:{waterAreas:records}};
    const probes=[[32.25,67.75],[66.25,33.75]];
    if(records.length>1)probes.push([12.25,72],[25.25,72],[75.25,0],[88.25,0]);
    const y=41.375,quick=buildQuickModel(engine,area,settings).mesh;
    const parts=await readParts(engine,await buildModel(engine,area,settings));
    try{
      for(const [x,relative] of probes){
        const z=settings.base+relative*scale;
        const crossing=hits(parts.get('Water'),x,y);
        assert.equal(crossing.length,2);
        near(crossing[1],z);near(crossing[0],z-1);
        near(hits(parts.get('Terrain'),x,y).at(-1),crossing[0]);
        const visible=visibleFace(quick,x,y);
        assert.equal(visible?.color,'#6A9EA9');
        near(visible.height,z,.005);
      }
    }finally{for(const solid of parts.values())solid.delete();}
  }
});

test('Connected tile fragments share a lake datum through a bridge; a second reservoir keeps its own level',async()=>{
  const area={...frame,terrainData:dem,osmData:{waterAreas:[
    rect(5,10,25,50,115),rect(25,10,45,50),rect(55,10,90,50,180)],
    roadLines:[[[3,30],[96,30]]]}};
  const config={...settings,roads:true,relief:200};
  const z=m=>config.base+(m-dem.min)*2/metresPerPrintMm(frame.renderBbox,100);
  const result=await buildModel(engine,area,config),water=part(result,'Water'),roads=part(result,'Roads'),base=part(result,'Terrain');
  try{
    for(const [x,m] of [[10,115],[40,115],[62,180],[82,180]]){
      const w=hits(water,x,20);
      assert.equal(w.length,2);near(w[1],z(m));near(w[0],z(m)-1);
      near(hits(base,x,20).at(-1),w[0]);near(hits(roads,x,30).at(-1),z(m)+.25);
    }
    for(const resolution of [40,160]){
      const quick=buildQuickModel(engine,area,{...config,resolution}).mesh;
      const surfaces=quick.t.filter((_,i)=>quick.colors[i]==='#6A9EA9');
      assert.ok(surfaces.length);
      const seen=new Set();
      for(const face of surfaces){
        const [a,b,c]=face.map(i=>quick.v[i]);
        if((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])<=1e-8)continue;
        const metres=a[0]<50?115:180;
        for(const p of [a,b,c])near(p[2],z(metres));
        seen.add(metres);
      }
      assert.equal(seen.size,2);
    }
  }finally{water.delete();roads.delete();base.delete();}
});

test('Each untagged lake estimates one level from its own shoreline; islands and isolated terrain spikes cannot set it',async()=>{
  const lake=rect(10,20,40,60);
  lake.polygons[0].push(boxRing(21,35,29,44).reverse());
  const cols=101,h=Float32Array.from({length:cols*cols},(_,i)=>i%cols);
  for(let y=32;y<47;y++)for(let x=19;x<32;x++)h[y*cols+x]=250;
  const area={...frame,terrainData:{...dem,rows:cols,cols,delta:250,h},osmData:{waterAreas:[lake,rect(60,20,90,60)]}};
  const model=await buildModel(engine,area,settings),water=part(model,'Water'),ground=part(model,'Terrain'),fused=manifoldMesh(engine,model.mesh);
  const scale=1/metresPerPrintMm(frame.renderBbox,100);
  try{
    for(const [x,relative] of [[12,25],[35,25],[62,75],[84,75]]){
      near(hits(fused,x,38).at(-1),settings.base+relative*scale,.015);
      near(hits(water,x,38).at(-1),hits(fused,x,38).at(-1));
    }
    assert.equal(hits(water,25,40).length,0);
    assert.ok(hits(ground,25,40).at(-1)>settings.base+150*scale);
  }finally{water.delete();ground.delete();fused.delete();}
});

test('A sea below the lowest DEM sample keeps a full base and the correct height difference to land',async()=>{
  const area={...frame,terrainData:{rows:2,cols:2,h:[0,0,0,0],min:25,delta:0},osmData:{waterAreas:[rect(0,0,45,100,0)]}};
  const config={...settings,base:1};
  for(const terrain of [true,false]){
    const model=await buildModel(engine,area,{...config,terrain});
    const base=part(model,terrain?'Terrain':'Base'),water=part(model,'Water');
    try{
      near(hits(water,20,30)[1],1);near(hits(water,20,30)[0],.2);near(hits(base,20,30)[1],.2);
      near(hits(base,80,30)[1],1+(terrain?25/metresPerPrintMm(frame.renderBbox,100):0));
    }finally{base.delete();water.delete();}
  }
});

test('Adjacent impoundments keep distinct datums and a crop entirely inside an untagged lake stays level',async()=>{
  const scale=1/metresPerPrintMm(frame.renderBbox,100);
  for(const [records,probes] of [
    [[rect(5,10,50,80,120),rect(50,10,95,80,145)],[[45,20],[55,45]]],
    [[rect(0,0,100,100)],[[15,50],[85,50]]]
  ]){
    const area={...frame,terrainData:dem,osmData:{waterAreas:records}};
    const model=await buildModel(engine,area,settings),water=part(model,'Water');
    try{
      for(const [x,relative] of probes)near(hits(water,x,40).at(-1),settings.base+relative*scale);
    }finally{water.delete();}
  }
});

test('2D joins same-type river reaches even when unrelated ponds exceed a city drawing budget',()=>{
  const reaches=[rect(0,0,2,2),rect(2,0,4,2)].map(r=>({...r,waterProfile:'flowing'}));
  const ponds=Array.from({length:7100},(_,i)=>{
    const x=6+i%100*2,y=Math.floor(i/100)*2;
    return rect(x,y,x+1,y+1);
  });
  const records=reaches.concat(ponds),outlines=waterDrawingOutlines(records);
  assert.equal(outlines.length,ponds.length+1);
  assert.ok(outlines[0].polygons[0][0].every(([x])=>x===0||x===4));
  assert.equal(outlines[1],ponds[0]);
  assert.equal(waterDrawingOutlines(records),outlines);
});
