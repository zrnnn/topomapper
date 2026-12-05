import {clipBuildings,buildingPath,prepareBuildingLod,limitCityFootprints} from './buildings.js';
import {createGeometry} from './geometry.js';
import {mapProjection} from './map-parser.js';
import {roadPoints} from './road-style.js';
import {waterDrawingOutlines} from './water-outlines.js';
import {footprintIndex} from './footprint-index.js';
import {lineOutsideFootprints} from './footprint-mask.js';
import {selectionPolicy} from './selection-policy.js';
import {printPointBudget,printCapacity} from './area-plan.js';
import polygonClipping from 'polygon-clipping';

const path=points=>points.map(([x,y],i)=>`${i?'L':'M'} ${x.toFixed(2)} ${y.toFixed(2)}`).join(' ');

// Join fragments before the drawing's minimum-area filter. Only the tile
// decoder supplies identity evidence. Direct OSM outlines stay independent.
function joinRoofFragments(records){
  const groups=new Map();
  for(const record of records){
    if(!record.tileRoofKey)continue;
    if(!groups.has(record.tileRoofKey))groups.set(record.tileRoofKey,[]);
    groups.get(record.tileRoofKey).push(record);
  }
  if(!groups.size)return records;
  const replacements=new Map(),removed=new Set();
  for(const group of groups.values()){
    if(group.length<2 || group.length>64)continue;
    const tiles=new Set(group.map(record=>record.id.split('/').slice(0,3).join('/')));
    if(tiles.size<2)continue;
    try{
      // Neighboring tiles calculate their projected boundary independently.
      const snap=n=>Math.round(n*1e6)/1e6;
      const pieces=group.map(record=>record.polygons.map(poly=>poly.map(ring=>ring.map(point=>point.map(snap)))));
      const polygons=polygonClipping.union(...pieces);
      if(polygons.length!==1)continue;
      replacements.set(group[0],{...group[0],polygons});
      for(const record of group.slice(1))removed.add(record);
    }catch{/* Preserve the source pieces if their geometry cannot be joined. */}
  }
  return records.filter(record=>!removed.has(record)).map(record=>replacements.get(record)??record);
}

export async function prepareDrawing(state,{pause=()=>{}}={}){
  const geometry=createGeometry(state),frame=geometry.getClipPolygon();
  const map=await prepareMapDrawing(state,{geometry,frame,pause});
  const contours=await prepareContourDrawing(state,{geometry,frame,pause});
  const contoursOutsideWater=await prepareWaterContours(state,contours,map.water,{pause});
  return {...map,contours,contoursOutsideWater};
}

async function clipDrawingLines(lines,lookup,pause){
  const result=[];
  for(let i=0;i<lines.length;i+=128){
    for(const line of lines.slice(i,i+128))for(const points of lineOutsideFootprints(line.points,lookup)){
      result.push(points===line.points?line:{...line,points,path:path(points)});
    }
    await pause();
  }
  return result;
}

export async function prepareWaterContours(state,contours,water,{pause=()=>{}}={}){
  if(!water.length||!contours.length)return contours;
  const lookup=footprintIndex(water,state.wMm,state.hMm),result=[];
  for(const group of contours)result.push(await clipDrawingLines(group,lookup,pause));
  return result;
}

export async function prepareContourDrawing(state,{geometry=createGeometry(state),frame=geometry.getClipPolygon(),pause=()=>{}}={}){
  const {wMm,hMm}=state;
  const {clipPolylineToPolygon:clip,getContourLevels,getContourSegmentGroups,buildPolylines,smoothPolyline}=geometry;
  const contours=[];
  if(state.contour.enabled!==false&&state.terrainData?.delta){
    const levels=getContourLevels();
    for(let start=0;start<levels.length;start+=8){
      for(const segments of getContourSegmentGroups(levels.slice(start,start+8),wMm,hMm)){
        const lines=buildPolylines(segments).flatMap(line=>clip(smoothPolyline(line,state.contour.smooth),frame));
        contours.push(lines.map(points=>({points,path:path(points)})));
        await pause();
      }
    }
  }
  return contours;
}

export async function prepareMapDrawing(state,{geometry=createGeometry(state),frame=geometry.getClipPolygon(),pause=()=>{}}={}){
  const {wMm,hMm,osmData:data={}}=state;
  const {clipPolylineToPolygon:clip}=geometry;
  async function areas(records){
    const result=[];
    for(let i=0;i<records.length;i+=128){
      result.push(...clipBuildings(records.slice(i,i+128),frame));
      await pause();
    }
    return result;
  }
  async function lines(records){
    // Adjacent tiles and provider retries can deliver the same plotter stroke in either direction.
    const result=[],seen=new Set();
    const pointKey=([x,y])=>Math.round(x*1e6)+','+Math.round(y*1e6);
    for(let i=0;i<records.length;i+=128){
      for(const record of records.slice(i,i+128))for(const points of clip(roadPoints(record),frame)){
        const style=(record.roadClass??'')+'/'+(record.scale||1)+'/';
        let run=[];
        const flush=()=>{if(run.length>1)result.push({points:run,path:path(run),scale:record.scale||1,roadClass:record.roadClass});run=[];};
        let previous=points[0],previousKey=previous&&pointKey(previous);
        for(let j=1;j<points.length;j++){
          const point=points[j],key=pointKey(point);
          if(key===previousKey)continue;
          const edge=style+(key<previousKey?key+'|'+previousKey:previousKey+'|'+key);
          if(seen.has(edge))flush();
          else{seen.add(edge);if(!run.length)run.push(previous);run.push(point);}
          previous=point;previousKey=key;
        }
        flush();
      }
      await pause();
    }
    return result;
  }
  const rawBuildings=joinRoofFragments((data.buildings??[]).filter(b=>!b.part||b.outline));
  const clipped=await areas(rawBuildings);
  const lod=prepareBuildingLod(clipped,{minArea:state.minBuildingArea,tolerance:.06,maxBuildings:Infinity});
  const budget=printPointBudget(wMm,hMm,Math.floor(printCapacity(state)*selectionPolicy(state.renderBbox,'2d').maxMapPoints));
  const retained=limitCityFootprints(lod.buildings,budget,Infinity,state);
  const buildingStats={...lod.stats,shown:retained.length,omitted:rawBuildings.length-retained.length,
    estimated:retained.filter(b=>b.height?.estimated).length};
  const areasOnly=features=>features.map(area=>({polygons:area.polygons,path:buildingPath(area)}));
  const project=mapProjection(state);
  const labels=(data.labels??[]).flatMap(place=>{
    const [x,y]=project(place.lat,place.lon);
    return x>=0&&y>=0&&x<=wMm&&y<=hMm&&geometry.isInShape(x,y)?[{...place,x,y}]:[];
  });
  const water=areasOnly(await areas(waterDrawingOutlines(data.waterAreas??[])));
  const rivers=await lines(data.waterLines??[]);
  const riversOutsideWater=water.length&&rivers.length?await clipDrawingLines(rivers,footprintIndex(water,wMm,hMm),pause):rivers;
  return {frame,buildingStats,labels,
    buildings:retained.map(b=>({polygons:b.polygons,path:buildingPath(b)})),
    green:areasOnly(await areas(data.greenAreas??[])),water,roads:await lines(data.roadLines??[]),rivers,riversOutsideWater};
}
