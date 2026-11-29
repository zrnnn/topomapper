import {modelInput,validateModelSettings,terrainReliefHeight,surfaceSections,layerBuilder,buildingMeshOptions,modelColor,MATERIAL_INLAY_MM,BOTTOM_SKIN_MM} from './model.js';
import {createGeometry} from './geometry.js';
import {modelTerrain} from './water-surface.js';
import {buildingMeshes} from './building-mesh.js';
import {roadPoints} from './road-style.js';

const MAX_PREVIEW_TRIANGLES=250000;

// Raised overlays only need their up-facing triangles. The terrain and
// flush water share a full mesh with one material marker per face.
function solidMesh(solid,topOnly=false){
  const raw=solid.getMesh(),stride=raw.numProp;
  const v=[],t=[],faceMaterials=[],indices=new Map();
  const vertex=index=>{
    if(!indices.has(index)){
      const j=index*stride;
      indices.set(index,v.push(Array.from(raw.vertProperties.subarray(j,j+3)))-1);
    }
    return indices.get(index);
  };
  for(let i=0;i<raw.triVerts.length;i+=3){
    const a=raw.triVerts[i],b=raw.triVerts[i+1],c=raw.triVerts[i+2];
    const p=a*stride,q=b*stride,r=c*stride,coords=raw.vertProperties;
    const area=(coords[q]-coords[p])*(coords[r+1]-coords[p+1])-(coords[q+1]-coords[p+1])*(coords[r]-coords[p]);
    if(!topOnly||area>1e-9){
      t.push([vertex(a),vertex(b),vertex(c)]);
      if(stride>3)faceMaterials.push(raw.vertProperties[p+3]);
    }
  }
  return {v,t,faceMaterials};
}

export function buildQuickModel(engine,state,settings){
  validateModelSettings(settings);
  const input=modelInput(state,settings),s=input.state;
  const reliefHeight=terrainReliefHeight(s,settings.relief);
  const mesh={v:[],t:[],colors:[]};
  let triangleBudget=MAX_PREVIEW_TRIANGLES;
  const add=(part,color)=>{
    if(mesh.t.length+part.t.length>triangleBudget)throw new Error('Preview geometry is too large. Reduce detail or disable a layer.');
    const offset=mesh.v.length;
    for(const v of part.v)mesh.v.push([v[0],s.hMm-v[1],v[2]]);
    for(let i=0;i<part.t.length;i++){
      mesh.t.push(part.t[i].map(idx=>idx+offset).reverse());
      mesh.colors.push(part.faceMaterials?.[i]>.5?modelColor(settings,'water'):color);
    }
  };
  const linePoints=[...input.roads,...input.rivers].reduce((sum,line)=>sum+roadPoints(line).length,0);
  const joinSegments=linePoints>12000?5:undefined;
  const owned=[],keep=object=>{owned.push(object);return object;};
  let surface,modeledRelief;
  try{
    const terrain=modelTerrain(engine,input,settings,{resolution:Math.min(settings.resolution,80),targetHeight:reliefHeight},keep);
    surface=terrain.surface;modeledRelief=terrain.top-settings.base;
    const drape=layerBuilder(terrain,settings,keep);
    const sections=surfaceSections(engine,input,settings,keep,{joinSegments,waterMask:terrain.mask});
    for(const {section,riseMm,color,key} of sections){
      // A road above a level lake naturally hides the part of the lake below it.
      if(key==='water')continue;
      const solid=drape(section,riseMm);
      if(solid.status()!=='NoError')throw new Error('A map layer could not follow the terrain. Try a smaller area or turn the layer off.');
      add(solidMesh(keep(solid.simplify(.005)),true),color);
    }
    if(terrain.mask && !terrain.mask.isEmpty()){
      // Combine terrain and the flush water material before drawing. This
      // discards buried faces and keeps coincident top faces out of the view.
      const frame=keep(new engine.CrossSection([createGeometry(s).getClipPolygon()],'NonZero'));
      const wet=keep(terrain.mask.intersect(keep(frame.offset(-.06,'Miter'))));
      const skin=drape(wet,0,true);
      const dry=keep(keep(terrain.ground.subtract(skin)).setProperties(1,p=>{p[0]=0;}));
      const blue=keep(skin.setProperties(1,p=>{p[0]=1;}));
      const base=keep(keep(dry.add(blue)).simplify(.003));
      add(solidMesh(base),modelColor(settings,'terrain'));
    }else add(terrain.mesh,modelColor(settings,'terrain'));
  }finally{owned.reverse().forEach(object=>object.delete());}
  const footprintIssues={repaired:0,skipped:input.clippedFootprintIssues};
  const buildings=settings.buildings?buildingMeshes(s,input.buildings,{...buildingMeshOptions(s,settings,surface),engine,issues:footprintIssues}):[];
  // Roofs and outside walls of an extrusion use at most three triangles
  // per outline vertex. Give the bounded footprint geometry its own share.
  triangleBudget+=3*Math.min(input.buildingStats.points,150000);
  const buildingColor=modelColor(settings,'buildings');
  const drawn=new Set();
  let landmarkCount=0;
  for(const {mesh:building,roof,landmark,record} of buildings){
    drawn.add(record);
    if(landmark){landmarkCount++;add(building,buildingColor);continue;}
    // The bottom of each ordinary extrusion is buried inside the ground.
    building.t=building.t.filter(face=>face.some(i=>building.v[i][2]>0));
    for(const v of building.v){
      if(v[2]>0)continue;
      const ground=surface.heightAt(v[0],v[1]);
      v[2]=Math.min(roof-.001,Math.max(BOTTOM_SKIN_MM,ground-MATERIAL_INLAY_MM));
    }
    add(building,buildingColor);
  }
  const counts=Object.fromEntries(['roads','water','green','rivers'].map(key=>[key,input[key].length]));
  const meshSpacing=Math.max(surface.stepX,surface.stepY);
  return {mesh,width:s.wMm,height:s.hMm,reliefHeight:modeledRelief,meshSpacing,triangles:mesh.t.length,counts:{buildings:drawn.size,...counts},
    landmarkCount,directBuildings:[...drawn].filter(record=>record.detailSource==='osm').length,
    footprintIssues,buildingStats:input.buildingStats,narrowRoads:input.narrowRoads,settings:{...settings},previewOnly:true};
}
