import {ringBounds,simplifyPolyline} from './geometry.js';
import {prepareBuildingLod,limitCityFootprints} from './buildings.js';
import {roadClassScale,roadPoints} from './road-style.js';
import {MAP_DETAIL_MULTIPLIER} from './area-plan.js';

const linePoints=data=>['roadLines','waterLines'].reduce((sum,key)=>sum+(data[key]||[]).reduce((n,line)=>n+roadPoints(line).length,0),0);
const recordPoints=record=>record.polygons.reduce((sum,polygon)=>sum+polygon.reduce((n,ring)=>n+ring.length,0),0);
const areaPoints=data=>['waterAreas','greenAreas'].reduce((sum,key)=>sum+(data[key]||[]).reduce((n,record)=>n+recordPoints(record),0),0);
export const countMapPoints=data=>(data.buildings||[]).reduce((n,b)=>n+recordPoints(b),0)+linePoints(data)+areaPoints(data);

const simplifyRing=(ring,tolerance)=>{
  const closed=ring.length>3&&Math.hypot(ring[0][0]-ring.at(-1)[0],ring[0][1]-ring.at(-1)[1])<1e-6;
  const points=closed?ring.slice(0,-1):ring;
  const simple=simplifyPolyline(points,tolerance);
  return closed&&simple.length>=3?[...simple,simple[0]]:simple;
};
const spans=(ring,minSize,both)=>{
  if(!minSize)return true;
  const {minX,minY,maxX,maxY}=ringBounds(ring);
  return (both?Math.min:Math.max)(maxX-minX,maxY-minY)>=minSize;
};
const simplifyData=(data,tolerance,minBuildingArea,maxBuildings,minSize,spread)=>{
  const buildings=prepareBuildingLod(data.buildings,{minArea:minBuildingArea,minDimension:minSize,tolerance,maxBuildings,spread}).buildings;
  const result={...data,buildings};
  for(const key of ['roadLines','waterLines'])result[key]=(data[key]||[]).map(line=>{
    const points=simplifyPolyline(roadPoints(line),tolerance);
    return Array.isArray(line)?points:{...line,points};
  }).filter(line=>roadPoints(line).length>=2 && spans(roadPoints(line),minSize,false));
  for(const key of ['waterAreas','greenAreas'])result[key]=(data[key]||[]).map(record=>({...record,polygons:record.polygons.flatMap(polygon=>{
    const outer=simplifyRing(polygon[0],tolerance);
    // A surviving hole must never become an exterior ring when its exterior
    // collapses at a coarser detail level.
    return outer.length<4||!spans(outer,minSize,true)?[]:[[outer,...polygon.slice(1).map(ring=>simplifyRing(ring,tolerance)).filter(ring=>ring.length>=4 && spans(ring,minSize,true))]];
  })})).filter(record=>record.polygons.length);
  return result;
};

export function applyMapPointBudget(data,{maxPoints=80000,minBuildingArea=1.5,maxBuildings=2500,fitBuildings=false,fitOverlays=false,minSize=0,spread}={}) {
  const originalPoints=countMapPoints(data);
  let result=data,tolerance=Math.max(.04,minSize/2)/MAP_DETAIL_MULTIPLIER;
  const maxTolerance=fitBuildings?.2:1.28;
  for(;;){
    result=simplifyData(data,tolerance,minBuildingArea,maxBuildings,minSize,spread);
    if(countMapPoints(result)<=maxPoints || tolerance>=maxTolerance)break;
    tolerance=Math.min(maxTolerance,tolerance*2);
  }
  let omittedOverlays=0;
  if(fitOverlays && countMapPoints(result)>maxPoints){
    // Spend a per-layer share first so a dense street network cannot evict
    // lakes or parks. Keep major roads and the largest visible areas first.
    const fields=['waterAreas','greenAreas','waterLines','roadLines'];
    const populated=fields.filter(key=>result[key]?.length);
    let remaining=Math.max(0,maxPoints);
    for(const [i,key] of populated.entries()){
      const polygon=key.endsWith('Areas');
      const cost=polygon?recordPoints:line=>roadPoints(line).length;
      const priority=entry=>{
        if(key==='roadLines')return roadClassScale(entry.roadClass)*1e5+cost(entry);
        const points=polygon?entry.polygons[0][0]:roadPoints(entry);
        const bounds=ringBounds(points);
        return Math.hypot(bounds.maxX-bounds.minX,bounds.maxY-bounds.minY);
      };
      const sorted=result[key].map(item=>({item,points:cost(item),rank:priority(item)})).sort((a,b)=>b.rank-a.rank);
      let available=Math.floor(remaining/(populated.length-i));
      result[key]=sorted.flatMap(({item,points})=>{
        if(points>available){omittedOverlays++;return [];}
        available-=points;remaining-=points;return [item];
      });
    }
    result.buildings=limitCityFootprints(result.buildings,remaining,maxBuildings,spread);
  }
  let omittedForBudget=0;
  if(fitBuildings && countMapPoints(result)>maxPoints){
    const available=maxPoints-areaPoints(result)-linePoints(result);
    const buildings=limitCityFootprints(result.buildings,available,maxBuildings,spread);
    omittedForBudget=result.buildings.length-buildings.length;
    result={...result,buildings};
  }
  const points=countMapPoints(result);
  if(points>maxPoints)throw new Error(`Map geometry exceeds the ${maxPoints.toLocaleString()} point display budget. Use city overview or select a smaller area.`);
  return {data:result,stats:{originalPoints,points,tolerance,omittedForBudget,omittedOverlays}};
}
