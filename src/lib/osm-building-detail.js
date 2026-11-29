import polygonClipping from 'polygon-clipping';
import {loadCityTiles} from './city-tiles.js';
import {latitudeY} from './terrain.js';
import {footprintBounds} from './footprint-index.js';
import {footprintArea,prepareBuildingLod,limitCityFootprints} from './buildings.js';
import {parseMapStage} from './map-parser.js';
import {MIN_PRINT_WIDTH_MM} from './print-detail.js';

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

export async function loadExactCityBuildings(state,buildings,{lookup,loadTiles=loadCityTiles,signal,budget,verify=true,progress=()=>{}}){
  const targetTiles=focusedBuildingTiles(state,buildings);
  const known=new Set(buildings.filter(b=>b.landmarkModel||b.detailSource==='osm').map(b=>b.id));
  if(!targetTiles.length)return {footprints:[]};
  progress(`Finding OpenStreetMap references in ${targetTiles.length} focused building tiles`);
  const tiles=await loadTiles(state,{cityBuildings:true,targetTiles,signal,budget,progress});
  // Retain printable footprints even if the OSM lookup is capped or the tile
  // has no original ID. These tiles are already in memory for the ID check.
  const vectors=limitCityFootprints(prepareBuildingLod(tiles.data.buildings.filter(b=>!b.hide3d),{
    minArea:state.mapFeatures.buildings.minArea,minDimension:MIN_PRINT_WIDTH_MM,tolerance:.04,maxBuildings:Infinity,spread:state
  }).buildings,90000,Infinity,state);
  const missed=new Set(tiles.coverage?.missing);
  const surveyedTiles=targetTiles.filter((_,i)=>!missed.has(i) && i<(tiles.coverage?.next??targetTiles.length));
  if(!verify)return {footprints:[],vectors,source:tiles.source,surveyedTiles};
  const candidates=prepareBuildingLod(tiles.data.buildings.filter(b=>b.osmRef&&!known.has(b.osmRef)&&!b.hide3d),{
    minArea:state.mapFeatures.buildings.minArea,minDimension:MIN_PRINT_WIDTH_MM,tolerance:0,maxBuildings:240
  }).buildings;
  const byId=new Map();
  for(const candidate of candidates)if(!byId.has(candidate.osmRef)&&/^(?:way|relation)\/[1-9]\d{0,13}$/.test(candidate.osmRef)){
    byId.set(candidate.osmRef,candidate);
  }
  const ids=[...byId.keys()],footprints=[],failures=[];
  if(tiles.coverage?.done<tiles.coverage?.total){
    failures.push(`Only ${tiles.coverage.done}/${tiles.coverage.total} focused tiles were available. Retry to check the remaining building references.`);
  }
  for(let i=0;i<ids.length&&!signal.aborted;i+=80){
    const batch=ids.slice(i,i+80);
    progress(`Verifying ${batch.length} mapped building references · batch ${1+i/80} of ${Math.ceil(ids.length/80)}`);
    try{
      const response=await lookup(referenceQuery(batch),signal,progress,{timeoutMs:24000,firstResponseMs:7500,maxBytes:768*1024,retryTransient:i===0});
      for(const raw of parseMapStage(response.elements,state,'buildings').buildings){
        const candidate=byId.get(raw.id);
        if(!candidate)continue;
        try{
          const overlap=polygonClipping.intersection(raw.polygons,candidate.polygons);
          const area=overlap.reduce((sum,p)=>sum+footprintArea(p),0);
          if(area>=candidate.footprint*.6)footprints.push({...raw,detailSource:'osm'});
        }catch{ /* Keep the vector footprint if the original cannot be matched. */ }
      }
    }catch(error){failures.push(error.message);break;}
  }
  return {footprints,vectors,source:tiles.source,surveyedTiles,warning:signal.aborted?'The mapped building reference check reached its time limit.':failures[0]};
}
