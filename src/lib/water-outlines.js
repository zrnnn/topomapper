import polygonClipping from 'polygon-clipping';
import {footprintBounds,footprintIndex} from './footprint-index.js';

// Buffered water polygons are clipped to each tile. Remove their shared edges
// before drawing transparent fills or writing closed outlines for CAD.
export function stitchTileWater(records,{shorelinesOnly=false}={}){
  if(records.length<2)return records;
  if(shorelinesOnly)return stitchGroup(records,{});
  const pointCount=records.reduce((n,record)=>n+record.polygons.reduce((sum,p)=>sum+p.reduce((m,ring)=>m+ring.length,0),0),0);
  if(pointCount>35000)return records;
  const groups=new Map();
  for(const r of records){
    const profile=r.waterProfile==='flowing'?'flowing':r.waterLevelM;
    if(!groups.has(profile))groups.set(profile,[]);
    groups.get(profile).push(r);
  }
  const untagged=groups.get(undefined)??[],flowing=groups.get('flowing')??[],result=[];
  groups.delete(undefined);
  groups.delete('flowing');
  for(const [level,group] of groups)result.push(...stitchGroup(group,{waterLevelM:level}));
  // Across mirrors, keep a mapped datum at a mouth and keep the river
  // classification when a second source only says "water".
  for(const [records,properties] of [[flowing,{waterProfile:'flowing'}],[untagged,{}]]){
    const joined=stitchGroup(records,properties);
    if(result.length&&joined.length){
      try{
        const rest=polygonClipping.difference(joined.flatMap(r=>r.polygons),result.flatMap(r=>r.polygons));
        result.push(...rest.map(polygon=>({polygons:[polygon],...properties})));
        continue;
      }catch{/* Keep the original outlines if clipping fails. */}
    }
    result.push(...joined);
  }
  return result;
}
function stitchGroup(records,properties){
  if(records.length<=1)return records;
  const snap=n=>Math.round(n*10000)/10000;
  try{
    let pieces=records.map(record=>record.polygons.map(p=>p.map(ring=>ring.map(point=>point.map(snap)))));
    // Remove shared boundaries in small groups before combining a long
    // connected shoreline. Large city outlines can contain thousands of tiles.
    while(pieces.length>64){
      const merged=[];
      for(let start=0;start<pieces.length;start+=64)merged.push(polygonClipping.union(...pieces.slice(start,start+64)));
      pieces=merged;
    }
    const merged=polygonClipping.union(...pieces);
    return merged.length?merged.map(polygon=>({polygons:[polygon],...properties})):records;
  }catch{return records;}
}

// A junction between river and lake needs separate heights in a 3D model,
// but drawing their shared edge would add a spurious plotter or laser path.
const outlineCache=new WeakMap();
export function waterDrawingOutlines(records){
  if(!records?.length)return [];
  if(records.length===1)return records;
  if(outlineCache.has(records))return outlineCache.get(records);

  // Union just the groups that can touch. A city can have thousands of
  // isolated ponds and a few touching reaches from tiled or direct OSM data.
  const bounds=new Map(records.map(r=>[r,footprintBounds(r)]));
  let width=1,height=1;
  for(const b of bounds.values()){
    width=Math.max(width,b.maxX);height=Math.max(height,b.maxY);
  }
  const lookup=footprintIndex(records,width,height);
  const remaining=new Set(records),outlines=[],epsilon=.0001;
  for(const seed of records){
    if(!remaining.delete(seed))continue;
    const group=[seed];
    for(let i=0;i<group.length;i++){
      const b=bounds.get(group[i]);
      for(const hit of lookup({minX:b.minX-epsilon,maxX:b.maxX+epsilon,minY:b.minY-epsilon,maxY:b.maxY+epsilon})){
        if(remaining.delete(hit))group.push(hit);
      }
    }
    outlines.push(...stitchTileWater(group,{shorelinesOnly:true}));
  }
  outlineCache.set(records,outlines);
  return outlines;
}
