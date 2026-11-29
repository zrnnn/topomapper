import {MAX_PRINT_MM,MAX_MODEL_LINE_POINTS,maxModelWidth} from './area-plan.js';
import {manifoldMesh,ULTRA_MESH_RESOLUTION} from './mesh.js';
import {modelTerrain,waterFootprint} from './water-surface.js';
import {repairMeshSeams} from './mesh-seams.js';
import {buildingMeshes} from './building-mesh.js';
import {clipBuildings,footprintArea,prepareBuildingLod,separateBuildingParts} from './buildings.js';
import {coverageClearance} from './urban-blocks.js';
import {attachSmallRoofs} from './neighborhood-layout.js';
import {createGeometry,ringBounds} from './geometry.js';
import {batchProgress} from './operation-status.js';
import {lineRings,roadPoints} from './road-style.js';
import {aggregateBuildingBlocks,metresPerPrintMm,printDetail,printedLineWidth,MIN_PRINT_WIDTH_MM} from './print-detail.js';

export const MATERIAL_INLAY_MM = 1;
export const BOTTOM_SKIN_MM = 0.2;

export const MODEL_LAYERS = {
  terrain:{label:'Terrain relief',color:'#D4D6C8',help:'100% preserves the terrain’s real proportions.',controls:[['relief','Vertical scale',10,500]]},
  buildings:{label:'Buildings',color:'#DDA95E',help:'Scales mapped or estimated heights. At 100%, low buildings are raised slightly above the default street relief.',controls:[['buildingHeight','Height',10,1000]]},
  roads:{label:'Streets',color:'#536C68',help:'Widths follow the map scale and road class. Printed lines are at least 0.4 mm wide. Tunnels and local streets too narrow for wide maps are omitted.',controls:[['roadWidth','Width',10,300],['roadHeight','Raise above terrain',10,300]]},
  water:{label:'Water areas',color:'#6A9EA9',help:'Wide rivers follow the terrain. Each lake uses its mapped or estimated shoreline level. Seas and oceans use mean sea level.',controls:[]},
  green:{label:'Green areas',color:'#91AA85',help:'Changes the surface height of parks and other green areas.',controls:[['greenHeight','Raise above terrain',10,300]]},
  rivers:{label:'Rivers',color:'#6A9EA9',help:'Widths follow the map scale, with a 0.4 mm minimum for printed lines. Culverts are omitted.',controls:[['riverWidth','Width',10,300],['riverHeight','Raise above terrain',10,300]]}
};
export function modelColor(settings,layer){
  const color=settings.colors?.[layer];
  return typeof color==='string'&&/^#[0-9a-f]{6}$/i.test(color)?color.toUpperCase():MODEL_LAYERS[layer].color;
}
const layerControls=Object.values(MODEL_LAYERS).flatMap(layer=>layer.controls);
export const MODEL_SCALES=Object.fromEntries(layerControls.map(([key])=>[key,100]));

const DEFAULT_STREET_RISE_MM=.5;
export const MODEL_SURFACES = [
  {key:'green',name:'Green areas',height:'greenHeight',rise:.3},
  {key:'water',name:'Water',rise:0},
  {key:'rivers',name:'Rivers',height:'riverHeight',rise:.3,linear:true},
  {key:'roads',name:'Roads',height:'roadHeight',rise:DEFAULT_STREET_RISE_MM,linear:true}
];

export const MODEL_PRESETS = {
  overview:{name:'City overview',description:'Whole-city relief with larger buildings. Draft mesh; streets off for faster modeling.',terrain:true,buildings:true,roads:false,water:true,green:false,rivers:false,resolution:40,minBuildingArea:.16},
  landscape:{name:'Landscape model',description:'Terrain relief with buildings, streets and water areas.',terrain:true,buildings:true,roads:true,water:true,green:false,rivers:false},
  city:{name:'City block',description:'A flat architectural base with buildings and street context.',terrain:false,buildings:true,roads:true,water:true,green:true,rivers:false},
  relief:{name:'Terrain study',description:'Terrain relief at Ultra quality.',terrain:true,buildings:false,roads:false,water:false,green:false,rivers:false,resolution:ULTRA_MESH_RESOLUTION}
};
const DEFAULT_PRINT_WIDTH=200;
export const defaultModel = () => ({...MODEL_PRESETS.landscape,...MODEL_SCALES,preset:'landscape',width:DEFAULT_PRINT_WIDTH,resolution:100,base:2,fallbackHeight:9,minBuildingArea:.16,format:'3mf'});

function scaleRecords(records,scale,geometry) {
  return (records||[]).map(record=>{
    const scaled={...record,polygons:record.polygons.map(polygon=>polygon.map(ring=>ring.map(([x,y])=>[x*scale,y*scale])))};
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
          scaled.landmarkModel={credit,mesh:{v,t:mesh.t}};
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
  const lod=prepareBuildingLod(buildings,{minArea,minDimension:detail.minDimension,oriented:true,
    tolerance:detail.tolerance,maxBuildings:Infinity});
  if(!lod.stats.omitted)return lod;
  const retained=new Set(lod.buildings.map(b=>b.id));
  let small=buildings.filter(b=>!retained.has(b.id)&&!b.members&&b.polygons.length===1&&b.polygons[0].length===1)
    .map(b=>({...b,footprint:footprintArea(b.polygons[0])}));
  const blocks=[],geometry=createGeometry(scaled);
  const source=scaled.osmData??{};
  const scaledLines=lines=>(lines??[]).map(line=>({...line,points:roadPoints(line).map(([x,y])=>[x*scale,y*scale])}));
  let exclusions;
  function placement(hosts){
    let clear;
    return (patch,host)=>{
      if(!patch.polygons[0][0].every(([x,y])=>x>=0&&x<=scaled.wMm&&y>=0&&y<=scaled.hMm&&geometry.isInShape(x,y)))return false;
      exclusions??={waterAreas:scaleRecords(source.waterAreas,scale),greenAreas:scaleRecords(source.greenAreas,scale),
        roadLines:scaledLines(source.roadLines),waterLines:scaledLines(source.waterLines),
        roadScale:settings.roadWidth,riverScale:settings.riverWidth};
      clear??=coverageClearance(scaled,hosts,exclusions);
      return clear(patch,false,host,true);
    };
  }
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
  const buildingLod=printableBuildings(buildings,scaled,scale,settings,detail);
  const roads=settings.roads?lines(state.osmData?.roadLines,'roads',settings.roadWidth):[];
  const urbanBlocks=buildingLod.buildings.filter(building=>building.detailSource==='urban').length;
  return {state:scaled,buildings:separateBuildingParts(buildingLod.buildings,scaled.wMm,scaled.hMm),buildingStats:{...buildingLod.stats,urbanBlocks},clippedFootprintIssues,narrowRoads,
    water:settings.water?areas(state.osmData?.waterAreas):[],green:settings.green?areas(state.osmData?.greenAreas):[],
    roads,rivers:settings.rivers?lines(state.osmData?.waterLines,'rivers',settings.riverWidth):[]};
}
export function validateModelSettings(s) {
  if(s.resolution>240 && s.resolution!==ULTRA_MESH_RESOLUTION)throw new Error('Check mesh quality: select a listed mesh setting.');
  const scales=layerControls.map(([key,,min,max])=>[key,min,max]);
  for(const [key,min,max] of [['width',50,MAX_PRINT_MM],['resolution',40,ULTRA_MESH_RESOLUTION],['base',1,10],['fallbackHeight',1,100],['minBuildingArea',0,20],...scales]) {
    if(!Number.isFinite(s[key])||s[key]<min||s[key]>max) throw new Error(`Check ${key}: use a value between ${min} and ${max}.`);
  }
}
export function terrainReliefHeight(state,percent=100) {
  const metresPerMm=state.renderBbox?metresPerPrintMm(state.renderBbox,state.wMm):0;
  if(!(metresPerMm>0)||!Number.isFinite(state.terrainData?.delta))throw new Error('Generate the map again to establish the terrain scale.');
  return state.terrainData.delta/metresPerMm*percent/100;
}

export function surfaceRise(surface,state,settings){
  if(!surface.rise)return 0;
  return surface.rise*Math.max(state.wMm,state.hMm)/DEFAULT_PRINT_WIDTH*settings[surface.height]/100;
}

export function buildingMeshOptions(state,settings,surface){
  return {surface,buildingScale:settings.buildingHeight/100,fallbackHeight:settings.fallbackHeight,
    minimumHeight:DEFAULT_STREET_RISE_MM*1.25*Math.max(state.wMm,state.hMm)/DEFAULT_PRINT_WIDTH};
}

// Partition the material in plan view. Roads can cross water, while water
// replaces green cover and duplicate river centerlines inside its shoreline.
export function surfaceSections(engine,input,settings,keep,{joinSegments,waterMask}={}){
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
  let covered;
  for(const [i,layer] of layers.entries()){
    let section=layer.key==='water'?waterMask:keep(new engine.CrossSection(layer.rings,'NonZero'));
    if(waterMask && (layer.key==='rivers'||layer.key==='green'))section=keep(section.subtract(waterMask));
    const clipped=keep(section.intersect(inset));
    const visible=covered?keep(clipped.subtract(covered)):clipped;
    if(!visible.isEmpty())result.push({...layer,section:visible,color:modelColor(settings,layer.key)});
    if(i<layers.length-1)covered=covered?keep(covered.add(clipped)):clipped;
  }
  return result.sort((a,b)=>a.priority-b.priority);
}

// Both previews and printable solids use the same water cap and terrain inlay.
export function layerBuilder(terrain,settings,keep){
  const bands=new Map(),lower=z=>Math.max(BOTTOM_SKIN_MM,z-MATERIAL_INLAY_MM);
  return (section,rise,water=false)=>{
    if(terrain.flat){
      const floor=lower(settings.base);
      return keep(keep(section.extrude(settings.base+rise-floor)).translate([0,0,floor]));
    }
    if(water)return terrain.waterSkin(section,lower);
    if(!bands.has(rise))bands.set(rise,terrain.band(z=>z+rise,lower));
    return keep(bands.get(rise).intersect(keep(section.extrude(terrain.top+rise+1))));
  };
}

const rgb = hex => [1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255);

function packSolid(solid,heightMm,withColors) {
  const raw=solid.getMesh(),stride=raw.numProp;
  const parent=Array.from({length:raw.vertProperties.length/stride},(_,i)=>i);
  const root=i=>{while(parent[i]!==i){parent[i]=parent[parent[i]];i=parent[i];}return i;};
  for(let i=0;i<raw.mergeFromVert.length;i++)parent[root(raw.mergeFromVert[i])]=root(raw.mergeToVert[i]);
  const index=new Map(),v=[],t=[],colors=[];
  const vertex=i=>{
    const r=root(i);if(index.has(r))return index.get(r);
    const j=r*stride,id=v.length;
    v.push([raw.vertProperties[j],heightMm-raw.vertProperties[j+1],raw.vertProperties[j+2]]);index.set(r,id);return id;
  };
  for(let i=0;i<raw.triVerts.length;i+=3) {
    const ids=Array.from(raw.triVerts.slice(i,i+3));
    const face=ids.map(vertex);
    t.push(face.reverse());
    const j=ids[0]*stride;
    if (withColors) colors.push('#'+[3,4,5].map(k=>Math.round(Math.max(0,Math.min(1,raw.vertProperties[j+k]??.7))*255).toString(16).padStart(2,'0')).join(''));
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

export async function buildModel(engine, state, settings, progress=()=>{},{colorMesh=true}={}) {
  validateModelSettings(settings);
  if(!state.terrainData) throw new Error('Load an area before building a model.');
  const input=modelInput(state,settings), s=input.state;
  const reliefHeight=terrainReliefHeight(s,settings.relief);
  const areaRecords=[...(settings.buildings?input.buildings:[]),...(settings.water?input.water:[]),...(settings.green?input.green:[])];
  let areaPoints=0;for(const record of areaRecords)for(const polygon of record.polygons)for(const ring of polygon){areaPoints+=ring.length;if(areaPoints>150000)throw new Error('Area geometry exceeds 150,000 points. Select a smaller area or disable buildings / area layers.');}
  const linePoints=[...input.roads,...input.rivers].reduce((n,line)=>n+roadPoints(line).length,0);
  if(linePoints>MAX_MODEL_LINE_POINTS)throw new Error('Street/river geometry is too large for browser modeling. Select a smaller area or disable those layers.');
  const {Manifold,CrossSection}=engine, owned=[];
  const keep=object=>{owned.push(object);return object;};
  const colored=(solid,color)=>{const c=rgb(color);return keep(solid.setProperties(3,(p)=>{p[0]=c[0];p[1]=c[1];p[2]=c[2];}));};
  const counts={buildings:settings.buildings?input.buildings.length:0,roads:settings.roads?input.roads.length:0,water:settings.water?input.water.length:0,green:settings.green?input.green.length:0,rivers:settings.rivers?input.rivers.length:0};
  const layered=Object.values(counts).some(Boolean);
  try {
    progress({percent:8,detail:'Meshing terrain and base'});
    const profile=modelTerrain(engine,input,settings,{resolution:settings.resolution,targetHeight:reliefHeight,layered,layerPoints:areaPoints+linePoints},keep);
    const rawTerrain=profile.ground;
    const terrain=settings.resolution===ULTRA_MESH_RESOLUTION&&!layered?keep(rawTerrain.simplify(.035)):rawTerrain;
    if(terrain.status()!=='NoError') throw new Error('Terrain mesh validation failed. Try a different mesh quality.');
    const flat=profile.flat;
    const flatBottom=Math.max(BOTTOM_SKIN_MM,settings.base-MATERIAL_INLAY_MM);
    const inlayFloor=z=>Math.max(BOTTOM_SKIN_MM,z-MATERIAL_INLAY_MM);
    const overlays = [];
    const landmarkCredits=new Set();
    const footprintIssues={repaired:0,skipped:input.clippedFootprintIssues};
    const printableBuildings=new Set();
    let landmarkCount=0,landmarkFallbacks=0;
    const drape=layerBuilder(profile,settings,keep);
    const sections=surfaceSections(engine,input,settings,keep,{waterMask:profile.mask});
    let waterInsert;
    for(const {section,riseMm,name,color,key} of sections){
      progress({percent:37+overlays.length*7,detail:`Building ${name} geometry`});
      const solid=drape(section,riseMm,key==='water');
      if(key==='water')waterInsert=solid;
      if(solid.status()!=='NoError')throw new Error(`${name} geometry could not be modeled. Reduce the area or disable this layer.`);
      if(!solid.isEmpty())overlays.push({name,color,solid});
    }
    let buildingInlay,buildingBody,socketBand;
    if(settings.buildings) {
      progress({percent:62,detail:`Extruding ${input.buildings.length} building footprints`});
      const buildingOptions={...buildingMeshOptions(s,settings,profile.surface),engine,issues:footprintIssues};
      const buildings=buildingMeshes(s,input.buildings,buildingOptions);
      const buildingSolids = [];
      const started=performance.now();
      try{
        for(const {mesh,landmark,credit,record} of buildings) {
          const solid=manifoldMesh(engine,mesh);
          if(solid.status()!=='NoError'||solid.isEmpty()){
            solid.delete();
            if(landmark){
              landmarkFallbacks++;
              for(const fallback of buildingMeshes(s,[{...landmark,landmarkModel:null}],buildingOptions)){
                const fallbackSolid=manifoldMesh(engine,fallback.mesh);
                if(fallbackSolid.status()==='NoError'&&!fallbackSolid.isEmpty()){
                  buildingSolids.push(fallbackSolid);
                  printableBuildings.add(record);
                }else{fallbackSolid.delete();footprintIssues.skipped++;}
              }
            }else{
              footprintIssues.skipped++;
            }
            continue;
          }
          if(credit){landmarkCredits.add(credit);landmarkCount++;}
          buildingSolids.push(solid);
          printableBuildings.add(record);
          if(printableBuildings.size%100===0)progress({title:'Building solids',detail:`${printableBuildings.size}/${input.buildings.length} footprints converted`,
            ...batchProgress(printableBuildings.size,input.buildings.length,performance.now()-started)});

        }
        if(buildingSolids.length){
          progress({detail:'Joining building solids…'});
          buildingBody=keep(Manifold.union(buildingSolids));
        }
      }finally{for(const solid of buildingSolids)solid.delete();}
      counts.buildings=printableBuildings.size;
      if(buildingBody){
        const solid=buildingBody;
        let shallow;
        if(flat)shallow=keep(solid.trimByPlane([0,0,1],flatBottom));
        else{
          const ceiling=solid.boundingBox().max[2]+1;
          const roofLimit=Math.max(ceiling,profile.top+1);
          socketBand=profile.band(()=>roofLimit,inlayFloor);
          shallow=keep(solid.intersect(socketBand));
        }
        buildingInlay=shallow;
        overlays.push({name:'Buildings',color:modelColor(settings,'buildings'),solid:shallow});
      }
    }
    progress({detail:'Cutting 1 mm terrain-following color inlays'});
    const materials=[];
    if (overlays.length) {
      for(const {name,color,solid} of overlays){
        // The uncut building and inlay occupy the same space above the floor.
        // Cutting with the uncut body avoids a shared, coplanar bottom face.
        const part=buildingBody&&solid!==buildingInlay?keep(solid.subtract(buildingBody)):solid;
        if (part.status()!=='NoError') throw new Error('Could not separate printable '+name+'.');
        if (part.isEmpty()) continue;
        const volume=part.volume();
        if (!Number.isFinite(volume)||volume<0) throw new Error('Invalid printable volume for '+name+'.');
        if (volume===0) continue;
        materials.push({name,color,solid:part});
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
      }else socket=drape(section,sections[0].riseMm);
    }
    const ground=socket?keep(terrain.subtract(socket)):terrain;
    if (ground.status()!=='NoError'||ground.isEmpty()) throw new Error('Terrain inlay sockets could not be prepared.');
    materials.unshift({name:settings.terrain?'Terrain':'Base',color:modelColor(settings,'terrain'),solid:ground});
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
    const mesh=printableMesh(fused,s.hMm,colorMesh);
    const parts=materials.map(({name,color,solid})=>({name,color,mesh:materials.length===1?mesh:printableMesh(solid,s.hMm)}));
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
      directBuildings:[...printableBuildings].filter(record=>record.detailSource==='osm').length,narrowRoads:input.narrowRoads,width:s.wMm,height:s.hMm,reliefHeight:profile.top-settings.base,meshSpacing,triangles:mesh.t.length,volume,settings:{...settings},precisionWarning};
    progress({percent:100,detail:`Ready · ${mesh.t.length.toLocaleString()} triangles`});
    return result;
  } finally { owned.reverse().forEach(object=>object.delete()); }
}
