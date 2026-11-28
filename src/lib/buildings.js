import {footprintBounds,footprintIndex} from './footprint-index.js';
import polygonClipping from 'polygon-clipping';
import {simplifyPolyline,ringBounds} from './geometry.js';

// Reuse the relation assembler for landcover, retaining inner rings (islands).
export function parseAreas(elements, project, predicate) {
  return parseBuildings(elements.filter(el=>predicate(el.tags||{})).map(el=>({...el,tags:{...el.tags,building:'yes'}})),project);
}

export function buildingHeight(tags = {}, fallback = 9) {
  const match = String(tags.height ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*(m|metres?|meters?|ft|feet|')?$/i);
  if(match) {
    const metres = Number(match[1]) * (/^(ft|feet|')$/i.test(match[2] || '') ? 0.3048 : 1);
    if(metres > 0 && metres <= 1000) return {metres, estimated:false, source:'height'};
  }
  const levels = Number(tags['building:levels']);
  if(Number.isFinite(levels) && levels > 0 && levels <= 200) return {metres:levels*3, estimated:true, source:'levels'};
  return {metres:fallback, estimated:true, source:'fallback'};
}

const same = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1]) < 1e-6;
const area = ring => ring.reduce((sum,p,i)=>{const q=ring[(i+1)%ring.length];return sum+p[0]*q[1]-q[0]*p[1];},0)/2;
export const footprintArea = polygon => Math.max(0,Math.abs(area(polygon[0]||[]))-polygon.slice(1).reduce((sum,ring)=>sum+Math.abs(area(ring)),0));

export function isLandmark(tags) {
  return Boolean(tags.wikidata || (tags.heritage && tags.heritage !== 'no') ||
    (tags.historic && tags.historic !== 'no') ||
    ['cathedral','castle','monument','stadium'].includes(tags.building));
}

function buildingRank(record) {
  if(record.landmarkModel)return 4;
  if(record.landmark)return 3;
  if(record.detailSource==='osm')return 2.5;
  if(record.part || record.height?.estimated===false)return 2;
  return record.height?.source==='levels' || (record.height?.source==='tile' && record.height.metres>=50)?1:0;
}
const compareBuildings=(a,b)=>buildingRank(b)-buildingRank(a) || b.footprint-a.footprint ||
  String(a.id??'').localeCompare(String(b.id??''));

const buildingPointCount=building=>building.polygons.reduce((sum,p)=>sum+p.reduce((n,r)=>n+r.length,0),0);

export function prepareBuildingLod(buildings,{minArea=.5,minDimension=0,tolerance=.06,maxBuildings=2500}={}) {
  const original=(buildings||[]).length, originalPoints=(buildings||[]).reduce((sum,b)=>sum+buildingPointCount(b),0);
  const candidates=(buildings||[]).flatMap(building=>{
    const polygons=building.polygons.filter(polygon=>{
      const ring=polygon[0]||[];
      if(ring.length<4 || (!building.landmarkModel && footprintArea(polygon)<minArea))return false;
      if(!minDimension)return true;
      const {minX,minY,maxX,maxY}=ringBounds(ring);
      return maxX-minX>=minDimension && maxY-minY>=minDimension;
    });
    const footprint=polygons.reduce((sum,polygon)=>sum+footprintArea(polygon),0);
    return polygons.length?[{...building,polygons,footprint}]:[];
  }).sort(compareBuildings);
  const limited=candidates.slice(0,maxBuildings).map(building=>({...building,polygons:building.polygons.map(polygon=>polygon.map(ring=>{
    if(ring.length<=5||tolerance<=0||building.detailSource==='urban')return ring;
    const open=ring.slice(0,-1), simplified=simplifyPolyline(open,tolerance);
    return simplified.length>=3?simplified.concat([simplified[0]]):ring;
  }))}));
  const points=limited.reduce((sum,b)=>sum+buildingPointCount(b),0);
  return {buildings:limited,stats:{original,shown:limited.length,omitted:original-limited.length,originalPoints,points,simplified:Math.max(0,originalPoints-points)}};
}

// Keep the highest-priority printable footprints that fit. Applying the same ranking
// after each tile bounds memory even when one tile contains thousands of parts.
export function limitCityFootprints(records,maxPoints,maxCount=2500){
  const kept=[];
  if(maxCount<=0||maxPoints<=0)return kept;
  let used=0;
  records.sort(compareBuildings);
  for(const building of records){
    const points=buildingPointCount(building);
    if(used+points>maxPoints)continue;
    kept.push(building);used+=points;
    if(kept.length===maxCount)break;
  }
  return kept;
}

// A tile may contain only one clipped piece of an OSM outline. Compare
// overlap against the tile footprint, including holes, before keeping it.
export function mergeBuildingFootprints(osm,tiles,width,height){
  if(!osm.length)return tiles;
  const parents=osm.filter(record=>!record.part||record.outline);
  const exactIDs=new Set(parents.map(record=>record.id));
  const lookup=footprintIndex(parents,width,height);
  const unmatched=tiles.filter(tile=>{
    if(tile.osmRef&&exactIDs.has(tile.osmRef))return false;
    const area=tile.footprint??tile.polygons.reduce((sum,p)=>sum+footprintArea(p),0);
    for(const raw of lookup(footprintBounds(tile))){
      try{
        const overlap=polygonClipping.intersection(raw.polygons,tile.polygons);
        const covered=overlap.reduce((sum,p)=>sum+footprintArea(p),0);
        if(tile.detailSource==='urban'?covered>1e-4:covered>=area*.75)return false;
      }catch{ /* Keep tile geometry if an overlap cannot be established. */ }
    }
    return true;
  });
  return osm.concat(unmatched);
}

// Carve only retained, printable parts. Tiny or omitted parts leave their
// parent outline intact. Courtyards and uncovered wings remain in the result.
export function separateBuildingParts(buildings,width,height) {
  const parts=buildings.filter(b=>b.part);
  if(!parts.length)return buildings;
  const nearby=footprintIndex(parts,width,height);
  return buildings.flatMap(building=>{
    if(building.part)return [building];
    const cuts=[];
    for(const part of nearby(footprintBounds(building))){
      const shared=polygonClipping.intersection(building.polygons,part.polygons);
      if(shared.reduce((sum,p)=>sum+footprintArea(p),0)>=part.footprint*.98)cuts.push(part.polygons);
    }
    if(!cuts.length)return [building];
    const polygons=polygonClipping.difference(building.polygons,...cuts);
    return polygons.length?[{...building,polygons}]:[];
  });
}

export function coastlineAreas(lines,clipPolygon) {
  const frame=area(clipPolygon)>0?clipPolygon:clipPolygon.slice().reverse();
  const clip=frame.concat([frame[0]]), rings=[], open=[];
  const onSegment=(p,a,b)=>Math.abs((b[0]-a[0])*(p[1]-a[1])-(b[1]-a[1])*(p[0]-a[0]))<1e-4&&p[0]>=Math.min(a[0],b[0])-1e-4&&p[0]<=Math.max(a[0],b[0])+1e-4&&p[1]>=Math.min(a[1],b[1])-1e-4&&p[1]<=Math.max(a[1],b[1])+1e-4;
  const position=p=>{
    const i=frame.findIndex((a,j)=>onSegment(p,a,frame[(j+1)%frame.length]));
    if(i<0)return null;
    const a=frame[i],b=frame[(i+1)%frame.length];
    return (i+Math.hypot(p[0]-a[0],p[1]-a[1])/Math.hypot(b[0]-a[0],b[1]-a[1]))%frame.length;
  };
  for(const line of lines||[]) {
    if(line.length<2)continue;
    if(same(line[0],line.at(-1))){rings.push(line);continue;}
    const start=position(line[0]),end=position(line.at(-1));
    if(start!==null&&end!==null)open.push({line,start,end});
  }
  // In screen coordinates water lies on the positive-winding side of a directed
  // OSM coastline. Follow shorelines and the clockwise frame to polygonize water.
  // Connecting to the next start (not necessarily this line's own start) retains
  // multiple bays, channels and shorelines crossing the same edge.
  const used=new Set(),n=frame.length;
  for(let seed=0;seed<open.length;seed++) {
    if(used.has(seed))continue;
    const ring=[];let current=seed;
    for(let guard=0;guard<=open.length;guard++) {
      if(used.has(current))throw new Error('Coastline geometry is incomplete. Try a smaller area.');
      used.add(current);
      const record=open[current];for(const point of record.line)ring.push(point);
      let next=-1,distance=Infinity;
      open.forEach((candidate,i)=>{
        const delta=(candidate.start-record.end+n)%n;
        if(delta<distance){distance=delta;next=i;}
      });
      for(let vertex=Math.floor(record.end)+1;vertex<record.end+distance-1e-8;vertex++)ring.push(frame[vertex%n]);
      if(next===seed){ring.push(ring[0]);rings.push(ring);break;}
      current=next;
    }
  }
  const waterRings=rings.filter(r=>area(r)>1e-8),landRings=rings.filter(r=>area(r)<-1e-8);
  let water=waterRings.length?polygonClipping.union(...waterRings.map(r=>[r])):landRings.length?[[clip]]:[];
  if(landRings.length&&water.length)water=polygonClipping.difference(water,...landRings.map(r=>[r]));
  return water.map((polygon,index)=>({id:`coastline/${index}`,name:'Coastal water',polygons:[polygon]}));
}

export function joinCoastlines(lines) {
  const pending=Array.from(new Map(lines.filter(l=>l.length>=2).map(l=>[JSON.stringify(l),l.slice()])).values()),result=[];
  while(pending.length){
    let line=pending.pop(),changed=true;
    while(changed&&!same(line[0],line.at(-1))){
      changed=false;
      for(let i=0;i<pending.length;i++){
        const next=pending[i];
        if(same(line.at(-1),next[0])){for(let j=1;j<next.length;j++)line.push(next[j]);}
        else if(same(next.at(-1),line[0]))line=next.slice(0,-1).concat(line);
        else continue;
        pending.splice(i,1);changed=true;break;
      }
    }
    result.push(line);
  }
  return result;
}
function joinRings(segments) {
  const pending = segments.filter(s=>s.length>=2).map(s=>s.slice()), rings=[];
  while(pending.length) {
    let ring=pending.pop(), changed=true;
    while(!same(ring[0],ring.at(-1)) && changed) {
      changed=false;
      for(let i=0;i<pending.length;i++) {
        let segment=pending[i];
        if(same(ring.at(-1),segment.at(-1))) segment=segment.slice().reverse();
        if(same(ring.at(-1),segment[0])) {for(let j=1;j<segment.length;j++)ring.push(segment[j]);pending.splice(i,1);changed=true;break;}
        if(same(ring[0],segment[0])) segment=segment.slice().reverse();
        if(same(ring[0],segment.at(-1))) {ring=segment.slice(0,-1).concat(ring);pending.splice(i,1);changed=true;break;}
      }
    }
    if(ring.length>=4 && same(ring[0],ring.at(-1)) && Math.abs(area(ring))>1e-8) rings.push(ring);
  }
  return rings;
}

export function parseBuildings(elements, project) {
  const result=[], consumed=new Set(), seen=new Set();
  const geometry = value => Array.isArray(value) && value.every(p=>Number.isFinite(p?.lat)&&Number.isFinite(p.lon)) ? value.map(p=>project(p.lat,p.lon)) : [];
  const add = (element,polygons) => {
    const id=`${element.type}/${element.id}`;
    if(seen.has(id) || !polygons.length) return;
    seen.add(id);
    result.push({id,polygons,height:buildingHeight(element.tags),landmark:isLandmark(element.tags),name:String(element.tags?.name || 'Building')});
  };
  // Relations first: suppress duplicate outer ways only when a valid relation is retained.
  for(const element of elements) {
    if(element.type!=='relation' || !element.tags?.building || element.tags.building==='no' || !Array.isArray(element.members)) continue;
    const outer=joinRings(element.members.filter(m=>m && (m.role==='outer'||!m.role)).map(m=>geometry(m.geometry)));
    const inner=joinRings(element.members.filter(m=>m?.role==='inner').map(m=>geometry(m.geometry)));
    try {
      const polygons=outer.length ? polygonClipping.difference(outer.map(r=>[r]),...inner.map(r=>[r])) : [];
      add(element,polygons);
      if(polygons.length) element.members.forEach(m=>{if(m?.type==='way')consumed.add(m.ref);});
    } catch { /* Invalid OSM geometry is omitted; never fabricate a footprint. */ }
  }
  for(const element of elements) {
    if(element.type!=='way'||!element.tags?.building||element.tags.building==='no'||consumed.has(element.id)) continue;
    const rings=joinRings([geometry(element.geometry)]);
    if(rings.length) {
      try { add(element,polygonClipping.union([rings[0]])); } catch { /* Invalid footprint. */ }
    }
  }
  return result;
}

export function clipBuildings(buildings, clipPolygon, onOmitted=()=>{}) {
  const clip=[clipPolygon.concat([clipPolygon[0]])];
  return buildings.flatMap(building=>{
    let polygons;
    try{
      polygons=polygonClipping.intersection(building.polygons,clip);
    }catch{
      // A malformed or nearly coincident ring can prevent the sweep from
      // closing. Isolate the source polygon and retry on a finer print grid.
      const snap=point=>point.map(value=>Math.round(value*100000)/100000);
      const mask=clip.map(ring=>ring.map(snap));
      polygons=building.polygons.flatMap(polygon=>{
        try{return polygonClipping.intersection(polygon.map(ring=>ring.map(snap)),mask);}
        catch{onOmitted();return [];}
      });
    }
    return polygons.length?[{...building,polygons}]:[];
  });
}

export function buildingPath(building) {
  return building.polygons.flatMap(polygon=>polygon.map(ring=>ring.map((p,i)=>`${i?'L':'M'} ${p[0].toFixed(4)} ${p[1].toFixed(4)}`).join(' ')+' Z')).join(' ');
}
