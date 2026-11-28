import {modelInput,validateModelSettings,terrainReliefHeight,surfaceSections,buildingMeshOptions,modelColor,MATERIAL_INLAY_MM,BOTTOM_SKIN_MM} from './model.js';
import {buildTerrainMesh,terrainBand,manifoldMesh} from './mesh.js';
import {buildBuildingMeshes} from './building-mesh.js';
import {roadPoints} from './road-style.js';

const MAX_PREVIEW_TRIANGLES=250000;

// Draw only the up-facing boundary of each cut band. Its lower faces are
// inside the terrain, and projected layer masks are already disjoint.
function drapedTop(solid){
  const raw=solid.getMesh(),stride=raw.numProp;
  const v=[],t=[],indices=new Map();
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
    if(area>1e-9)t.push([vertex(a),vertex(b),vertex(c)]);
  }
  return {v,t};
}

export function buildQuickModel(engine,state,settings){
  validateModelSettings(settings);
  const input=modelInput(state,settings),s=input.state;
  const reliefHeight=terrainReliefHeight(s,settings.relief);
  const mesh={v:[],t:[],colors:[]};
  const add=(part,color)=>{
    if(mesh.t.length+part.t.length>MAX_PREVIEW_TRIANGLES)throw new Error('Preview geometry is too large. Reduce detail or disable a layer.');
    const offset=mesh.v.length;
    for(const v of part.v)mesh.v.push([v[0],s.hMm-v[1],v[2]]);
    for(const tri of part.t){mesh.t.push(tri.map(i=>i+offset).reverse());mesh.colors.push(color);}
  };
  const terrain=buildTerrainMesh(s,{resolution:Math.min(settings.resolution,80),targetHeight:reliefHeight,base:settings.base});
  add(terrain,modelColor(settings,'terrain'));

  const linePoints=[...input.roads,...input.rivers].reduce((sum,line)=>sum+roadPoints(line).length,0);
  const joinSegments=linePoints>12000?5:undefined;
  const owned=[],bands=new Map(),keep=object=>{owned.push(object);return object;};
  try{
    for(const {section,riseMm:rise,color} of surfaceSections(engine,input,settings,keep,{joinSegments})){
      if(!bands.has(rise)){
        const band=terrainBand(terrain,z=>z+rise,z=>Math.max(BOTTOM_SKIN_MM,z-MATERIAL_INLAY_MM));
        bands.set(rise,keep(manifoldMesh(engine,band)));
      }
      const prism=keep(section.extrude(settings.base+reliefHeight+rise+1));
      const solid=keep(bands.get(rise).intersect(prism));
      if(solid.status()!=='NoError')throw new Error('A map layer could not follow the terrain. Try a smaller area or turn the layer off.');
      add(drapedTop(solid),color);
    }
  }finally{owned.reverse().forEach(object=>object.delete());}
  const footprintIssues={repaired:0,skipped:input.clippedFootprintIssues};
  const buildings=settings.buildings?buildBuildingMeshes(s,input.buildings,{...buildingMeshOptions(s,settings,terrain.surface),engine,issues:footprintIssues}):[];
  const buildingColor=modelColor(settings,'buildings');
  for(const {mesh:building,roof,landmark} of buildings){
    if(landmark){add(building,buildingColor);continue;}
    for(const v of building.v){
      if(v[2]>0)continue;
      const ground=terrain.surface.heightAt(v[0],v[1]);
      v[2]=Math.min(roof-.001,Math.max(BOTTOM_SKIN_MM,ground-MATERIAL_INLAY_MM));
    }
    add(building,buildingColor);
  }
  const counts=Object.fromEntries(['roads','water','green','rivers'].map(key=>[key,input[key].length]));
  const drawn=new Set(buildings.map(({record})=>record));
  const meshSpacing=Math.max(terrain.surface.stepX,terrain.surface.stepY);
  return {mesh,width:s.wMm,height:s.hMm,reliefHeight,meshSpacing,triangles:mesh.t.length,counts:{buildings:drawn.size,...counts},
    landmarkCount:buildings.filter(b=>b.landmark).length,directBuildings:[...drawn].filter(record=>record.detailSource==='osm').length,
    footprintIssues,buildingStats:input.buildingStats,narrowRoads:input.narrowRoads,settings:{...settings},previewOnly:true};
}
