import polygonClipping from 'polygon-clipping';
import {MIN_DETAIL_MM} from './area-plan.js';
import {loadCityTiles} from './city-tiles.js';
import {latitudeY} from './terrain.js';
import {footprintBounds} from './footprint-index.js';
import {footprintArea,prepareBuildingLod,limitCityFootprints} from './buildings.js';
import {parseMapStage} from './map-parser.js';
import {MIN_PRINT_WIDTH_MM} from './print-detail.js';
import {mapFailure} from './data-budget.js';

const REFERENCE_BATCH_SIZE=80;
const MAX_REFERENCE_BATCHES=3;
const MAX_REFERENCE_ATTEMPTS=3*MAX_REFERENCE_BATCHES;

export function focusedBuildingTiles(state,buildings){
  const {sw,ne}=state.renderBbox,z=14,n=2**z;
  const north=latitudeY(ne.lat),south=latitudeY(sw.lat);
  const cells=new Map();
  for(const building of buildings){
    if(building.landmarkModel||building.detailSource==='osm'||building.detailSource==='urban'||building.hide3d)continue;
    const {minX,minY,maxX,maxY}=footprintBounds(building);
    const x=(minX+maxX)/(2*state.wMm),y=(minY+maxY)/(2*state.hMm);
    if(!(x>=0&&x<1&&y>=0&&y<1))continue;
    const cell=Math.floor(y*3)*3+Math.floor(x*3);
    if(!cells.has(cell))cells.set(cell,new Map());
    const candidates=cells.get(cell);
    const tile={z,x:Math.floor(n*(sw.lng+x*(ne.lng-sw.lng)+180)/360),y:Math.floor(n*(north+y*(south-north)))};
    const key=tile.x+'/'+tile.y;
    const item=candidates.get(key)??{tile,count:0};
    item.count++;
    candidates.set(key,item);
  }
  const selected=new Map();
  for(const candidates of cells.values()){
    const {tile}=[...candidates.values()].sort((a,b)=>b.count-a.count)[0];
    selected.set(tile.x+'/'+tile.y,tile);
  }
  return [...selected.values()].sort((a,b)=>a.y-b.y||a.x-b.x);
}

function referenceQuery(ids){
  const clauses=['way','relation'].map(type=>{
    const typeIds=ids.filter(id=>id.startsWith(type+'/')).map(id=>id.split('/')[1]);
    return typeIds.length?`${type}(id:${typeIds.join(',')});`:'';
  }).join('');
  return `[out:json][maxsize:33554432][timeout:18];(${clauses});out geom;`;
}

export async function loadExactCityBuildings(state,buildings,{lookup,loadTiles=loadCityTiles,signal,budget,verify=true,previous,providerScope,sourceHealth,pending:pendingTiles,progress=()=>{}}){
  const signature=JSON.stringify([state.renderBbox,state.wMm,state.hMm,state.shape,state.mapFeatures.buildings.minArea,providerScope]);
  const checkedIds=new Set(previous?.signature===signature?previous.checked:[]);
  const coverage=()=>({signature,checked:[...checkedIds]});
  const targetTiles=focusedBuildingTiles(state,buildings);
  const known=new Set([...checkedIds,...buildings.filter(b=>b.landmarkModel||b.detailSource==='osm').map(b=>b.id)]);
  if(!targetTiles.length)return {footprints:[]};
  progress(`Finding OpenStreetMap references in ${targetTiles.length} focused building tiles`);
  // Footprints smaller than an extrusion can still contribute real geometry
  // to a printable group. Apply the finished-print threshold to fallback roofs.
  const minArea=Math.min(state.mapFeatures.buildings.minArea,MIN_DETAIL_MM**2);
  const referenceState={...state,mapFeatures:{...state.mapFeatures,buildings:{...state.mapFeatures.buildings,minArea}}};
  const tiles=await loadTiles(verify?referenceState:state,{cityBuildings:true,targetTiles,signal,budget,sourceHealth,pending:pendingTiles,progress});
  // Retain printable footprints even if the OSM lookup is capped or the tile
  // has no original ID. These tiles are already in memory for the ID check.
  const vectors=limitCityFootprints(prepareBuildingLod(tiles.data.buildings.filter(b=>!b.hide3d),{
    minArea:state.mapFeatures.buildings.minArea,minDimension:MIN_PRINT_WIDTH_MM,tolerance:.04,maxBuildings:Infinity,spread:state
  }).buildings,90000,Infinity,state);
  const missed=new Set(tiles.coverage?.missing);
  const surveyedTiles=targetTiles.filter((_,i)=>!missed.has(i) && i<(tiles.coverage?.next??targetTiles.length));
  if(!verify)return {footprints:[],vectors,source:tiles.source,surveyedTiles};
  const candidates=prepareBuildingLod(tiles.data.buildings.filter(b=>b.osmRef&&!known.has(b.osmRef)&&!b.hide3d),{
    minArea,minDimension:MIN_DETAIL_MM,tolerance:0,maxBuildings:Infinity
  }).buildings;
  const byId=new Map();
  for(const candidate of candidates)if(!byId.has(candidate.osmRef)&&/^(?:way|relation)\/[1-9]\d{0,13}$/.test(candidate.osmRef)){
    byId.set(candidate.osmRef,candidate);
  }
  // Deduplicate before applying the limit, and distribute the bounded
  // lookup across occupied districts while keeping prominent features first.
  const ids=limitCityFootprints([...byId.values()],Infinity,REFERENCE_BATCH_SIZE*MAX_REFERENCE_BATCHES,state)
    .map(candidate=>candidate.osmRef);
  const pending=[],footprints=[],failures=[];
  for(let i=0;i<ids.length;i+=REFERENCE_BATCH_SIZE)pending.push(ids.slice(i,i+REFERENCE_BATCH_SIZE));
  if(tiles.coverage?.done<tiles.coverage?.total){
    failures.push(`Only ${tiles.coverage.done}/${tiles.coverage.total} focused tiles were available. Retry to check the remaining building references.`);
  }
  let attempts=0,checked=0;
  while(pending.length&&!signal.aborted&&attempts<MAX_REFERENCE_ATTEMPTS){
    const batch=pending.shift();
    attempts++;
    progress(`Verifying ${batch.length} mapped building references · ${checked} of ${ids.length} checked`);
    try{
      const response=await lookup(referenceQuery(batch),signal,progress,{timeoutMs:24000,firstResponseMs:7500,maxBytes:768*1024,retryTransient:attempts===1});
      checked+=batch.length;
      for(const id of batch)checkedIds.add(id);
      for(const raw of parseMapStage(response.elements,state,'buildings').buildings){
        const candidate=byId.get(raw.id);
        if(!candidate)continue;
        try{
          const overlap=polygonClipping.intersection(raw.polygons,candidate.polygons);
          const area=overlap.reduce((sum,p)=>sum+footprintArea(p),0);
          if(area>=candidate.footprint*.6)footprints.push({...raw,detailSource:'osm'});
        }catch{ /* Keep the vector footprint if the original cannot be matched. */ }
      }
    }catch(error){
      const oversized=mapFailure(error)==='size'||error.queryTimedOut||error.splitRecommended===true;
      if(!signal.aborted&&oversized&&error.splitRecommended!==false&&batch.length>1){
        const mid=Math.ceil(batch.length/2);
        pending.push(batch.slice(0,mid),batch.slice(mid));
        continue;
      }
      failures.push(error.message);
      if(!oversized||error.splitRecommended===false)break;
    }
  }
  const remaining=byId.size-checked;
  if(remaining&&!failures.length&&!signal.aborted)failures.push(`${remaining.toLocaleString()} mapped building references remain. Continue loading original buildings to check them.`);
  return {footprints,vectors,source:tiles.source,surveyedTiles,coverage:coverage(),
    warning:signal.aborted?'The mapped building reference check reached its time limit.':failures[0]};
}
