import {MAX_MODEL_LINE_POINTS,maxModelWidth,MIN_DETAIL_MM} from './area-plan.js';
import {manifoldMesh} from './mesh.js';
import {DEFAULT_PRINT_WIDTH,modelColor,ULTRA_MESH_RESOLUTION,validateModelSettings} from './model-settings.js';
import {modelTerrain,waterFootprint} from './water-surface.js';
import {repairMeshSeams} from './mesh-seams.js';
import {pruneLandmarkFragments} from './landmark-solid.js';
import {buildingMeshes,hillsideRoofs,MIN_ROOF_RISE_MM} from './building-mesh.js';
import {neighborhoodHeights,hasHeightEvidence} from './estimated-height.js';
import {clipBuildings,footprintArea,prepareBuildingLod,hasRoofCore,facadeSymbols,fitsPrint,separateBuildingParts,printableCourtyards} from './buildings.js';
import {footprintBounds,footprintIndex} from './footprint-index.js';
import {rectangleProbe} from './footprint-mask.js';
import {coverageClearance} from './urban-blocks.js';
import {attachSmallRoofs} from './neighborhood-layout.js';
import {createGeometry,ringBounds} from './geometry.js';
import {batchProgress} from './operation-status.js';
import {lineRings,roadPoints} from './road-style.js';
import {aggregateBuildingBlocks,metresPerPrintMm,printDetail,printedLineWidth,MIN_PRINT_WIDTH_MM} from './print-detail.js';

export {defaultModel,modelColor,MODEL_PRESETS,MODEL_LAYERS,MODEL_SCALES,validateModelSettings} from './model-settings.js';

export const MATERIAL_INLAY_MM = 1;
export const BOTTOM_SKIN_MM = 0.2;
const MAX_LEVEL_INLAY_RELIEF_MM = MATERIAL_INLAY_MM / 2;
const DENSE_SURFACE_POINTS = 20000;
// Leave terrain between close material walls. This is well below nozzle width
// and avoids nearly coincident faces when cutting the sockets.
const SURFACE_CLEARANCE_MM = .025;

const DEFAULT_STREET_RISE_MM=.5;
export const MODEL_SURFACES = [
  {key:'green',name:'Green areas',height:'greenHeight',rise:.3},
  {key:'water',name:'Water',rise:0},
  {key:'rivers',name:'Rivers',height:'riverHeight',rise:.3,linear:true},
  {key:'roads',name:'Roads',height:'roadHeight',rise:DEFAULT_STREET_RISE_MM,linear:true}
];

function scaleRecords(records,scale,geometry) {
  return (records||[]).map(record=>{
    const scaled={...record,polygons:record.polygons.map(polygon=>polygon.map(ring=>ring.map(([x,y])=>[x*scale,y*scale])))};
    if(record.pyramid)scaled.pyramid={...record.pyramid,base:record.pyramid.base.map(([x,y])=>[x*scale,y*scale])};
    if(record.landmarkModel){
      const {mesh,credit}=record.landmarkModel;
      const {minX,minY,maxX,maxY}=ringBounds(mesh.v);
      const width=Math.min(maxX-minX,maxY-minY)*scale;
      const height=mesh.v.reduce((max,p)=>Math.max(max,p[2]*scale),0);
      if(width>0 && Math.max(width,height)>=MIN_PRINT_WIDTH_MM){
        const cx=(minX+maxX)*scale/2,cy=(minY+maxY)*scale/2;
        const widen=Math.max(1,MIN_PRINT_WIDTH_MM/width);
        const v=mesh.v.map(([x,y,z])=>[cx+(x*scale-cx)*widen,cy+(y*scale-cy)*widen,z*scale]);
        if(widen===1 || v.every(([x,y])=>x>=0&&y>=0&&x<=geometry.width&&y<=geometry.height&&geometry.contains(x,y))){
          scaled.landmarkModel={credit,mesh:pruneLandmarkFragments({v,t:mesh.t},MIN_PRINT_WIDTH_MM/2)};
          if(record.landmarkModel.assetId?.startsWith('scan/'))scaled.landmarkModel.foundation=ringBounds(v);
        }else scaled.landmarkModel=null;
      }else scaled.landmarkModel=null;
    }
    return scaled;
  });
}
function filterMinDimension(records,minDimension) {
  return (records||[]).flatMap(record=>{
    const polygons=record.polygons.filter(polygon=>{
      const ring=polygon[0]||[],{minX,minY,maxX,maxY}=ringBounds(ring);
      return ring.length>=4 && maxX-minX>=minDimension && maxY-minY>=minDimension;
    });
    return polygons.length?[{...record,polygons}]:[];
  });
}
// Decide at the finished print size. Unprintable roofs can form a block when
// their facades are close enough and the space between them is free to print.
function printableBuildings(buildings,scaled,scale,settings,detail){
  const minArea=settings.minBuildingArea;
  // A vector feature can carry an entire row of disconnected roofs. Pass
  // its sub-printable members through the same neighbor search as single roofs.
  buildings=buildings.flatMap(b=>{
    if(b.detailSource!=='vector'||b.landmark||b.landmarkModel||b.members||b.part||b.polygons.length<2)return [b];
    const kept=[],small=[];
    for(const polygon of b.polygons){
      const piece={...b,polygons:[polygon],footprint:footprintArea(polygon)};
      if(fitsPrint(piece,minArea,detail.minDimension))kept.push(polygon);
      else small.push({...piece,id:b.id+'/roof/'+polygon[0][0].join(',')});
    }
    if(!small.length)return [b];
    return kept.length?[{...b,polygons:kept},...small]:small;
  });
  const lod=prepareBuildingLod(buildings,{minArea,minDimension:detail.minDimension,oriented:true,
    tolerance:detail.tolerance,maxBuildings:Infinity});

  const retained=new Set(lod.buildings.map(b=>b.id));
  let small=buildings.filter(b=>!retained.has(b.id)&&!b.members&&b.polygons.length===1&&b.polygons[0].length===1)
    .map(b=>({...b,footprint:footprintArea(b.polygons[0])}));
  const blocks=[],geometry=createGeometry(scaled);
  const source=scaled.osmData??{};
  const scaledLines=lines=>(lines??[]).map(line=>({...line,points:roadPoints(line).map(([x,y])=>[x*scale,y*scale])}));
  let exclusions;
  function placement(hosts){
    let clear;
    return (patch,host,neighbor)=>{
      if(!patch.polygons[0][0].every(([x,y])=>x>=0&&x<=scaled.wMm&&y>=0&&y<=scaled.hMm&&geometry.isInShape(x,y)))return false;
      exclusions??={waterAreas:scaleRecords(source.waterAreas,scale),greenAreas:scaleRecords(source.greenAreas,scale),
        roadLines:scaledLines(source.roadLines),waterLines:scaledLines(source.waterLines),
        roadScale:settings.roadWidth,riverScale:settings.riverWidth};
      clear??=coverageClearance(scaled,hosts,exclusions);
      return clear(patch,false,host,true,neighbor);
    };
  }
  const clear=placement(lod.buildings);
  const symbols=[];
  let neighbors;
  let replaced=0,unplaced=0;
  lod.buildings=lod.buildings.flatMap(b=>{
    if(b.landmarkModel||b.landmark||b.pyramid||b.part)return [b];
    const polygons=b.polygons.flatMap(p=>{
      if(hasRoofCore(p,MIN_DETAIL_MM))return [p];
      for(const ring of [...facadeSymbols(p,detail.minDimension,minArea),...facadeSymbols(p,MIN_DETAIL_MM,minArea)]){
        const patch={polygons:[[ring]]};
        const meets=rectangleProbe(ring);
        if(symbols.some(other=>meets(other.polygons)))continue;
        if(!clear(patch,b)){
          neighbors??=footprintIndex(lod.buildings,scaled.wMm,scaled.hMm);
          const adjacent=[...neighbors(footprintBounds(patch))].filter(n=>n!==b&&meets(n.polygons));
          const n=adjacent[0];
          if(adjacent.length!==1||n.part||n.landmark||n.landmarkModel||n.height?.metres>=45||
            n.polygons.length!==1||n.polygons[0].length!==1||!clear(patch,b,n))continue;
        }
        symbols.push(patch);replaced++;
        return [[ring]];
      }
      unplaced++;
      return [];
    });
    if(polygons.every((p,i)=>p===b.polygons[i])&&polygons.length===b.polygons.length)return [b];
    return polygons.length?[{...b,polygons,footprint:polygons.reduce((n,p)=>n+footprintArea(p),0)}]:[];
  });
  const retainedPoints=lod.buildings.reduce((n,b)=>n+b.polygons.reduce((m,p)=>m+p.reduce((k,r)=>k+r.length,0),0),0);
  lod.stats={...lod.stats,points:retainedPoints,omitted:lod.stats.omitted+lod.stats.shown-lod.buildings.length,
    shown:lod.buildings.length,solidFacades:replaced,unplacedRims:unplaced};
  if(!small.length)return lod;
  const pitch=Math.max(detail.blockSize,2,2*Math.sqrt(minArea));
  // Offset the grid to give footprints straddling its first cell edges
  // another opportunity. Already placed blocks become protected obstacles.
  for(const [dx,dy] of [[0,0],[.5,0],[0,.5],[.5,.5]]){
    if(small.length<2)break;
    const candidates=aggregateBuildingBlocks(small,{blockSize:pitch,minDimension:detail.minDimension,minArea,
      offsetX:dx*pitch,offsetY:dy*pitch,originals:true,canPlace:placement([...lod.buildings,...blocks])});
    small=candidates.filter(b=>!b.members);
    blocks.push(...candidates.filter(b=>b.members));
  }
  const represented=blocks.reduce((sum,b)=>sum+b.members,0);
  const hosts=lod.buildings.concat(blocks),points=lod.stats.points+blocks.length*5;
  const {buildings:placed,joined,covered,extraPoints}=attachSmallRoofs(hosts,small,{minWidth:detail.minDimension,
    allowed:placement(hosts),pointBudget:lod.stats.originalPoints-points});
  return {buildings:placed,stats:{...lod.stats,points:points+extraPoints,shown:placed.length,
    omitted:lod.stats.omitted-represented-joined-covered,printBlocks:blocks.length,groupedFootprints:represented,
    joinedFootprints:joined,coveredFootprints:covered}};
}
export function modelInput(state, settings) {
  const maxWidth=maxModelWidth(state.wMm,state.hMm);
  if(settings.width>maxWidth)throw new Error(`Check width: use a value up to ${maxWidth} mm to fit this frame on a 300 × 300 mm print.`);
  const scale=settings.width/state.wMm;
  const terrainData=settings.terrain ? state.terrainData : {...state.terrainData,h:new Float32Array(state.terrainData.h.length),delta:0};
  const scaled={...state,wMm:settings.width,hMm:state.hMm*scale,terrainData};
  const geometry=createGeometry(scaled),shape=geometry.getClipPolygon();
  const detail=printDetail(state,settings.width);
  let narrowRoads=0;
  const lines=(records,layer,percent)=>(records||[]).flatMap(line=>{
    if(line.underground)return [];
    const widthMm=printedLineWidth(line,layer,detail,percent);
    if(!widthMm){narrowRoads++;return [];}
    const path=roadPoints(line).map(([x,y])=>[x*scale,y*scale]);
    return geometry.clipPolylineToPolygon(path,shape).map(points=>({points,widthMm}));
  });
  const areas=records=>filterMinDimension(clipBuildings(scaleRecords(records,scale),shape),MIN_PRINT_WIDTH_MM);
  let clippedFootprintIssues=0;
  const buildings=settings.buildings?clipBuildings(scaleRecords(state.osmData?.buildings?.filter(b=>!b.hide3d),scale,{width:scaled.wMm,height:scaled.hMm,contains:geometry.isInShape}),shape,()=>clippedFootprintIssues++):[];
  const buildingLod=printableBuildings(buildings.map(b=>printableCourtyards(b,MIN_PRINT_WIDTH_MM)),scaled,scale,settings,detail);
  const roads=settings.roads?lines(state.osmData?.roadLines,'roads',settings.roadWidth):[];
  const urbanBlocks=buildingLod.buildings.filter(building=>building.detailSource==='urban').length;
  const nearbyHeights=buildingLod.buildings.some(b=>!b.landmarkModel&&!hasHeightEvidence(b.height))
    ?neighborhoodHeights(buildings,detail.metresPerMm):undefined;
  return {state:scaled,nearbyHeights,buildings:separateBuildingParts(buildingLod.buildings,scaled.wMm,scaled.hMm),buildingStats:{...buildingLod.stats,urbanBlocks},clippedFootprintIssues,narrowRoads,
    water:settings.water?areas(state.osmData?.waterAreas):[],green:settings.green?areas(state.osmData?.greenAreas):[],
    roads,rivers:settings.rivers?lines(state.osmData?.waterLines,'rivers',settings.riverWidth):[]};
}
export function modelInputKey(settings){
  return JSON.stringify([settings.width,settings.terrain,settings.buildings,settings.roads,
    settings.water,settings.green,settings.rivers,settings.minBuildingArea,settings.roadWidth,settings.riverWidth]);
}
export function terrainReliefHeight(state,percent=100) {
  const metresPerMm=state.renderBbox?metresPerPrintMm(state.renderBbox,state.wMm):0;
  if(!(metresPerMm>0)||!Number.isFinite(state.terrainData?.delta))throw new Error('Generate the map again to establish the terrain scale.');
  return state.terrainData.delta/metresPerMm*percent/100;
}

export function surfaceRise(surface,state,settings){
  if(!surface.rise)return 0;
  const rise=surface.rise*Math.max(state.wMm,state.hMm)/DEFAULT_PRINT_WIDTH;
  return (surface.key==='roads'?Math.min(.4,rise):rise)*settings[surface.height]/100;
}

export function buildingMeshOptions(state,settings,surface,nearby){
  return {surface,nearby,variation:settings.heightVariation,buildingScale:settings.buildingHeight/100,fallbackHeight:settings.fallbackHeight,
    minimumHeight:MIN_ROOF_RISE_MM};
}

function printableSurface(engine,section,keep){
  if(section.isEmpty())return section;
  const islands=section.decompose();
  try{
    // Applying a footprint cut to a full-width feature can leave disconnected
    // shards much narrower than a printable line. Keep connected detail.
    const printable=islands.filter(island=>{
      const {min,max}=island.bounds();
      return Math.min(max[0]-min[0],max[1]-min[1])>=MIN_PRINT_WIDTH_MM/2;
    });
    return printable.length===islands.length?section:keep(engine.CrossSection.union(printable));
  }finally{for(const island of islands)island.delete();}
}

// Partition the material in plan view. Roads can cross water, while water
// replaces green cover and duplicate river centerlines inside its shoreline.
// Footprint extrusions own their plan area at every height, including when a
// road is configured to rise above nearby roofs.
export function surfaceSections(engine,input,settings,keep,{joinSegments,waterMask,buildingFootprints=[]}={}){
  const layers=MODEL_SURFACES.map((layer,priority)=>({
    ...layer,priority,riseMm:surfaceRise(layer,input.state,settings),
    rings:layer.linear?lineRings(input[layer.key],{joinSegments}):input[layer.key].flatMap(record=>record.polygons.flat())
  })).filter(layer=>layer.rings.length).sort((a,b)=>b.riseMm-a.riseMm||(Number(b.key==='water')-Number(a.key==='water'))||b.priority-a.priority);
  if(!layers.length)return [];
  // Keep a narrow ground-colored rim and avoid coplanar side cuts at the frame.
  const frame=createGeometry(input.state).getClipPolygon();
  waterMask??=waterFootprint(engine,input.water,frame,keep);
  const outline=keep(new engine.CrossSection([frame],'NonZero'));
  const inset=keep(outline.offset(-.06,'Miter'));
  const result=[];
  const buildingRings=buildingFootprints.flatMap(record=>record.polygons.flat());
  const buildings=buildingRings.length?keep(keep(new engine.CrossSection(buildingRings,'NonZero')).offset(SURFACE_CLEARANCE_MM,'Miter')):null;
  let covered,riverReach;
  for(const [i,layer] of layers.entries()){
    let section=layer.key==='water'?waterMask:keep(new engine.CrossSection(layer.rings,'NonZero'));
    if(layer.key==='rivers')riverReach=section;
    if(waterMask && (layer.key==='rivers'||layer.key==='green'))section=keep(section.subtract(waterMask));
    let clipped=keep(section.intersect(inset));
    let visible=covered?keep(clipped.subtract(covered)):clipped;
    if(!layer.linear){
      const separated=keep(visible.offset(-SURFACE_CLEARANCE_MM,'Miter'));
      if(!separated.isEmpty()){
        // The narrow raised reach meets the water skin at its mouth. Keep
        // the clearance along banks away from that shared water surface.
        visible=layer.key==='water'&&riverReach?keep(separated.add(keep(visible.intersect(riverReach)))):separated;
      }
    }
    if(buildings)visible=keep(visible.subtract(buildings));
    const printable=printableSurface(engine,visible,keep);
    if(!printable.isEmpty())result.push({...layer,section:printable,color:modelColor(settings,layer.key)});
    if(layer.linear&&printable!==visible)clipped=keep(clipped.subtract(keep(visible.subtract(printable))));
    if(i<layers.length-1)covered=covered?keep(covered.add(clipped)):clipped;
  }
  return result.sort((a,b)=>a.priority-b.priority);
}

// Both previews and printable solids use the same water cap and terrain inlay.
const localInlayFloor=z=>Math.max(BOTTOM_SKIN_MM,z-MATERIAL_INLAY_MM);

export function layerBuilder(terrain,settings,keep,lower=localInlayFloor){
  if(terrain.flat){
    const floor=lower(settings.base);
    return (section,rise)=>keep(keep(section.extrude(settings.base+rise-floor)).translate([0,0,floor]));
  }
  const drape=terrain.surfaceSkin(lower);
  if(!terrain.bottomZ)return drape;
  return (section,rise,key)=>terrain.above(drape(section,rise,key),terrain.bottomZ+BOTTOM_SKIN_MM);
}

const rgb = hex => [1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255);

function packSolid(solid,heightMm,withColors) {
  const raw=solid.getMesh(),stride=raw.numProp;
  const count=raw.vertProperties.length/stride;
  const parent=raw.mergeFromVert.length?Uint32Array.from({length:count},(_,i)=>i):null;
  function root(i){
    if(parent)while(parent[i]!==i){parent[i]=parent[parent[i]];i=parent[i];}
    return i;
  }
  for(let i=0;i<raw.mergeFromVert.length;i++)parent[root(raw.mergeFromVert[i])]=root(raw.mergeToVert[i]);
  const index=new Uint32Array(count),v=[],t=[],colors=[],palette=new Map();
  const vertex=i=>{
    const r=root(i);if(index[r])return index[r]-1;
    const j=r*stride,id=v.length;
    v.push([raw.vertProperties[j],heightMm-raw.vertProperties[j+1],raw.vertProperties[j+2]]);
    index[r]=id+1;
    return id;
  };
  const channel=i=>Math.round(Math.max(0,Math.min(1,raw.vertProperties[i]??.7))*255);
  for(let i=0;i<raw.triVerts.length;i+=3) {
    const first=raw.triVerts[i],a=vertex(first),b=vertex(raw.triVerts[i+1]),c=vertex(raw.triVerts[i+2]);
    t.push([c,b,a]);
    if(withColors){
      const j=first*stride+3,key=channel(j)*65536+channel(j+1)*256+channel(j+2);
      if(!palette.has(key))palette.set(key,'#'+key.toString(16).padStart(6,'0'));
      colors.push(palette.get(key));
    }
  }
  const mesh=repairMeshSeams(withColors ? {v,t,colors} : {v,t});
  // Neighboring faces can become repairable after their first shared seam
  // has been joined. Rebuild adjacency once for any remaining slivers.
  return mesh.precisionWarning?repairMeshSeams(mesh):mesh;
}

function printableMesh(solid,heightMm,withColors=false){
  const mesh=packSolid(solid,heightMm,withColors);
  if(!mesh.precisionWarning)return mesh;
  // Cut interfaces can contain slivers smaller than the float32 file grid.
  // Let the solid engine simplify them while it still has its full precision.
  const tolerance=.001,clean=solid.simplify(tolerance);
  try{
    const volume=solid.volume();
    if(clean.status()==='NoError'&&!clean.isEmpty()&&Math.abs(clean.volume()-volume)<=Math.max(.001,volume*1e-5)){
      const candidate=packSolid(clean,heightMm,withColors);
      if(!candidate.precisionWarning)return candidate;
    }
    return mesh;
  }finally{clean.delete();}
}

export async function buildModel(engine, state, settings, progress=()=>{},{colorMesh=true,input}={}) {
  validateModelSettings(settings);
  if(!state.terrainData) throw new Error('Load an area before building a model.');
  input??=modelInput(state,settings);
  const s=input.state;
  const reliefHeight=terrainReliefHeight(s,settings.relief);
  const areaRecords=[...(settings.buildings?input.buildings:[]),...(settings.water?input.water:[]),...(settings.green?input.green:[])];
  let areaPoints=0;for(const record of areaRecords)for(const polygon of record.polygons)for(const ring of polygon){areaPoints+=ring.length;if(areaPoints>150000)throw new Error('Area geometry exceeds 150,000 points. Select a smaller area or disable buildings / area layers.');}
  const linePoints=[...input.roads,...input.rivers].reduce((n,line)=>n+roadPoints(line).length,0);
  if(linePoints>MAX_MODEL_LINE_POINTS)throw new Error('Street/river geometry is too large for browser modeling. Select a smaller area or disable those layers.');
  const layerPoints=areaPoints+linePoints;
  const {Manifold,CrossSection}=engine, owned=[];
  const keep=object=>{owned.push(object);return object;};
  const colored=(solid,color)=>{const c=rgb(color);return keep(solid.setProperties(3,(p)=>{p[0]=c[0];p[1]=c[1];p[2]=c[2];}));};
  const counts={buildings:settings.buildings?input.buildings.length:0,roads:settings.roads?input.roads.length:0,water:settings.water?input.water.length:0,green:settings.green?input.green.length:0,rivers:settings.rivers?input.rivers.length:0};
  const layered=Object.values(counts).some(Boolean);
  try {
    progress({percent:8,detail:'Meshing terrain and base'});
    const profile=modelTerrain(engine,input,settings,{resolution:settings.resolution,targetHeight:reliefHeight,layered,layerPoints},keep);
    const rawTerrain=profile.ground;
    const terrain=settings.resolution===ULTRA_MESH_RESOLUTION&&!layered?keep(rawTerrain.simplify(.035)):rawTerrain;
    if(terrain.status()!=='NoError') throw new Error('Terrain mesh validation failed. Try a different mesh quality.');
    const flat=profile.flat;
    // On shallow city-scale terrain, a common plane simplifies the buried
    // material boundaries while leaving 0.5–1 mm of color under the relief.
    const levelInlays=layerPoints>DENSE_SURFACE_POINTS&&profile.top-settings.base<=MAX_LEVEL_INLAY_RELIEF_MM;
    const plane=localInlayFloor(profile.top);
    const inlayFloor=levelInlays?()=>plane:localInlayFloor;
    const flatBottom=inlayFloor(settings.base);
    const overlays = [];
    const landmarkCredits=new Set();
    const footprintIssues={repaired:0,skipped:input.clippedFootprintIssues};
    const printableBuildings=new Set();
    let landmarkCount=0,landmarkFallbacks=0;
    const drape=layerBuilder(profile,settings,keep,inlayFloor);
    let buildingInlay,buildingBody,socketBand,landmarkBody;
    const buildingFootprints=new Set();
    if(settings.buildings) {
      progress({percent:18,detail:`Extruding ${input.buildings.length} building footprints`});
      const buildingOptions={...buildingMeshOptions(s,settings,profile.surface,input.nearbyHeights),engine,issues:footprintIssues};
      const buildings=buildingMeshes(s,input.buildings,buildingOptions);
      const buildingSolids=[],landmarkSolids=[],sloped=[];
      const started=performance.now();
      try{
        for(const {mesh,landmark,credit,record,followsSlope} of buildings) {
          const solid=manifoldMesh(engine,mesh);
          if(solid.status()!=='NoError'||solid.isEmpty()){
            solid.delete();
            if(landmark){
              landmarkFallbacks++;
              for(const fallback of buildingMeshes(s,[{...landmark,landmarkModel:null}],buildingOptions)){
                const fallbackSolid=manifoldMesh(engine,fallback.mesh);
                if(fallbackSolid.status()==='NoError'&&!fallbackSolid.isEmpty()){
                  buildingSolids.push(fallbackSolid);
                  if(fallback.followsSlope)sloped.push(fallbackSolid);
                  buildingFootprints.add(record);
                  printableBuildings.add(record);
                }else{fallbackSolid.delete();footprintIssues.skipped++;}
              }
            }else{
              footprintIssues.skipped++;
            }
            continue;
          }
          if(landmark){
            if(credit)landmarkCredits.add(credit);
            landmarkCount++;
            landmarkSolids.push(solid);
          }else{
            buildingSolids.push(solid);
            if(followsSlope)sloped.push(solid);
            buildingFootprints.add(record);
          }
          printableBuildings.add(record);
          if(printableBuildings.size%100===0)progress({title:'Building solids',detail:`${printableBuildings.size}/${input.buildings.length} footprints converted`,
            percent:18+30*printableBuildings.size/input.buildings.length,
            etaSeconds:batchProgress(printableBuildings.size,input.buildings.length,performance.now()-started).etaSeconds});
        }
        if(buildingSolids.length||landmarkSolids.length){
          progress({detail:'Joining building solids…'});
          if(sloped.length)buildingSolids.push(hillsideRoofs(engine,sloped,profile,buildingOptions.minimumHeight));
          landmarkBody=landmarkSolids.length?keep(Manifold.union(landmarkSolids)):null;
          buildingBody=keep(Manifold.union(landmarkBody?[...buildingSolids,landmarkBody]:buildingSolids));
        }
      }finally{for(const solid of [...buildingSolids,...landmarkSolids])solid.delete();}
      counts.buildings=printableBuildings.size;
      if(buildingBody){
        const solid=buildingBody;
        if(flat)buildingInlay=keep(solid.trimByPlane([0,0,1],flatBottom));
        else{
          const ceiling=solid.boundingBox().max[2]+1;
          const roofLimit=Math.max(ceiling,profile.top+1);
          socketBand=profile.band(()=>roofLimit,inlayFloor);
          buildingInlay=keep(solid.intersect(socketBand));
        }
      }
    }
    const sections=surfaceSections(engine,input,settings,keep,{waterMask:profile.mask,buildingFootprints:[...buildingFootprints]});
    let waterInsert;
    for(const layer of sections){
      const {section,riseMm,name,color,key}=layer;
      progress({percent:54+overlays.length*7,detail:`Building ${name} geometry`});
      const water=key==='water';
      let solid;
      try{solid=drape(section,riseMm,key);}
      catch(error){
        if(error.name!=='ManifoldError')throw error;
      }
      if(solid?.status()!=='NoError'){
        const repaired=keep(section.simplify(.005));
        if(!repaired.isEmpty()){
          try{solid=drape(repaired,riseMm,key);}
          catch(error){throw new Error(`${name} geometry could not be modeled. Reduce the area or disable this layer.`,{cause:error});}
          layer.section=repaired;
        }
      }
      if(solid?.status()!=='NoError')throw new Error(`${name} geometry could not be modeled. Reduce the area or disable this layer.`);
      if(water)waterInsert=solid;
      if(!solid.isEmpty())overlays.push({layer:key,name,color,solid});
    }
    if(buildingInlay){
      buildingInlay=profile.above(buildingInlay,profile.bottomZ+BOTTOM_SKIN_MM);
      overlays.push({layer:'buildings',name:'Buildings',color:modelColor(settings,'buildings'),solid:buildingInlay});
    }
    progress({percent:84,detail:'Cutting shallow sockets for map colors'});
    const materials=[];
    if (overlays.length) {
      for(const {layer,name,color,solid} of overlays){
        // Detailed landmarks can have overhangs. Keep surface features in the
        // open space beneath them and cut only the occupied solid volume.
        const part=landmarkBody&&solid!==buildingInlay?keep(solid.subtract(landmarkBody)):solid;
        if (part.status()!=='NoError') throw new Error('Could not separate printable '+name+'.');
        if (part.isEmpty()) continue;
        const volume=part.volume();
        if (!Number.isFinite(volume)||volume<0) throw new Error('Invalid printable volume for '+name+'.');
        if (volume===0) continue;
        materials.push({layer,name,color,solid:part});
      }
    }
    // Cut one continuous socket for the surface layers. Joining their
    // individual colored solids here would recreate seams inside the socket.
    let socket=buildingInlay;
    if(waterInsert){
      // The finished lake insert shares its horizontal cap with the lakebed
      // replacement. Cut its exact solid so readers need not resolve thin
      // coincident faces after converting the terrain to file precision.
      socket=keep(Manifold.union(materials.map(part=>part.solid)));
    }else if(sections.length){
      const section=keep(CrossSection.union(sections.map(layer=>layer.section)));
      if(buildingBody){
        const column=keep(section.extrude(profile.top+1));
        const combined=keep(column.add(buildingBody));
        socket=flat?keep(combined.trimByPlane([0,0,1],flatBottom)):keep(combined.intersect(socketBand));
        socket=profile.above(socket,profile.bottomZ+BOTTOM_SKIN_MM);
      }else socket=drape(section,sections[0].riseMm);
    }
    const ground=socket?keep(terrain.subtract(socket)):terrain;
    if (ground.status()!=='NoError'||ground.isEmpty()) throw new Error('Terrain inlay sockets could not be prepared.');
    materials.unshift({layer:'terrain',name:settings.terrain?'Terrain':'Base',color:modelColor(settings,'terrain'),solid:ground});
    progress({detail:'Checking the final surface and material volumes'});
    // Join the original terrain and overlays for single-material exports.
    // Rejoining the cut sockets to their inserts creates coincident faces
    // that an STL reader cannot distinguish after it welds the vertices.
    // The top of the lake insert is flush with the leveled terrain. Expose
    // its material explicitly on the fused colored preview.
    const exteriorTerrain=colorMesh && waterInsert?keep(terrain.subtract(waterInsert)):terrain;
    const exterior=[{solid:exteriorTerrain,color:modelColor(settings,'terrain')},...overlays];
    let fused=keep(Manifold.union(exterior.map(({solid,color})=>colorMesh?colored(solid,color):solid)));
    const insertVolume=materials.slice(1).reduce((sum,part)=>sum+part.solid.volume(),0);
    let partVolume=ground.volume()+insertVolume;
    const volumesMatch=()=>Math.abs(partVolume-fused.volume())<=Math.max(.001,partVolume*1e-5);
    const validFusion=()=>fused.status()==='NoError'&&!fused.isEmpty();
    if(validFusion()&&!volumesMatch()&&materials.length>1){
      progress({detail:'Matching terrain sockets to the finished map layers'});
      // The combined footprint cutter can lose small regions in a dense tile
      // mosaic. Cut with the finished inserts when the volume check detects
      // a mismatch so the 3MF does not contain overlapping materials.
      const inserts=keep(Manifold.union(materials.slice(1).map(part=>part.solid)));
      if(inserts.status()==='NoError'&&!inserts.isEmpty()){
        const exactGround=keep(terrain.subtract(inserts));
        if(exactGround.status()==='NoError'&&!exactGround.isEmpty()){
          materials[0].solid=exactGround;
          partVolume=exactGround.volume()+insertVolume;
        }
      }
    }
    if(!validFusion()||!volumesMatch()){
      fused=keep(Manifold.union(materials.map(({solid,color})=>colorMesh?colored(solid,color):solid)));
    }
    if (!validFusion()) throw new Error('Solid fusion failed. Reduce model detail or disable a layer.');
    const volume=fused.volume();
    if (!volumesMatch()) throw new Error('Layer volumes differ from the fused model. Reduce mesh detail and retry.');
    const onBed=solid=>profile.bottomZ?keep(solid.translate([0,0,-profile.bottomZ])):solid;
    const mesh=printableMesh(onBed(fused),s.hMm,colorMesh);
    const parts=materials.map(({layer,name,color,solid})=>({layer,name,color,mesh:materials.length===1?mesh:printableMesh(onBed(solid),s.hMm)}));
    const precisionWarning=!!(mesh.precisionWarning||parts.some(part=>part.mesh.precisionWarning));
    const credits = [settings.terrain ? state.terrainData.source : 'Flat base'];
    if (overlays.length) {
      credits.push('Map data © OpenStreetMap contributors (https://www.openstreetmap.org/copyright)');
      if (state.mapSource?.includes('OpenFreeMap')) credits.push('OpenMapTiles / OpenFreeMap');
      if(input.buildings.some(b=>b.height?.source==='nyc-roof'))credits.push('NYC Open Data / NYC Office of Technology and Innovation building footprints');
      if (state.mapSource?.includes('VersaTiles')) credits.push('VersaTiles / Shortbread');
    }
    if(landmarkCredits.size)credits.push([...landmarkCredits].join(' · '));
    const meshSpacing=Math.max(profile.surface.stepX,profile.surface.stepY);
    const result={mesh,parts,credits:credits.filter(Boolean).join(' · '),landmarkCount,landmarkFallbacks,counts,buildingStats:input.buildingStats,footprintIssues,
      directBuildings:[...printableBuildings].filter(record=>record.detailSource==='osm').length,narrowRoads:input.narrowRoads,width:s.wMm,height:s.hMm,reliefHeight:profile.reliefHeight,totalHeight:fused.boundingBox().max[2]-profile.bottomZ,meshSpacing,triangles:mesh.t.length,volume,settings:{...settings},precisionWarning};
    progress({percent:100,detail:`Ready · ${mesh.t.length.toLocaleString()} triangles`});
    return result;
  } finally { owned.reverse().forEach(object=>object.delete()); }
}
