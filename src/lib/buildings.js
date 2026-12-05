import {onMappedFootprint} from './footprint-mask.js';
import {footprintBounds,footprintIndex} from './footprint-index.js';
import {boxRing,facadeFrame} from './building-shapes.js';
import polygonClipping from 'polygon-clipping';
import {simplifyPolyline,ringBounds} from './geometry.js';
import {lineRings} from './road-style.js';

// Reuse the relation assembler for landcover, retaining inner rings (islands).
export function parseAreas(elements, project, predicate, attributes) {
  return parseBuildings(elements.filter(el=>predicate(el.tags||{})).map(el=>({...el,tags:{...el.tags,building:'yes'}})),project,attributes);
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

export function buildingUse(tags={}){
  const use=[tags['building:use'],tags.building,tags.subclass,tags.class].find(
    value=>typeof value==='string' && value && value!=='yes' && value!=='building');
  return use?{buildingUse:use}:{};
}

const same = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1]) < 1e-6;
const area = ring => ring.reduce((sum,p,i)=>{const q=ring[(i+1)%ring.length];return sum+p[0]*q[1]-q[0]*p[1];},0)/2;
export const footprintArea = polygon => Math.max(0,Math.abs(area(polygon[0]||[]))-polygon.slice(1).reduce((sum,ring)=>sum+Math.abs(area(ring)),0));

// A wide end of a block can hide a hairline wall from an area/perimeter test.
function boundariesNear(a,b,width){
  const limit=width*width;
  function near(points,edges){
    for(let i=1;i<edges.length;i++){
      const [x,y]=edges[i-1],[u,v]=edges[i],dx=u-x,dy=v-y,len=dx*dx+dy*dy;
      const left=Math.min(x,u)-width,right=Math.max(x,u)+width;
      const top=Math.min(y,v)-width,bottom=Math.max(y,v)+width;
      for(const [px,py] of points){
        if(px<left||px>right||py<top||py>bottom)continue;
        const t=len?Math.max(0,Math.min(1,((px-x)*dx+(py-y)*dy)/len)):0;
        if((px-x-t*dx)**2+(py-y-t*dy)**2<limit)return true;
      }
    }
    return false;
  }
  return near(a,b)||near(b,a);
}

// Work in final print millimetres, before subtracting retained building parts.
// Keep the exterior fixed. Tiny light wells can close, while a large court in a
// thin perimeter block only gives up enough room for a printable roof band.
export function printableCourtyards(building, width) {
  if(building.landmarkModel || !building.polygons.some(p=>p.length>1))return building;
  const perimeter=ring=>ring.slice(1).reduce((sum,p,i)=>sum+Math.hypot(p[0]-ring[i][0],p[1]-ring[i][1]),0);
  const printable=ring=>facadeWidth(ring)>=width && Math.abs(area(ring))>=width*width;
  const polygons=building.polygons.map(polygon=>{
    if(polygon.length<2)return polygon;
    const [outer,...holes]=polygon;
    const thin=2*footprintArea(polygon)<width*polygon.reduce((sum,r)=>sum+perimeter(r),0);
    const kept=holes.filter(printable);
    if(!kept.length)return [outer];
    const collar=ring=>lineRings([{points:ring,widthMm:2*width}]).map(r=>[r]);
    let exterior;
    const courts=[];
    try{
      for(const hole of kept){
        const cutters=[];
        if(thin||boundariesNear(hole,outer,width/2))cutters.push(...(exterior??=collar(outer)));
        for(const other of kept){
          if(other!==hole&&boundariesNear(hole,other,width/2))cutters.push(...collar(other));
        }
        if(!cutters.length){courts.push(hole);continue;}
        for(const pocket of polygonClipping.difference([hole],...cutters)){
          if(pocket.length!==1)return polygon;
          const ring=pocket[0];
          if(printable(ring))courts.push(area(ring)*area(outer)>0?ring.reverse():ring);
        }
      }
      return courts.length===holes.length&&courts.every((r,i)=>r===holes[i])?polygon:[outer,...courts];
    }catch{return polygon;}
  });
  if(polygons.every((p,i)=>p===building.polygons[i]))return building;
  return {...building,polygons,footprint:polygons.reduce((n,p)=>n+footprintArea(p),0)};
}

// Concave courtyard fragments can have a large bounding box but no room for
// even one extrusion. Remove a half-line margin to test the actual roof.
export function hasRoofCore(polygon,width){
  const [outer]=polygon;
  const perimeter=polygon.reduce((sum,r)=>sum+r.slice(1).reduce((n,p,i)=>n+Math.hypot(p[0]-r[i][0],p[1]-r[i][1]),0),0);
  if(footprintArea(polygon)>width*perimeter)return true;
  const {minX,maxX,minY,maxY}=ringBounds(outer);
  const mid=[(minX+maxX)/2,(minY+maxY)/2];
  if(onMappedFootprint([polygon],...mid)&&polygon.every(r=>!boundariesNear([mid],r,width/2)))return true;
  // The box centre often falls in a courtyard or outside an L-shaped roof.
  // A disk clear of every edge proves that a patch survives the inset. The
  // extra micron leaves more than the minimum 1e-6 mm² of printable core.
  const clearance=width/2+.001, side=Math.sign(area(outer));
  const stride=Math.max(1,Math.ceil((outer.length-1)/16));
  for(let i=1;i<outer.length;i+=stride){
    const [x,y]=outer[i-1],[u,v]=outer[i],dx=u-x,dy=v-y,length=Math.hypot(dx,dy);
    if(length<width)continue;
    const inset=side*(clearance+.001)/length;
    const point=[(x+u)/2-dy*inset,(y+v)/2+dx*inset];
    if(onMappedFootprint([polygon],...point)&&polygon.every(r=>!boundariesNear([point],r,clearance)))return true;
  }
  try{
    const margins=lineRings(polygon.map(points=>({points,widthMm:width})));
    const core=polygonClipping.difference(polygon,...margins.map(r=>[r]));
    return core.some(p=>footprintArea(p)>1e-6);
  }catch{return false;}
}

// Stay along a real facade. Widening a whole bounding box could cover the
// street or the entire middle of a U-shaped block.
export function facadeSymbols(polygon,width,minArea){
  const outer=polygon[0],areaMm2=footprintArea(polygon);
  const edges=outer.slice(1).map((q,i)=>({p:outer[i],q,length:Math.hypot(q[0]-outer[i][0],q[1]-outer[i][1])}));
  return edges.sort((a,b)=>b.length-a.length).slice(0,8).filter(e=>e.length>=width).map(({p,q,length})=>{
    const frame=facadeFrame([p,q]);
    const depth=width;
    const span=Math.min(length,Math.max(width,areaMm2/depth));
    if(span*depth+1e-8<minArea)return null;
    const middle=area(outer)>0?depth/4:-depth/4;
    return boxRing((length-span)/2,middle-depth/2,(length+span)/2,middle+depth/2).map(frame.world);
  }).filter(Boolean);
}

export function isLandmark(tags) {
  return Boolean(tags.wikidata || (tags.heritage && tags.heritage !== 'no') ||
    (tags.historic && tags.historic !== 'no') ||
    ['cathedral','castle','monument','stadium'].includes(tags.building));
}

function buildingRank(record) {
  if(record.landmarkModel)return 5;
  if(record.landmark&&record.detailSource==='osm')return 4.5;
  if(record.height?.metres>=45 && record.height.source!=='fallback')return record.detailSource==='osm'?4:3.1;
  if(record.detailSource==='osm')return record.landmark?3.5:3;
  if(record.landmark)return 2.5;
  if(record.detailSource==='urban')return -1;
  if(record.part || record.height?.estimated===false)return 2;
  return record.height?.source==='levels' || (record.height?.source==='tile' && record.height.metres>=50)?1:0;
}
const compareBuildings=(a,b)=>buildingRank(b)-buildingRank(a) || b.footprint-a.footprint ||
  String(a.id??'').localeCompare(String(b.id??''));

const buildingPointCount=building=>building.polygons.reduce((sum,p)=>sum+p.reduce((n,r)=>n+r.length,0),0);

const facadeWidths=new WeakMap();
function facadeWidth(ring){
  let width=facadeWidths.get(ring);
  if(width===undefined){
    const b=ringBounds(ring.map(facadeFrame(ring).local));
    width=Math.min(b.maxX-b.minX,b.maxY-b.minY);
    facadeWidths.set(ring,width);
  }
  return width;
}
export function fitsPrint(building,minArea,minWidth){
  return building.landmarkModel||building.polygons.some(p=>p[0]?.length>=4&&
    footprintArea(p)+1e-8>=minArea&&facadeWidth(p[0])+1e-8>=minWidth);
}

export function prepareBuildingLod(buildings,{minArea=.5,minDimension=0,tolerance=.06,maxBuildings=2500,spread,prominent=false,oriented=false}={}) {
  const original=(buildings||[]).length, originalPoints=(buildings||[]).reduce((sum,b)=>sum+buildingPointCount(b),0);
  const candidates=(buildings||[]).flatMap(building=>{
    let source=building.polygons;
    // A mapped tower can be narrower than a nozzle on a whole-city print.
    // Keep its location and height with a minimum-size conventional footprint.
    if(prominent && !building.landmarkModel && building.height?.metres>=45 && source.length===1 && source[0].length===1){
      const p=source[0],{minX,minY,maxX,maxY}=ringBounds(p[0]);
      const floor=Math.max(.41,Math.sqrt(minArea)+.01);
      if(footprintArea(p)<minArea || Math.min(maxX-minX,maxY-minY)<.4){
        const x=(minX+maxX)/2,y=(minY+maxY)/2,w=Math.max(floor,maxX-minX)/2,h=Math.max(floor,maxY-minY)/2;
        source=[[[[x-w,y-h],[x+w,y-h],[x+w,y+h],[x-w,y+h],[x-w,y-h]]]];
      }
    }
    const polygons=source.filter(polygon=>{
      const ring=polygon[0]||[];
      if(ring.length<4 || (!building.landmarkModel && footprintArea(polygon)+1e-8<minArea))return false;
      if(!minDimension||building.landmarkModel)return true;
      if(oriented)return facadeWidth(ring)+1e-8>=minDimension;
      const {minX,minY,maxX,maxY}=ringBounds(ring);
      return Math.min(maxX-minX,maxY-minY)+1e-8>=minDimension;
    });
    const footprint=polygons.reduce((sum,polygon)=>sum+footprintArea(polygon),0);
    return polygons.length?[{...building,polygons,footprint}]:[];
  }).sort(compareBuildings);
  const selected=spread&&candidates.length>maxBuildings?distributedBuildings(candidates,spread):candidates;
  const limited=selected.slice(0,maxBuildings).map(building=>({...building,polygons:building.polygons.map(polygon=>polygon.map(ring=>{
    if((oriented&&polygon.length>1)||ring.length<=5||tolerance<=0||building.coverageExtended||building.detailSource==='urban')return ring;
    const open=ring.slice(0,-1), simplified=simplifyPolyline(open,tolerance);
    return simplified.length>=3?simplified.concat([simplified[0]]):ring;
  }))}));
  const points=limited.reduce((sum,b)=>sum+buildingPointCount(b),0);
  return {buildings:limited,stats:{original,shown:limited.length,omitted:original-limited.length,originalPoints,points,simplified:Math.max(0,originalPoints-points)}};
}

// Reserve the skyline and landmarks. Visit occupied districts in rounds for
// ordinary originals, then for vectors. Keep the ranking within each district.
function distributedBuildings(sorted,{wMm,hMm}){
  const primary=[],originals=new Map(),vectors=new Map(),estimates=[];
  for(const b of sorted){
    if(b.detailSource==='urban'){estimates.push(b);continue;}
    if(b.landmarkModel||b.landmark||buildingRank(b)>3){primary.push(b);continue;}
    const districts=b.detailSource==='osm'?originals:vectors;
    const box=footprintBounds(b);
    const col=Math.max(0,Math.min(11,Math.floor(6*(box.minX+box.maxX)/wMm)));
    const row=Math.max(0,Math.min(11,Math.floor(6*(box.minY+box.maxY)/hMm)));
    const key=12*row+col;
    if(!districts.has(key))districts.set(key,[]);
    districts.get(key).push(b);
  }
  for(const districts of [originals,vectors]){
    let active=[...districts.values()];
    for(let i=0;active.length;i++){
      const next=[];
      for(const district of active){
        primary.push(district[i]);
        if(district.length>i+1)next.push(district);
      }
      active=next;
    }
  }
  return primary.concat(estimates);
}

// Keep the highest-priority printable footprints that fit. Applying the same ranking
// after each tile bounds memory even when one tile contains thousands of parts.
export function limitCityFootprints(records,maxPoints,maxCount=2500,spread){
  const kept=[];
  if(maxCount<=0||maxPoints<=0)return kept;
  let used=0;
  const ranked=records.slice().sort(compareBuildings);
  const crowded=spread&&(records.length>maxCount||records.reduce((n,b)=>n+buildingPointCount(b),0)>maxPoints);
  let ordered=crowded?distributedBuildings(ranked,spread):ranked;
  if(crowded&&spread.outputMode==='3d'){
    const printable=[],small=[];
    for(const b of ordered)(fitsPrint(b,spread.mapFeatures?.buildings?.minArea??.16,.4)?printable:small).push(b);
    ordered=printable.concat(small);
  }
  for(const building of ordered){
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
  // A typed OSM reference links the same roof across catalogs. Keep the
  // original outline and measured tags, and recover missing roof attributes.
  const donors=new Map();
  for(const tile of tiles)if(tile.overtureId&&tile.osmRef&&!tile.part){
    const previous=donors.get(tile.osmRef);
    if(!donors.has(tile.osmRef)||previous?.overtureId===tile.overtureId)donors.set(tile.osmRef,tile);
    else donors.set(tile.osmRef,null);
  }
  const originals=donors.size?osm.map(raw=>{
    const donor=donors.get(raw.osmRef??raw.id);
    if(!donor||raw.landmarkModel||raw.part)return raw;
    const measured=donor.height?.source==='height'&&(!raw.height||raw.height.estimated);
    return {...raw,overtureId:donor.overtureId,...(measured?{height:donor.height}:{}),
      ...(!raw.roofShape&&donor.roofShape?{roofShape:donor.roofShape,roofHeightM:donor.roofHeightM}:{} )};
  }):osm;
  const parents=originals.filter(record=>!record.part||record.outline);
  const exactIDs=new Set(originals.flatMap(record=>[record.id,record.osmRef]).filter(Boolean));
  const existingParts=originals.filter(record=>record.part);
  const partsNearby=existingParts.length?footprintIndex(existingParts,width,height):null;
  const linkedParents=new Set(parents.map(b=>b.overtureId).filter(Boolean));
  const lookup=footprintIndex(parents,width,height);
  const unmatched=tiles.filter(tile=>{
    if(tile.osmRef&&exactIDs.has(tile.osmRef))return false;
    const area=tile.footprint??tile.polygons.reduce((sum,p)=>sum+footprintArea(p),0);
    const tileBox=footprintBounds(tile);
    if(tile.part&&tile.overtureParent&&linkedParents.has(tile.overtureParent)){
      // Existing OSM parts win even when the surveys disagree slightly.
      if(partsNearby)for(const part of partsNearby(tileBox)){
        try{
          const shared=polygonClipping.intersection(part.polygons,tile.polygons);
          if(shared.some(poly=>footprintArea(poly)>1e-5))return false;
        }catch{return false;}
      }
      // Only a part still inside the live parent can carve its own roof.
      for(const parent of lookup(tileBox))if(parent.overtureId===tile.overtureParent){
        try{
          const shared=polygonClipping.intersection(parent.polygons,tile.polygons);
          if(shared.reduce((sum,p)=>sum+footprintArea(p),0)>=.98*area)return true;
        }catch{return false;}
      }
      return false;
    }
    for(const raw of lookup(tileBox)){
      try{
        const overlap=polygonClipping.intersection(raw.polygons,tile.polygons);
        const covered=overlap.reduce((sum,p)=>sum+footprintArea(p),0);
        if(tile.detailSource==='urban'?covered>1e-4:covered>=area*(tile.members ? .999 : .75))return false;
        // A city roof can already have been widened to nozzle size. Its area
        // no longer matches the narrow tower it stands in for.
        if(raw.landmarkModel && covered>0 && !tile.landmarkModel){
          const modelArea=raw.polygons.reduce((sum,p)=>sum+footprintArea(p),0);
          const sameName=raw.name && tile.name && raw.name.localeCompare(tile.name,undefined,{sensitivity:'base'})===0;
          const a=raw.height?.metres,b=tile.height?.metres;
          const sameTower=a>=45 && tile.height?.estimated===false && Math.abs(a-b)<a*.12;
          const box=footprintBounds(raw);
          const centered=Math.abs(box.minX+box.maxX-tileBox.minX-tileBox.maxX)<(tileBox.maxX-tileBox.minX)*.45 &&
            Math.abs(box.minY+box.maxY-tileBox.minY-tileBox.maxY)<(tileBox.maxY-tileBox.minY)*.45;
          if(covered>=modelArea*.7 && centered && (sameName||sameTower))return false;
        }
      }catch{ /* Keep tile geometry if an overlap cannot be established. */ }
    }
    return true;
  });
  return originals.concat(unmatched);
}

// Finer vector tiles sometimes split a coarse block into many buildings.
// Add detail only in uncovered space so the two resolutions cannot double
// the height or fill a courtyard in an already mapped complex.
export function extraVectorFootprints(buildings,vectors,width,height){
  const mapped=buildings.filter(b=>b.detailSource!=='urban');
  const identities=new Set(mapped.flatMap(b=>[b.id,b.osmRef]).filter(Boolean));
  const nearby=footprintIndex(mapped,width,height);
  return vectors.filter(b=>{
    if(identities.has(b.id)||(b.osmRef&&identities.has(b.osmRef)))return false;
    for(const existing of nearby(footprintBounds(b))){
      try{
        // The exterior protects the open courtyard of the mapped outline too.
        const outer=existing.polygons.map(p=>[p[0]]);
        const overlap=polygonClipping.intersection(outer,b.polygons);
        if(overlap.some(p=>footprintArea(p)>1e-5))return false;
      }catch{return false;}
    }
    return true;
  });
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
      if(part.overtureParent && building.overtureId && part.overtureParent!==building.overtureId)continue;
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
  return water.map((polygon,index)=>({id:`coastline/${index}`,name:'Coastal water',waterLevelM:0,polygons:[polygon]}));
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

export function parseBuildings(elements, project, attributes) {
  const result=[], consumed=new Set(), seen=new Set();
  const geometry = value => Array.isArray(value) && value.every(p=>Number.isFinite(p?.lat)&&Number.isFinite(p.lon)) ? value.map(p=>project(p.lat,p.lon)) : [];
  const add = (element,polygons) => {
    const id=`${element.type}/${element.id}`;
    if(seen.has(id) || !polygons.length) return;
    seen.add(id);
    const tags=element.tags,height=buildingHeight(tags);
    // Keep the original base for clipped frames. A conventional building with
    // a pyramidal roof can have vertical storeys all the way up to its eaves.
    let pyramid;
    if(tags?.tomb==='pyramid'&&tags['roof:shape']==='pyramidal'&&height.source==='height'&&
       polygons.length===1&&polygons[0].length===1&&polygons[0][0].length<=17){
      const roof=buildingHeight({height:tags['roof:height']});
      pyramid={base:polygons[0][0].slice(0,-1),fraction:roof.source==='height'?Math.min(1,roof.metres/height.metres):1};
    }
    const shape=tags?.['roof:shape'],mappedRoof={};
    if(['gabled','hipped','pyramidal'].includes(shape)){
      mappedRoof.roofShape=shape;
      const roof=buildingHeight({height:tags['roof:height']});
      if(roof.source==='height')mappedRoof.roofHeightM=roof.metres;
    }
    result.push({id,polygons,height,...mappedRoof,...(pyramid?{pyramid}:{}),...buildingUse(element.tags),landmark:isLandmark(element.tags),name:String(element.tags?.name || 'Building'),...attributes?.(element.tags)});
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

// A four-corner axis-aligned ring can be clipped by intersecting its extents.
// Validate the full perimeter so courtyards, trapezoids and crossed rings
// always go through the general polygon operation.
function rectangleBounds(ring) {
  if(ring.length!==4 && ring.length!==5)return null;
  const [a,b,c,d,end=a]=ring;
  if(end[0]!==a[0] || end[1]!==a[1] || a[0]===c[0] || a[1]===c[1])return null;
  const horizontal=a[1]===b[1] && b[0]===c[0] && c[1]===d[1] && d[0]===a[0];
  const vertical=a[0]===b[0] && b[1]===c[1] && c[0]===d[0] && d[1]===a[1];
  if(!(horizontal || vertical) || ![...a,...c].every(Number.isFinite))return null;
  return {left:Math.min(a[0],c[0]),right:Math.max(a[0],c[0]),top:Math.min(a[1],c[1]),bottom:Math.max(a[1],c[1])};
}

export function clipBuildings(buildings, clipPolygon, onOmitted=()=>{}) {
  const rectangle=rectangleBounds(clipPolygon);
  const clip=[clipPolygon.concat([clipPolygon[0]])];
  const edges=clipPolygon.map(([x,y],i)=>{
    const [u,v]=clipPolygon[(i+1)%clipPolygon.length],dx=u-x,dy=v-y;
    return {x,y,dx,dy,margin:Math.hypot(dx,dy)*1e-8};
  });
  function strictlyInside(polygons){
    if(edges.length<3)return false;
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(const polygon of polygons)for(const ring of polygon)for(const [x,y] of ring){
      minX=Math.min(minX,x);minY=Math.min(minY,y);
      maxX=Math.max(maxX,x);maxY=Math.max(maxY,y);
    }
    if(!Number.isFinite(minX+minY+maxX+maxY))return false;
    // Test the corner closest to each edge. Fully interior records do not
    // need the frame's edges added to the polygon sweep.
    return edges.every(({x,y,dx,dy,margin})=>
      dx*((dx<0?maxY:minY)-y)-dy*((dy<0?minX:maxX)-x)>margin);
  }
  return buildings.flatMap(building=>{
    if(rectangle && building.polygons.length===1 && building.polygons[0].length===1){
      const bounds=rectangleBounds(building.polygons[0][0]);
      if(bounds){
        const x=Math.max(rectangle.left,bounds.left),y=Math.max(rectangle.top,bounds.top);
        const X=Math.min(rectangle.right,bounds.right),Y=Math.min(rectangle.bottom,bounds.bottom);
        if(x>=X || y>=Y)return [];
        return [{...building,polygons:[[[[x,y],[X,y],[X,Y],[x,Y],[x,y]]]]}];
      }
    }
    let polygons;
    try{
      // Union still normalizes winding, removes duplicate vertices, and
      // resolves intersections within the source, just as clipping does.
      polygons=strictlyInside(building.polygons)?polygonClipping.union(building.polygons):polygonClipping.intersection(building.polygons,clip);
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
