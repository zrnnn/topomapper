import {MIN_DETAIL_MM,MAP_DETAIL_MULTIPLIER} from './area-plan.js';
import {printCapacity} from './area-plan.js';
import {printDetail,aggregateBuildingBlocks} from './print-detail.js';
import {VectorTile,classifyRings} from '@mapbox/vector-tile';
import {PbfReader} from 'pbf';
import {stitchTileWater} from './water-outlines.js';
export {stitchTileWater} from './water-outlines.js';
import {latitudeY,yLatitude,validateBounds} from './terrain.js';
import {overtureSource,openBuildingArchive} from './overture-buildings.js';
import {DataLimitError} from './data-budget.js';
import {readVectorSource,tileManifest} from './vector-source.js';
import {adaptiveLimit} from './request-retry.js';
import {emptyMapData,mapProjection} from './map-parser.js';
import {roadRecord,riverRecord} from './road-style.js';
import {locationBins} from './building-inventory.js';
import {smallBuildingGroups} from './building-shapes.js';
import {createGeometry,simplifyPolyline,ringBounds} from './geometry.js';
import {isLandmark,buildingHeight,buildingUse,clipBuildings,prepareBuildingLod,footprintArea,limitCityFootprints} from './buildings.js';
import {hasHeightEvidence} from './estimated-height.js';
import {selectedLayers} from './layer-selection.js';
import {applyMapPointBudget} from './map-lod.js';
import {waterElevation} from './water-elevation.js';

const tileSources=[
  {name:'OpenFreeMap / OpenMapTiles',url:'https://tiles.openfreemap.org/planet',buildings:'building',
    layers:{water:'water',landcover:'green',landuse:'green',waterway:'rivers',transportation:'roads',place:'labels',mountain_peak:'labels',building:'buildings'}},
  {name:'VersaTiles / Shortbread',url:'https://tiles.versatiles.org/tiles/osm/tiles.json',buildings:'buildings',
    layers:{water_polygons:'water',ocean:'water',land:'green',water_lines:'rivers',streets:'roads',place_labels:'labels',mountain_peaks:'labels',buildings:'buildings'}}
];
function intersectsFrame(x,y,n,west,east,north,south,width,height,shape){
  const left=(x/n-west)/(east-west)*width-width/2;
  const right=((x+1)/n-west)/(east-west)*width-width/2;
  const top=(y/n-north)/(south-north)*height-height/2;
  const bottom=((y+1)/n-north)/(south-north)*height-height/2;
  if(left>=width/2||right<=-width/2||top>=height/2||bottom<=-height/2)return false;
  const dx=Math.max(0,left,-right),dy=Math.max(0,top,-bottom),radius=width/2;
  if(shape==='circle')return Math.hypot(dx,dy)<=radius;
  if(shape==='hex')return dx<=radius*Math.sqrt(3)/2 && dy+dx/Math.sqrt(3)<=radius;
  return true;
}

export function vectorTilePlan(bounds,{maxTiles=16,maxZoom=12,width=200,height=width,native=false,shape}={}){
  validateBounds(bounds);
  const west=(bounds.sw.lng+180)/360,east=(bounds.ne.lng+180)/360,north=latitudeY(bounds.ne.lat),south=latitudeY(bounds.sw.lat);
  let z=native?maxZoom:Math.min(maxZoom,Math.max(0,Math.ceil(Math.log2(Math.max(width/(east-west),height/(south-north))/(4096*MIN_DETAIL_MM)))+2));
  while(z>=0){
    const n=2**z;
    const x0=Math.floor(west*n),x1=Math.min(n-1,Math.ceil(east*n)-1);
    const y0=Math.floor(north*n),y1=Math.min(n-1,Math.ceil(south*n)-1);
    const shaped=shape==='circle'||shape==='hex';
    // Avoid enumerating a continental high-zoom grid just to reject it.
    const count=(x1-x0+1)*(y1-y0+1);
    if(count<=maxTiles*(shaped?4:1) || z===0){
      const tiles=[];
      for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){
        if(shaped&&!intersectsFrame(x,y,n,west,east,north,south,width,height,shape))continue;
        tiles.push({x,y,z});
      }
      if(tiles.length<=maxTiles || z===0)return {z,tiles};
    }
    z--;
  }
}
// XYZ sizes are fixed by the source. A neighborhood usually fits in four
// z14 requests. A city can use the complete z13 footprint grid; regions above
// that request ceiling use urban land-use polygons at overview zooms.
export const CITY_TILE_LIMIT=256;
const CITY_BATCH=32;
// Lanes start at three and grow to six while tiles arrive quickly; HTTP 429,
// gateway errors or stalls halve them. Each tile uses one host, so no host
// sees more than six concurrent requests from one batch.
const TILE_LANES=3,MAX_TILE_LANES=6;
const tileKey=({x,y,z})=>z+'/'+x+'/'+y;
const emptyTile=()=>({data:emptyMapData(),buildingLocations:[],urbanAreas:[],protectedParks:[],vertices:0,omittedPolygons:0});

// A partial city download should represent the whole city. Visit each
// district once before returning for the next tile in the same district.
function spreadCityBatches(tiles){
  if(tiles.length<=CITY_BATCH)return tiles;
  const xs=tiles.map(t=>t.x),ys=tiles.map(t=>t.y);
  const left=Math.min(...xs),top=Math.min(...ys);
  const width=Math.max(...xs)-left+1,height=Math.max(...ys)-top+1;
  const districts=Array.from({length:16},()=>[]);
  for(const tile of tiles){
    const col=Math.floor((tile.x-left)*4/width),row=Math.floor((tile.y-top)*4/height);
    districts[row*4+col].push(tile);
  }
  const result=[];
  for(let i=0;result.length<tiles.length;i++){
    for(const district of districts)if(i<district.length)result.push(district[i]);
  }
  return result;
}

export function adaptiveCityPlan(state,metadata,source,neighborhood,cityBuildings){
  const bounds=state.renderBbox,highest=Math.min(14,metadata.maxzoom??14);
  const detail=printDetail(state);
  const options={width:state.wMm,height:state.hMm,shape:state.shape};
  if(neighborhood && highest>=14){
    const plan=vectorTilePlan(bounds,{...options,maxZoom:14,native:true});
    if(plan.z===14)return plan;
  }
  if(cityBuildings){
    if(source===overtureSource){
      const plan=vectorTilePlan(bounds,{...options,native:true,maxZoom:detail.generalized?13:highest,maxTiles:Math.floor(CITY_TILE_LIMIT*printCapacity(state))});
      if(plan.z>=12)return {...plan,tiles:spreadCityBatches(plan.tiles)};
      return {...plan,blocksOnly:true};
    }
    const layer=metadata.vector_layers?.find(l=>l.id===source.buildings);
    const minimum=Math.max(13,layer?.minzoom??14);
    if(minimum<=highest){
      const zoom=detail.generalized?minimum:highest;
      const plan=vectorTilePlan(bounds,{...options,maxZoom:zoom,native:true,maxTiles:Math.floor(CITY_TILE_LIMIT*printCapacity(state))});
      if(plan.z>=minimum)return {...plan,tiles:spreadCityBatches(plan.tiles)};
    }
    return {...vectorTilePlan(bounds,{...options,maxZoom:Math.min(12,highest),maxTiles:48,native:true}),blocksOnly:true};
  }
  return vectorTilePlan(bounds,{...options,maxZoom:Math.min(12,highest),maxTiles:24,native:true});
}

export async function loadCityTiles(state,{
  signal,budget,progress=()=>{},fetchImpl=fetch,stallMs=6500,
  neighborhood=false,cityBuildings=false,onTileProgress=()=>{},continuation=null,urbanFallback=false,targetTiles,sourceHealth=new Map(),retryIndices,pending,useOverture=false,archiveOnly=false
}={}){
  const sources=new Map(), failures=new Set(), used=new Set();
  const manifests=new Map();
  async function readManifest(source,cacheOnly){
    const manifest=await readVectorSource([source.url],{
      signal,budget,pending,fetchImpl,stallMs,progress,maxBytes:128*1024,cacheOnly
    },bytes=>tileManifest(bytes,source.url));
    if(manifest)manifests.set(source,manifest);
    return manifest;
  }
  const useArchive=useOverture&&cityBuildings&&!targetTiles&&state.outputMode==='3d'&&
    !(sourceHealth.get(overtureSource)?.until>Date.now())&&
    !adaptiveCityPlan(state,{maxzoom:14},overtureSource,false,true).blocksOnly;
  if(archiveOnly&&!useArchive)throw new Error('Detailed building archive unavailable for this frame');
  const mirrors=archiveOnly?[]:tileSources;
  const providers=useArchive?[overtureSource,...mirrors]:mirrors;
  function getSource(source){
    if(manifests.has(source))return manifests.get(source);
    if(!sources.has(source))sources.set(source,source===overtureSource?
      openBuildingArchive({release:continuation?.release,signal,budget,fetchImpl,progress,stallMs,pending}).then(manifest=>{
        manifests.set(source,manifest);return manifest;
      }):readManifest(source,false));
    return sources.get(source);
  }
  await Promise.all(mirrors.map(source=>readManifest(source,true)));
  const cachedFirst=[...mirrors].sort((a,b)=>Number(manifests.has(b))-Number(manifests.has(a)));
  let primary,plan;
  const needsFootprints=cityBuildings || (neighborhood&&selectedLayers(state).buildings);
  for(const source of (useArchive?[overtureSource,...cachedFirst]:cachedFirst)){
    signal?.throwIfAborted();
    try {
      const {meta}=await getSource(source);
      const hasBuildings=!Array.isArray(meta.vector_layers) ||
        meta.vector_layers.some(layer=>layer.id===source.buildings && (layer.minzoom??0)<=14);
      if(neighborhood && needsFootprints && !hasBuildings)throw new Error('Tile source does not include building detail');
      const available=targetTiles?{z:14,tiles:targetTiles}:adaptiveCityPlan(state,meta,source,neighborhood,cityBuildings);
      if(!primary || (needsFootprints&&hasBuildings&&!available.blocksOnly)){
        primary=source;plan=available;
      }
      if(!needsFootprints || (hasBuildings&&!available.blocksOnly))break;
      // Even at the usual minimum footprint zoom this frame cannot fit.
      if(available.blocksOnly && vectorTilePlan(state.renderBbox,{native:true,maxZoom:13,maxTiles:Math.floor(CITY_TILE_LIMIT*printCapacity(state)),
        width:state.wMm,height:state.hMm,shape:state.shape}).z<13)break;
    }catch(error){
      if(signal?.aborted)throw error;
      failures.add(source.name+': '+error.message);
      if(source===overtureSource)sourceHealth.set(source,{until:Math.max(error.until??0,Date.now()+30000)});
      progress(source.name+' unavailable · checking mirror');
    }
  }
  if(!primary)throw new Error([...failures].join(' · '));
  const signatureOf=grid=>[!!grid.blocksOnly,...grid.tiles.map(tileKey)].join(':');
  let signature=signatureOf(plan);
  if(!targetTiles && continuation && signature!==continuation.signature && Number.isInteger(continuation.zoom) && continuation.zoom>=0 && continuation.zoom<=14){
    // A mirror can start footprints one zoom deeper. Keep completed districts
    // on their original grid and let only missing districts read finer tiles.
    const prior=vectorTilePlan(state.renderBbox,{width:state.wMm,height:state.hMm,shape:state.shape,
      native:true,maxZoom:continuation.zoom,maxTiles:Math.floor(CITY_TILE_LIMIT*printCapacity(state))});
    prior.blocksOnly=continuation.blocksOnly;
    if(cityBuildings&&!prior.blocksOnly)prior.tiles=spreadCityBatches(prior.tiles);
    if(signatureOf(prior)===continuation.signature){plan=prior;signature=continuation.signature;}
  }
  const blocksOnly=!!plan.blocksOnly;
  if(blocksOnly && state.outputMode==='2d')throw new Error('This selection exceeds the footprint tile limit. Choose a smaller area for 2D buildings.');
  const samePlan=continuation?.signature===signature;
  const start=samePlan?continuation.done:0;
  const next=samePlan?continuation.next:0;
  const retrying=samePlan&&next>=plan.tiles.length;
  const limit=cityBuildings?CITY_BATCH:plan.tiles.length;
  const indices=retrying?(retryIndices??continuation.missing).slice(0,limit):plan.tiles.slice(next,next+limit).map((_,i)=>next+i);
  const missed=retrying?continuation.missing.filter(index=>!indices.includes(index)):samePlan?[...continuation.missing]:[];
  const started=performance.now();
  const elapsed=samePlan&&!retrying?(continuation.elapsed??0):0;
  let expansions=samePlan&&!retrying?(continuation.expansions??0):0;
  const initialDone=retrying?0:start;
  let cursor=0,done=0,settled=0,omittedPolygons=0;
  const tiles=new Array(indices.length);
  const positions=indices.map(i=>plan.tiles[i]);
  const pointsPerTile=Math.floor(MAP_DETAIL_MULTIPLIER*Math.max(1200,140000*printCapacity(state)/plan.tiles.length));
  function update(detail){
    onTileProgress({done:initialDone+(retrying?settled:done),total:retrying?positions.length:plan.tiles.length,
      retrying,batchDone:settled,batchTotal:positions.length,batchElapsedMs:performance.now()-started});
    progress(detail);
  }
  async function readTile(tile,source,manifest,index,cacheOnly){
    const decode=bytes=>decodeCityTile(bytes,tile,state,{neighborhood,source,cityBuildings,blocksOnly,urbanFallback,exactRefs:!!targetTiles,
      buildingPointLimit:Math.max(12000,pointsPerTile*4),buildingCountLimit:Infinity});
    if(source===overtureSource){
      if(cacheOnly)return undefined;
      const result=await manifest.archive.getZxy(tile.z,tile.x,tile.y,signal);
      if(!result)return emptyTile();
      const decoded=decode(new Uint8Array(result.data));
      manifest.accept(result.data);
      return decoded;
    }
    const y=manifest.meta.scheme==='tms'?2**tile.z-1-tile.y:tile.y;
    const urls=manifest.templates.map(path=>path.replaceAll('{z}',tile.z).replaceAll('{x}',tile.x).replaceAll('{y}',y));
    return readVectorSource(urls,{signal,budget,pending,fetchImpl,stallMs,preference:manifest,cacheOnly,
      progress:detail=>progress(`${detail} · tile ${index+1}/${plan.tiles.length}`)
    },decode);
  }
  const {sw,ne}=state.renderBbox;
  const west=(sw.lng+180)/360,east=(ne.lng+180)/360,north=latitudeY(ne.lat),south=latitudeY(sw.lat);
  async function readFromSource(tile,index,source,manifest,cacheOnly){
    const {meta}=manifest;
    const useBuildings=cityBuildings||(neighborhood&&selectedLayers(state).buildings);
    const buildingLayer=meta.vector_layers?.find(layer=>layer.id===source.buildings);
    if(useBuildings && !blocksOnly && Array.isArray(meta.vector_layers) && !buildingLayer)throw new Error('Building layer unavailable');
    const minZoom=useBuildings&&!blocksOnly?(buildingLayer?.minzoom??tile.z):tile.z;
    const maxZoom=meta.maxzoom??14;
    if(tile.z>maxZoom || minZoom>Math.min(maxZoom,tile.z+1))throw new Error('Tile detail unavailable');
    async function readChildren(){
      if(!cacheOnly && expansions>=16)throw new Error('Detailed mirror requests reached the fallback limit');
      if(!cacheOnly)expansions++;
      const result=emptyTile();
      for(let dy=0;dy<2;dy++)for(let dx=0;dx<2;dx++){
        const x=tile.x*2+dx,y=tile.y*2+dy,z=tile.z+1;
        if(!intersectsFrame(x,y,2**z,west,east,north,south,state.wMm,state.hMm,state.shape))continue;
        const child=await readTile({x,y,z},source,manifest,index,cacheOnly);
        if(!child)return undefined;
        for(const key of Object.keys(result.data))result.data[key].push(...child.data[key]);
        result.buildingLocations.push(...child.buildingLocations);
        result.urbanAreas.push(...child.urbanAreas);
        result.protectedParks.push(...child.protectedParks);
        result.omittedPolygons+=child.omittedPolygons;
      }
      return result;
    }
    if(minZoom>tile.z){
      // Only expand a missing tile when the mirror starts its layer one
      // level deeper, within the same worker lane and fallback budget.
      return readChildren();
    }
    try{return await readTile(tile,source,manifest,index,cacheOnly);}
    catch(error){
      if(!(error instanceof DataLimitError)||tile.z>=maxZoom||signal?.aborted||
          (!cacheOnly&&budget&&budget.bytes>=budget.maxBytes))throw error;
      if(!cacheOnly)progress('Dense tile · trying four smaller sections');
      return readChildren();
    }
  }
  // Shared with fetchTile: a throttled source whose tile another source
  // recovered still slows the batch down.
  const throttled=error=>/HTTP (429|5\d\d)|stalled|rate limit/i.test(error?.message);
  const lanes=adaptiveLimit({min:2,max:MAX_TILE_LANES,initial:TILE_LANES,throttled});
  async function fetchTile(tile,index){
    const errors=[];
    let absorbed=false;
    const paused=source=>(sourceHealth.get(source)?.until??0)>Date.now();
    const order=providers.filter(source=>source!==overtureSource||(!blocksOnly&&manifests.has(source)&&!paused(source))).sort((a,b)=>Number(paused(a))-Number(paused(b)));
    // A previous batch may have used both tilesets. Decode saved coverage
    // with its own schema before spending time on an unavailable service.
    if(manifests.size>1 || !manifests.has(order[0])){
      for(const source of order){
        signal?.throwIfAborted();
        if(!manifests.has(source))continue;
        try{
          const result=await readFromSource(tile,index,source,manifests.get(source),true);
          if(result){used.add(source.name);return result;}
        }catch{signal?.throwIfAborted();}
      }
    }
    for(const source of order){
      signal?.throwIfAborted();
      try{
        const result=await readFromSource(tile,index,source,await getSource(source),false);
        sourceHealth.delete(source);
        used.add(source.name);
        if(absorbed)lanes.penalize();
        return result;
      }catch(error){
        if(signal?.aborted)throw error;
        if(throttled(error)&&!error.paused)absorbed=true;
        if(/stalled|HTTP (502|503|504)|failed to fetch|fetch failed/i.test(error.message)){
          const count=(sourceHealth.get(source)?.count??0)+1;
          sourceHealth.set(source,{count,until:count>=2?Date.now()+30000:0});
        }
        if(source===overtureSource)sourceHealth.set(source,{until:Math.max(error.until??0,Date.now()+30000)});
        if(error.status===429)failures.add(source.name+': '+error.message);
        errors.push(source.name+': '+error.message);
      }
    }
    throw new Error(errors.join(' · '));
  }
  update(`Loading ${positions.length} tiles at level ${plan.z}${blocksOnly?' · simplified urban areas':''}`);
  await Promise.all(Array.from({length:Math.min(MAX_TILE_LANES,positions.length)},async()=>{
    while(cursor<positions.length && !signal?.aborted)await lanes.run(async()=>{
      if(cursor>=positions.length || signal?.aborted)return;
      const i=cursor++,tile=positions[i],index=indices[i];
      let failure;
      try{
        const decoded=await fetchTile(tile,index);
        const buildings=decoded.data.buildings;
        decoded.data.buildings=[];
        const coverageAreas=records=>limitCityFootprints(
          prepareBuildingLod(records,{minArea:.25,tolerance:0,maxBuildings:120}).buildings,Math.min(pointsPerTile,3000));
        tiles[i]={buildingLocations:decoded.buildingLocations,buildings:limitCityFootprints(buildings,pointsPerTile,Infinity,state),data:applyMapPointBudget(decoded.data,{maxPoints:pointsPerTile,fitOverlays:true}).data,
          urbanAreas:coverageAreas(decoded.urbanAreas),protectedParks:coverageAreas(decoded.protectedParks)};
        omittedPolygons+=decoded.omittedPolygons;
        done++;
      }catch(error){
        missed.push(index);failures.add(error.message);failure=error;
      }
      settled++;
      update(`${start+done}/${plan.tiles.length} tiles loaded · ${settled}/${positions.length} checked in this batch${missed.length?' · '+missed.length+' pending retry':''}`);
      // Report the failure to the lane governor only after bookkeeping.
      if(failure)throw failure;
    },signal).catch(()=>{});
  }));
  if(!done && !start)throw new Error([...failures].join(' · ')||'Map tile loading timed out');
  missed.push(...indices.slice(cursor));
  const coverage={signature,release:manifests.get(overtureSource)?.release??continuation?.release,start,attempted:indices.length,done:start+done,total:plan.tiles.length,zoom:plan.z,
    next:retrying?next:next+indices.length,elapsed:elapsed+performance.now()-started,expansions,missing:missed.sort((a,b)=>a-b),blocksOnly};
  if(cityBuildings && !blocksOnly && coverage.done<coverage.total){
    const gaps=new Set(coverage.missing);
    coverage.gaps=plan.tiles.filter((_,i)=>i>=coverage.next||gaps.has(i));
  }
  const data=emptyMapData(),urbanAreas=[],protectedParks=[],bins=locationBins(state);
  for(const item of tiles)if(item){
    for(const key of Object.keys(data))data[key].push(...item.data[key]);
    for(const cell of item.buildingLocations)bins.merge(cell);
    urbanAreas.push(...item.urbanAreas);
    protectedParks.push(...item.protectedParks);
  }
  data.waterAreas=stitchTileWater(data.waterAreas);
  data.buildings=limitCityFootprints(tiles.flatMap(item=>item.buildings),60000*MAP_DETAIL_MULTIPLIER,Infinity,state);
  return {data,buildingLocations:bins.values(),urbanAreas,protectedParks,coverage,omittedPolygons,tiles:done,zoom:plan.z,blocksOnly,issues:[...failures].slice(0,3),
    source:([...used].join(' + ')||primary.name)+(blocksOnly?' · mapped urban areas':cityBuildings?' · city footprint tiles':neighborhood?' · detailed vector tiles':'')};
}
function tileBuilding(properties,osmRef,source) {
  const mapped=buildingHeight(properties);
  const render=buildingHeight({height:properties.render_height});
  // OpenMapTiles writes 5 m at ground level when a feature has neither
  // a height nor a floor count. The tile does not distinguish it from 5 m.
  const placeholder=source===tileSources[0]&&render.metres===5&&!Number(properties.render_min_height);
  const height=mapped.source==='fallback'&&render.source!=='fallback'&&!placeholder
    ?{...render,estimated:true,source:'tile'}:mapped;
  return {detailSource:'vector',name:String(properties.name||'Building'),landmark:isLandmark(properties),height,...buildingUse(properties),...(osmRef?{osmRef}:{}),
    hide3d:[true,1,'true'].includes(properties.hide_3d)};
}
export function decodeCityTile(bytes,{x,y,z},state,{neighborhood=false,cityBuildings=false,blocksOnly=false,urbanFallback=false,exactRefs=false,source=tileSources[0],
  buildingPointLimit=30000,buildingCountLimit=2500}={}){
  const tile=new VectorTile(new PbfReader(bytes)),data=emptyMapData(),project=mapProjection(state),geometry=createGeometry(state);
  const n=2**z;
  const tileRing=[[x/n*360-180,yLatitude(y/n)],[(x+1)/n*360-180,yLatitude(y/n)],[(x+1)/n*360-180,yLatitude((y+1)/n)],[x/n*360-180,yLatitude((y+1)/n)]].map(([lon,lat])=>project(lat,lon));
  const clip=geometry.clipPolygon(tileRing,[[0,0],[state.wMm,0],[state.wMm,state.hMm],[0,state.hMm]]);
  if(clip.length<3)return emptyTile();
  const [tileLeft,tileTop]=tileRing[0], [tileRight,tileBottom]=tileRing[2];
  const clippedTile=tileLeft<0||tileTop<0||tileRight>state.wMm||tileBottom>state.hMm;
  let vertices=0,omittedPolygons=0,buildingVertices=0;
  const selected=selectedLayers(state);
  const minArea=state.mapFeatures?.buildings?.minArea??0;
  const tileWidth=Math.abs(tileRing[1][0]-tileRing[0][0]),tileHeight=Math.abs(tileRing[2][1]-tileRing[1][1]);
  const majorRoads=['motorway','trunk','primary','secondary','tertiary'];
  const roadClasses=new Set(selected.minorRoads?[...majorRoads,'residential','service','unclassified']:majorRoads);
  const detail=printDetail(state);
  const groupSmall=cityBuildings&&!blocksOnly&&!exactRefs&&state.outputMode==='3d'&&detail.generalized;
  const bins=groupSmall?locationBins(state):null;
  const groups=groupSmall?smallBuildingGroups({pitch:detail.blockSize*.65,minWidth:detail.minDimension,minArea,
    tileBounds:{minX:Math.max(0,tileLeft),maxX:Math.min(state.wMm,tileRight),minY:Math.max(0,tileTop),maxY:Math.min(state.hMm,tileBottom)},
    shape:geometry,id:tileKey({x,y,z})}):null;
  const withUrban=state.outputMode==='3d' && (blocksOnly||urbanFallback);
  const urbanAreas=[],protectedParks=[];
  const urban=new Set(['residential','commercial','industrial','retail']);
  const categories=withUrban&&source===tileSources[0]?{...source.layers,park:'green'}:source.layers;
  for(const [name,category] of Object.entries(categories)){
    const urbanLayer=withUrban && (name==='landuse'||name==='land');
    const mask=withUrban && ['water','green','roads','rivers'].includes(category);
    if(!urbanLayer && !mask && (!selected[category] ||
      (cityBuildings && (category!=='buildings'||blocksOnly)) ||
      (category==='buildings' && !neighborhood && !cityBuildings)))continue;
    const layer=tile.layers[name];
    if(!layer)continue;
    // The tile grid and the print grid are both in Web Mercator. Project
    // directly and count only geometry retained inside the selected extent.
    const sx=tileWidth/layer.extent,sy=tileHeight/layer.extent;
    const mapRing=ring=>ring.map(({x,y})=>[tileLeft+x*sx,tileTop+y*sy]);
    for(let i=0;i<layer.length;i++){
      const feature=layer.feature(i),p=feature.properties,kind=p.class??p.kind;
      if(category==='water' && kind==='glacier')continue;
      const builtUp=urbanLayer && urban.has(kind);
      const roadClass=kind==='minor'?'residential':kind;
      const road=category==='roads'?roadRecord([],roadClass,p.width,p):null;
      if(road&&!roadClasses.has(roadClass))continue;
      if(category==='green'&&name!=='park'&&!builtUp&&!['wood','grass','grassland','forest','park','garden','recreation_ground','meadow'].includes(kind))continue;
      if(category==='labels'){
        if(feature.type!==1 || !p.name)continue;
        const geo=feature.toGeoJSON(x,y,z).geometry;
        if(geo.type!=='Point')continue;
        const [lon,lat]=geo.coordinates,[px,py]=project(lat,lon);
        if(px>=0&&px<=state.wMm&&py>=0&&py<=state.hMm){
          data.labels.push({name:p.name,lat,lon,place:name.startsWith('place')?kind:undefined,kind:name.startsWith('place')?'place':'peak'});
        }
        continue;
      }
      if(clippedTile){
        const [minX,minY,maxX,maxY]=feature.bbox();
        if(tileLeft+maxX*sx<0||tileTop+maxY*sy<0||tileLeft+minX*sx>state.wMm||tileTop+minY*sy>state.hMm)continue;
      }
      if(feature.type===3 && ['buildings','water','green'].includes(category)){
        const building=category==='buildings';
        // OpenFreeMap's Planetiler IDs end with 2 for ways and 3 for
        // relations. The untyped IDs on merged features are ambiguous.
        const featureId=feature.id;
        const osmKind=z===14&&source===tileSources[0]&&Number.isSafeInteger(featureId)&&featureId>10
          ?({2:'way',3:'relation'})[featureId%10]:null;
        if(source===overtureSource&&([true,1,'true'].includes(p.is_underground)||name==='building_part'&&(z<14||state.outputMode==='2d')))continue;
        const attributes=building?tileBuilding(p,osmKind?`${osmKind}/${Math.floor(featureId/10)}`:null,source):category==='water'?waterElevation(p,name):{};
        if(source===overtureSource){
          attributes.part=name==='building_part';
          if(p.num_floors && attributes.height.source==='fallback')attributes.height=buildingHeight({'building:levels':p.num_floors});
          if(attributes.part&&(Number(p.min_height)>0||Number(p.min_floor)>0||p.class==='roof'||attributes.height.source==='fallback'))continue;
          if(p.id)attributes.overtureId=p.id;
          if(p.building_id)attributes.overtureParent=p.building_id;
          if(p.roof_shape)attributes.roofShape=p.roof_shape;
          if(Number(p.roof_height)>0)attributes.roofHeightM=Number(p.roof_height);
          if(typeof p.sources==='string'){
            try{
              const ref=JSON.parse(p.sources).find(s=>s.dataset==='OpenStreetMap'&&(!s.property||s.property==='geometry'));
              const match=/^([wr])(\d+)(?:@\d+)?$/.exec(ref?.record_id);
              if(match)attributes.osmRef=(match[1]==='w'?'way/':'relation/')+match[2];
            }catch{ /* Geometry remains usable without optional source references. */ }
          }
        }
        if(building && state.outputMode==='2d' && Number.isSafeInteger(featureId)){
          const [left,top,right,bottom]=feature.bbox(),extent=layer.extent;
          if(left<=0 || top<=0 || right>=extent || bottom>=extent){
            // A vector ID alone can be local to a tile. Without a typed OSM
            // reference require both tiles to report the same source bounds.
            const bounds=[x*extent+left,y*extent+top,x*extent+right,y*extent+bottom];
            attributes.tileRoofKey=JSON.stringify([source.name,z,attributes.osmRef ?? [featureId,extent,...bounds]]);
          }
        }
        if(building&&state.outputMode==='3d'&&attributes.hide3d)continue;
        const polygons=classifyRings(feature.loadGeometry()).map(rings=>rings.map(mapRing))
          .filter(polygon=>{
            if(!building)return true;
            const area=footprintArea(polygon);
            if(bins && area>0 && !attributes.part){
              const box=ringBounds(polygon[0]),cx=(box.minX+box.maxX)/2,cy=(box.minY+box.maxY)/2;
              if(cx>=tileLeft&&cx<tileRight&&cy>=tileTop&&cy<tileBottom&&geometry.isInShape(cx,cy))
                bins.add(cx,cy);
            }
            if(groups&&area>0&&polygon.length===1&&!attributes.part&&!attributes.landmark&&attributes.height.metres<45){
              const ring=polygon[0],box=ringBounds(ring);
              if(area<minArea||Math.min(box.maxX-box.minX,box.maxY-box.minY)<detail.minDimension){
                groups.add(ring,area,hasHeightEvidence(attributes.height)?attributes.height.metres:null,box);
                return false;
              }
            }
            return area>=minArea;
          });
        const kept=cityBuildings?polygons.map(polygon=>[polygon]):[polygons];
        const key=building?'buildings':category==='water'?'waterAreas':'greenAreas';
        for(const [part,group] of kept.entries()){
          if(!group.length)continue;
          const record={id:(source===overtureSource?'overture/':'')+`${z}/${x}/${y}/${name}/${i}/${part}`,polygons:group,...attributes,...(builtUp?{landUse:kind}:{})};
          const clipped=clipBuildings([record],clip,()=>{omittedPolygons++;});
          if(building)for(const b of clipped)b.footprint=b.polygons.reduce((n,p)=>n+footprintArea(p),0);
          const output=builtUp?urbanAreas:name==='park'?protectedParks:data[key];
          output.push(...clipped);
          for(const item of clipped)for(const polygon of item.polygons)for(const ring of polygon){
            if(building)buildingVertices+=ring.length;else vertices+=ring.length;
          }
          if(building && (buildingVertices>buildingPointLimit*2 || data.buildings.length>buildingCountLimit+256)){
            data.buildings=limitCityFootprints(data.buildings,buildingPointLimit,buildingCountLimit);
            buildingVertices=data.buildings.reduce((n,item)=>n+item.polygons.reduce((total,p)=>total+p.reduce((sum,r)=>sum+r.length,0),0),0);
          }
        }
      }else if(feature.type===2 && (category==='roads'||category==='rivers')){
        for(const line of feature.loadGeometry()){
          for(const segment of geometry.clipPolylineToPolygon(mapRing(line),clip)){
            const points=simplifyPolyline(segment,state.outputMode==='2d'?.04:detail.tolerance);
            vertices+=points.length;
            if(category==='roads')data.roadLines.push({...road,points});
            else data.waterLines.push(riverRecord(points,kind,p.width,p));
          }
        }
      }
      if(vertices>180000)throw new DataLimitError('City tile geometry exceeds the detail budget');
    }
  }
  if(neighborhood||cityBuildings){
    if(groups)data.buildings=data.buildings.concat(groups.buildings());
    const prepared=prepareBuildingLod(data.buildings,{minArea,minDimension:state.outputMode==='2d'?0:MIN_DETAIL_MM,tolerance:state.outputMode==='2d'?.06:detail.tolerance,maxBuildings:Infinity}).buildings;
    data.buildings=groupSmall?aggregateBuildingBlocks(prepared,detail).filter(b=>b.footprint>=minArea):prepared;
  }
  return {data,buildingLocations:bins?.values()??[],urbanAreas,protectedParks,vertices,omittedPolygons};
}
