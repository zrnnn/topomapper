import polygonClipping from 'polygon-clipping';
import {areaPlan} from './area-plan.js';
import {mapProjection} from './map-parser.js';
import {cachedBytes,cacheBytes} from './data-cache.js';
import {readBounded,downloadDetail} from './data-budget.js';
import {footprintBounds,footprintIndex} from './footprint-index.js';
import {footprintArea} from './buildings.js';

export const NYC_SOURCE='NYC Open Data building roof heights';
export function useNYCHeights(state){
  const {sw,ne}=state.renderBbox;
  return state.outputMode==='3d' && sw.lat>=40.49 && ne.lat<=40.93 && sw.lng>=-74.26 && ne.lng<=-73.69 &&
    areaPlan(state.renderBbox).km2<=0.5;
}
export const BERLIN_SOURCE='Geoportal Berlin / Umweltatlas building heights';
export function useBerlinHeights(state){
  const {sw,ne}=state.renderBbox;
  return state.outputMode==='3d' && sw.lat>=52.32 && ne.lat<=52.69 && sw.lng>=13.08 && ne.lng<=13.77 &&
    areaPlan(state.renderBbox).km2<=0.5;
}
export const DUTCH_SOURCE='3DBAG building roof heights';
export function regionalRoofSource(state){
  if(useBerlinHeights(state))return BERLIN_SOURCE;
  if(useNYCHeights(state))return NYC_SOURCE;
  const {sw,ne}=state.renderBbox;
  if(state.outputMode==='3d' && sw.lat>=50.75 && ne.lat<=53.55 && sw.lng>=3.35 && ne.lng<=7.23 &&
    areaPlan(state.renderBbox).km2<=.5)return DUTCH_SOURCE;
}

const area=b=>b.polygons.reduce((n,p)=>n+footprintArea(p),0);

export async function addRegionalHeights(state,buildings,{signal,budget,progress=()=>{},fetchImpl=fetch,maxPages=12}){
  const source=regionalRoofSource(state),berlin=source===BERLIN_SOURCE,dutch=source===DUTCH_SOURCE;
  const eligible=b=>!b.part&&!b.hide3d&&!b.landmarkModel&&(!b.height||b.height.estimated||(berlin&&!b.roofShape));
  if(!source||!buildings.some(eligible))return {buildings,count:0,complete:true};
  const {sw,ne}=state.renderBbox,project=mapProjection(state);
  const base=new URL(dutch?'https://data.3dbag.nl/api/BAG3D/wfs':berlin?'https://gdi.berlin.de/services/wfs/ua_gebaeudehoehen':'https://data.cityofnewyork.us/resource/5zhs-2jue.geojson');
  const pageSize=berlin||dutch?500:400;
  if(berlin||dutch){
    base.search=new URLSearchParams({service:'WFS',version:'2.0.0',request:'GetFeature',
      typeNames:dutch?'BAG3D:lod12':'ua_gebaeudehoehen:gebaeudehoehen',srsName:'CRS:84',bbox:[sw.lng,sw.lat,ne.lng,ne.lat,'CRS:84'].join(','),
      count:String(pageSize),sortBy:dutch?'fid':'gisid',
      propertyName:dutch?'geom,b3_h_70p,b3_h_maaiveld,b3_pw_onvoldoende,b3_extrusie':'geom,hoehe,name,edachart_txt',outputFormat:'application/json'});
  }else{
    const ring=[[sw.lng,sw.lat],[ne.lng,sw.lat],[ne.lng,ne.lat],[sw.lng,ne.lat],[sw.lng,sw.lat]];
    base.searchParams.set('$where','intersects(the_geom,"POLYGON (('+ring.map(p=>p.join(' ')).join(',')+'))")');
    base.searchParams.set('$select','the_geom,height_roof,doitt_id,name');
    base.searchParams.set('$order','doitt_id');
    base.searchParams.set('$limit',String(pageSize));
  }
  async function page(index){
    const url=new URL(base);
    // The first page keeps its earlier URL so existing cache entries stay valid.
    if(index)url.searchParams.set(berlin||dutch?'startIndex':'$offset',String(index*pageSize));
    const key=url.href;
    let bytes=await cachedBytes(key);
    const hit=Boolean(bytes);
    if(!hit){
      const response=await fetchImpl(url,{signal});
      if(!response.ok){
        void response.body?.cancel().catch(()=>{});
        throw new Error(source+' HTTP '+response.status+(response.status===429?' rate limit exceeded':''));
      }
      bytes=await readBounded(response,{maxBytes:1500000,budget,signal,onProgress:p=>progress(downloadDetail(key,p))});
    }
    const collection=JSON.parse(new TextDecoder().decode(bytes));
    if(collection.type!=='FeatureCollection' || !Array.isArray(collection.features))throw new Error('Invalid city building data');
    if(!hit)void cacheBytes(key,bytes);
    return collection;
  }
  // A 0.5 km² city frame can hold a few thousand surveyed roofs. Page through
  // them until the source is exhausted, the page cap or the caller's time
  // limit is reached. Pages already read keep their heights.
  // Rows inserted upstream between two pages shift the offset, and a server
  // ignoring it repeats page one; duplicates would make a roof match twice.
  const features=[],seen=new Set();let complete=false;
  const identity=feature=>{
    const id=feature?.id??feature?.properties?.doitt_id??feature?.properties?.gisid;
    return id!=null?'id:'+id:'geometry:'+JSON.stringify(feature?.geometry);
  };
  for(let index=0;index<maxPages;index++){
    let collection;
    try{collection=await page(index);}
    catch(error){
      // Only a timeout or a source error keeps the pages already read.
      if(!index||(signal?.aborted&&signal.reason?.name!=='TimeoutError'))throw error;
      break;
    }
    const batch=collection.features;
    let added=0;
    for(const feature of batch){
      const id=identity(feature);
      if(seen.has(id))continue;
      seen.add(id);features.push(feature);added++;
    }
    if(batch.length<pageSize){complete=true;break;}
    if(!added)break;
    // WFS reports the total, which saves requesting a trailing empty page.
    if(Number.isFinite(collection.numberMatched)&&(index+1)*pageSize>=collection.numberMatched){complete=true;break;}
  }
  const roofs=[];
  for(const feature of features){
    const props=feature?.properties;
    if(!props)continue;
    // Both Dutch elevations are relative to NAP, including negative ground
    // elevations in polders. Missing or poorly surveyed roofs keep their fallback.
    if(dutch && (props.b3_pw_onvoldoende!==false||props.b3_extrusie!=='standard'||
      !Number.isFinite(props.b3_h_70p)||!Number.isFinite(props.b3_h_maaiveld)))continue;
    const metres=dutch?props.b3_h_70p-props.b3_h_maaiveld:berlin?Number(props.hoehe):Number(props.height_roof)*.3048;
    if(!(metres>0 && metres<=1000))continue;
    const g=feature.geometry;
    const polys=g?.type==='MultiPolygon'?g.coordinates:g?.type==='Polygon'?[g.coordinates]:[];
    const polygons=polys.filter(p=>p.length && p.every(r=>r.length>=4 && r.every(([x,y])=>Number.isFinite(x)&&Number.isFinite(y))))
      .map(p=>p.map(r=>r.map(([lon,lat])=>project(lat,lon))));
    const roofShape=({ 'gable roof':'gabled','gabled roof':'gabled','hip roof':'hipped','hipped roof':'hipped',
      'pyramid roof':'pyramidal','flat roof':'flat' })[String(feature.properties?.edachart_txt??'').toLowerCase()];
    if(polygons.length)roofs.push({polygons,metres,name:feature.properties.name,roofShape});
  }
  const nearby=footprintIndex(roofs,state.wMm,state.hMm);
  const proposals=new Map(),uses=new Map();
  for(const building of buildings){
    if(!eligible(building))continue;
    const footprint=area(building);
    const matches=[];
    for(const roof of nearby(footprintBounds(building))){
      const roofArea=area(roof);
      if(!roofArea || Math.min(footprint,roofArea)<.8*Math.max(footprint,roofArea))continue;
      try{
        const intersection=polygonClipping.intersection(building.polygons,roof.polygons);
        const shared=intersection.reduce((n,p)=>n+footprintArea(p),0);
        if(shared/(roofArea+footprint-shared)>=.8)matches.push(roof);
      }catch{ /* Keep the original attribute when the outlines cannot be compared. */ }
    }
    if(matches.length===1){
      const [roof]=matches;
      proposals.set(building,roof);
      uses.set(roof,(uses.get(roof)||0)+1);
    }
  }
  let count=0;
  const result=buildings.map(building=>{
    const roof=proposals.get(building);
    if(!roof || uses.get(roof)!==1)return building;
    const height=building.height?.estimated===false?building.height:
      {metres:roof.metres,estimated:false,source:dutch?'3dbag-roof':berlin?'berlin-roof':'nyc-roof'};
    const roofShape=building.roofShape??roof.roofShape;
    if(height===building.height&&roofShape===building.roofShape)return building;
    count++;
    return {...building,name:roof.name||building.name,height,...(roofShape?{roofShape}:{})};
  });
  return {buildings:result,count,complete};
}

export {addRegionalHeights as addNYCHeights};
