import {modelInput,validateModelSettings,terrainReliefHeight,surfaceSections,layerBuilder,drapeSection,buildingMeshOptions,modelColor,MODEL_LAYERS,MATERIAL_INLAY_MM,BOTTOM_SKIN_MM} from './model.js';
import {modelTerrain} from './water-surface.js';
import {tryManifoldMesh} from './mesh.js';
import {buildingMeshes,hillsideRoofs,MIN_ROOF_RISE_MM} from './building-mesh.js';
import {roadPoints} from './road-style.js';
import {previewBuffers} from './preview-buffers.js';

// The quick preview follows the chosen mesh quality up to the standard print
// grid. Ultra detail stays reserved for the prepared printable model.
const QUICK_PREVIEW_RESOLUTION=160;

const MAX_PREVIEW_TRIANGLES=250000;
const layerKeys=Object.keys(MODEL_LAYERS);

// Raised layers include the visible edge down to the local ground. Their
// downward-facing cap is buried. Flush water fits into the same socket as the printable insert.
function solidMesh(solid,faces='all'){
  const raw=solid.getMesh(),stride=raw.numProp;
  const v=[],t=[],indices=new Map();
  const waterTop=faces==='water'?[]:null;
  const vertex=index=>{
    if(!indices.has(index)){
      const j=index*stride;
      indices.set(index,v.push(Array.from(raw.vertProperties.subarray(j,j+3)))-1);
    }
    return indices.get(index);
  };
  for(let i=0;i<raw.triVerts.length;i+=3){
    const a=raw.triVerts[i],b=raw.triVerts[i+1],c=raw.triVerts[i+2];
    const p=a*stride;
    if(faces!=='all'){
      const q=b*stride,r=c*stride,coords=raw.vertProperties;
      const ux=coords[q]-coords[p],uy=coords[q+1]-coords[p+1];
      const vx=coords[r]-coords[p],vy=coords[r+1]-coords[p+1];
      const nz=ux*vy-uy*vx;
      const uz=coords[q+2]-coords[p+2],vz=coords[r+2]-coords[p+2];
      const side=.001*(Math.abs(uy*vz-uz*vy)+Math.abs(uz*vx-ux*vz));
      if(waterTop)waterTop.push(nz>side);
      else if(nz < -side)continue;
    }
    t.push([vertex(a),vertex(b),vertex(c)]);
  }
  return {v,t,waterTop};
}

const emptySurface=()=>({v:[],t:[],colors:[],faceLayers:[]});
const MAX_DISPLAY_BYTES=48*1024*1024;

// Pack completed surfaces before assembling another layer. Keep layer IDs
// for recoloring and offset only the indices when joining the typed arrays.
function displayChunks(){
  const chunks=[];
  let bytes=0,vertices=0,indices=0;
  function check(additional){
    if(bytes+additional>MAX_DISPLAY_BYTES)throw new Error('The 3D preview exceeds its display memory budget. Use a smaller area or turn off a layer in Preview.');
  }
  return {
    check,
    append(mesh){
      const chunk=previewBuffers(mesh);
      const size=Object.values(chunk).reduce((sum,array)=>sum+array.buffer.byteLength,0);
      check(size);
      bytes+=size;vertices+=chunk.layers.length;indices+=chunk.indices.length;
      chunks.push(chunk);
    },
    finish(){
      if(chunks.length===1)return chunks[0];
      const result={positions:new Float32Array(3*vertices),colors:new Float32Array(3*vertices),
        layers:new Uint8Array(vertices),indices:new Uint32Array(indices)};
      let vertex=0,faceIndex=0;
      for(const chunk of chunks){
        result.positions.set(chunk.positions,3*vertex);result.colors.set(chunk.colors,3*vertex);
        result.layers.set(chunk.layers,vertex);
        for(const i of chunk.indices)result.indices[faceIndex++]=vertex+i;
        vertex+=chunk.layers.length;
      }
      return result;
    }
  };
}

export function buildQuickModel(engine,state,settings,input,{displayOnly=false}={}){
  validateModelSettings(settings);
  input??=modelInput(state,settings);
  const s=input.state;
  const reliefHeight=terrainReliefHeight(s,settings.relief);
  let mesh=emptySurface();
  const display=displayOnly?displayChunks():null;
  let triangles=0;
  function flush(){
    if(!mesh.t.length)return;
    display.append(mesh);mesh=emptySurface();
  }
  const colors=layerKeys.map(layer=>modelColor(settings,layer));
  const waterLayer=layerKeys.indexOf('water');
  let triangleBudget=MAX_PREVIEW_TRIANGLES;
  let bottomZ=0,totalHeight=0;
  const add=(part,layer)=>{
    if(display){
      if(mesh.t.length+part.t.length>16384)flush();
      // A face needs three uint32 indices; a referenced vertex needs two
      // float32 triples and a layer byte. Check the packed result again for
      // additional vertices at material boundaries.
      display.check(12*(part.t.length+mesh.t.length)+25*(part.v.length+mesh.v.length));
    }else if(triangles+part.t.length>triangleBudget){
      throw new Error('Preview geometry is too large. Reduce detail or disable a layer.');
    }
    triangles+=part.t.length;
    const offset=mesh.v.length;
    const bodyLayer=layerKeys.indexOf(layer);
    for(const [x,y,z] of part.v){
      const height=z-bottomZ;
      totalHeight=Math.max(totalHeight,height);
      mesh.v.push([x,s.hMm-y,height]);
    }
    for(let i=0;i<part.t.length;i++){
      const faceLayer=part.waterTop?.[i]?waterLayer:bodyLayer;
      mesh.t.push(part.t[i].map(idx=>idx+offset).reverse());
      mesh.colors.push(colors[faceLayer]);
      mesh.faceLayers.push(faceLayer);
    }
  };
  const linePoints=[...input.roads,...input.rivers,...(input.route??[])].reduce((sum,line)=>sum+roadPoints(line).length,0);
  const joinSegments=linePoints>12000?5:undefined;
  const owned=[],keep=object=>{owned.push(object);return object;};
  const footprintIssues={repaired:0,skipped:input.clippedFootprintIssues};
  let surface,modeledRelief,buildings;
  const drawn=new Set();
  try{
    const terrain=modelTerrain(engine,input,settings,{resolution:Math.min(settings.resolution,QUICK_PREVIEW_RESOLUTION),targetHeight:reliefHeight},keep);
    surface=terrain.surface;modeledRelief=terrain.reliefHeight;bottomZ=terrain.bottomZ;
    buildings=settings.buildings?[...buildingMeshes(s,input.buildings,{...buildingMeshOptions(s,settings,surface,input.nearbyHeights),engine,issues:footprintIssues})]:[];
    const sloped=buildings.filter(b=>b.followsSlope);
    if(sloped.length){
      const solids=sloped.map(b=>tryManifoldMesh(engine,b.mesh)).filter(Boolean).map(keep);
      const skin=keep(hillsideRoofs(engine,solids,terrain,MIN_ROOF_RISE_MM));
      const roofs=keep(engine.Manifold.union([...solids,skin]));
      // Remove buried walls before displaying this batch as one roof surface.
      const ceiling=roofs.boundingBox().max[2]+1;
      const exposed=keep(roofs.intersect(terrain.band(()=>ceiling,z=>Math.max(bottomZ+BOTTOM_SKIN_MM,z-MATERIAL_INLAY_MM))));
      add(solidMesh(exposed,'exposed'),'buildings');
      for(const entry of sloped)drawn.add(entry.record);
    }
    const buildingFootprints=new Set();
    for(const {record,landmark} of buildings)if(!landmark)buildingFootprints.add(record);
    const drape=layerBuilder(terrain,settings,keep,z=>z);
    const sections=surfaceSections(engine,input,settings,keep,{joinSegments,waterMask:terrain.mask,buildingFootprints:[...buildingFootprints]});
    for(const {section,riseMm,key} of sections){
      // Draw the flush water together with the terrain below.
      if(key==='water')continue;
      const solid=drapeSection(drape,section,riseMm,key,keep)?.solid;
      if(!solid)throw new Error('A map layer could not follow the terrain. Try a smaller area or turn the layer off.');
      add(solidMesh(keep(solid.simplify(.005)),'exposed'),key);
    }
    const wet=sections.find(layer=>layer.key==='water')?.section;
    if(wet){
      // Split the finished terrain once at the water boundary. Its upward
      // faces already carry the real lake level or river gradient. Drawing
      // a second cap on the same plane produces diagonal streaks.
      const column=keep(wet.extrude(terrain.top+1));
      const [water,dry]=terrain.ground.split(column);
      keep(water);keep(dry);
      add(solidMesh(dry),'terrain');
      add(solidMesh(water,'water'),'terrain');
    }else if(terrain.mask) add(solidMesh(terrain.ground),'terrain');
    else {
      for(let i=terrain.mesh.topVertices;i<terrain.mesh.v.length;i++)terrain.mesh.v[i][2]=bottomZ;
      add(terrain.mesh,'terrain');
    }
  }finally{owned.reverse().forEach(object=>object.delete());}
  // Roofs and outside walls of an extrusion use at most three triangles
  // per outline vertex. Give the bounded footprint geometry its own share.
  triangleBudget+=3*Math.min(input.buildingStats.points,150000);
  let landmarkCount=0;
  for(const {mesh:building,roof,landmark,record,followsSlope} of buildings){
    if(followsSlope)continue;
    drawn.add(record);
    if(landmark){landmarkCount++;add(building,'buildings');continue;}
    // The bottom of each ordinary extrusion is buried inside the ground.
    building.t=building.t.filter(face=>face.some(i=>building.v[i][2]>0));
    for(const v of building.v){
      if(v[2]>0)continue;
      const ground=surface.heightAt(v[0],v[1]);
      v[2]=Math.min(roof-.001,Math.max(bottomZ+BOTTOM_SKIN_MM,ground-MATERIAL_INLAY_MM));
    }
    add(building,'buildings');
  }
  const counts=Object.fromEntries(['roads','water','green','rivers','route'].map(key=>[key,input[key]?.length??0]));
  const meshSpacing=Math.max(surface.stepX,surface.stepY);
  if(display)flush();
  return {...(display?{display:display.finish()}:{mesh}),width:s.wMm,height:s.hMm,reliefHeight:modeledRelief,totalHeight,meshSpacing,triangles,counts:{buildings:drawn.size,...counts},
    landmarkCount,directBuildings:[...drawn].filter(record=>record.detailSource==='osm').length,
    footprintIssues,buildingStats:input.buildingStats,narrowRoads:input.narrowRoads,settings:{...settings},previewOnly:true};
}
