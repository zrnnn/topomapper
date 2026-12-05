import {gradeRiverGrid} from './river-surface.js';
import {createGeometry,ringBounds} from './geometry.js';
import {footprintIndex} from './footprint-index.js';
import {onMappedFootprint} from './footprint-mask.js';
import {buildTerrainMesh,manifoldMesh,terrainBand} from './mesh.js';
import {metresPerPrintMm,MIN_PRINT_WIDTH_MM} from './print-detail.js';

function onFrame(x,y,frame){
  return frame.some(([ax,ay],i)=>{
    const [bx,by]=frame[(i+1)%frame.length],dx=bx-ax,dy=by-ay;
    const t=Math.max(0,Math.min(1,((x-ax)*dx+(y-ay)*dy)/(dx*dx+dy*dy)));
    return Math.hypot(x-ax-t*dx,y-ay-t*dy)<.001;
  });
}

// Sample the original DEM by shoreline distance, independent of preview mesh
// quality and shoreline vertex density. Frame cuts and island shores are not banks.
function shorelineLevel(polygon,state,geometry,frame){
  const ring=polygon[0],edges=[],samples=[];
  const sample=(x,y)=>geometry.getZInterpolated(x/state.wMm,y/state.hMm);
  let length=0;
  for(let i=0;i<ring.length;i++){
    const [x,y]=ring[i],[u,v]=ring[(i+1)%ring.length],dx=u-x,dy=v-y,span=Math.hypot(dx,dy);
    if(span===0||onFrame(x+dx/2,y+dy/2,frame))continue;
    edges.push({x,y,dx,dy,span,start:length});length+=span;
  }
  if(length){
    const count=Math.max(8,Math.min(128,Math.ceil(length*Math.max(state.terrainData.cols/state.wMm,state.terrainData.rows/state.hMm))));
    let edge=0;
    for(let i=0;i<count;i++){
      const distance=(i+.5)*length/count;
      while(edge+1<edges.length&&edges[edge+1].start<=distance)edge++;
      const {x,y,dx,dy,start,span}=edges[edge],t=(distance-start)/span;
      samples.push(sample(x+t*dx,y+t*dy));
    }
  }else{
    // A frame entirely inside an untagged lake may contain no shoreline.
    const {minX,minY,maxX,maxY}=ringBounds(ring);
    for(let j=0;j<9;j++)for(let i=0;i<9;i++){
      const x=minX+(i+.5)*(maxX-minX)/9,y=minY+(j+.5)*(maxY-minY)/9;
      if(onMappedFootprint([polygon],x,y))samples.push(sample(x,y));
    }
    if(!samples.length)samples.push(sample(...ring[0]));
  }
  samples.sort((a,b)=>a-b);
  return (samples[(samples.length-1)>>1]+samples[samples.length>>1])/2;
}

export function waterFootprint(engine,records,frame,keep){
  if(!records.length)return null;
  const C=engine.CrossSection;
  const raw=keep(new C(records.flatMap(r=>r.polygons.flat()),'NonZero'));
  const radius=MIN_PRINT_WIDTH_MM/2;
  const closed=keep(keep(raw.offset(radius,'Round',2,12)).offset(-radius,'Round',2,12));
  // Preserve surveyed shoreline vertices. Only the additions that close
  // sub-nozzle gaps need cleanup after the round offset operation.
  const fill=keep(keep(closed.subtract(raw)).simplify(.005));
  const cleaned=fill.isEmpty()?raw:keep(raw.add(fill));
  return keep(cleaned.intersect(keep(new C([frame],'NonZero'))));
}

function waterBodies(engine,input,geometry,scale,keep){
  const state=input.state,frame=geometry.getClipPolygon(),C=engine.CrossSection;
  const mask=waterFootprint(engine,input.water,frame,keep);
  if(!mask||!scale)return {bodies:[],mask};
  const flowing=input.water.filter(record=>record.waterProfile==='flowing');
  if(flowing.length===input.water.length)return {bodies:[],mask,flowMask:mask};
  const tagged=input.water.flatMap(record=>{
    if(record.waterProfile==='flowing')return [];
    if(Number.isFinite(record.waterLevelM))return [record];
    // Older saved coastline records still have their source ID.
    return /^coastline\/|^\d+\/\d+\/\d+\/ocean\//.test(record.id??'')?[{...record,waterLevelM:0}]:[];
  });
  let levelMask=mask,flowMask;
  if(flowing.length){
    flowMask=waterFootprint(engine,flowing,frame,keep);
    // A broader, unclassified water polygon from another provider must not
    // level a river. At a surveyed lake or ocean, its mapped datum wins.
    if(tagged.length){
      const fixed=keep(new C(tagged.flatMap(r=>r.polygons.flat()),'NonZero'));
      flowMask=keep(flowMask.subtract(fixed));
    }
    levelMask=keep(mask.subtract(flowMask));
  }
  const lookup=footprintIndex(tagged,state.wMm,state.hMm),known=new Map(),bodies=[];
  function add(section,level){
    // decompose() returns independent outlines, each with its own holes.
    const polygon=section.toPolygons();
    if(!polygon.length)return;
    const relative=Number.isFinite(level)&&Number.isFinite(state.terrainData.min)
      ?level-state.terrainData.min:shorelineLevel(polygon,state,geometry,frame);
    bodies.push({section,polygons:[polygon],relative});
  }
  for(const piece of levelMask.decompose()){
    keep(piece);
    const {min,max}=piece.bounds(),levels=new Set(),candidates=[];
    for(const record of lookup({minX:min[0],minY:min[1],maxX:max[0],maxY:max[1]})){
      if(!known.has(record)){
        const section=keep(new C(record.polygons.flat(),'NonZero'));
        known.set(record,{section,area:section.area()});
      }
      const {section,area}=known.get(record),hit=keep(piece.intersect(section));
      if(hit.area()>1e-8){
        levels.add(record.waterLevelM);
        candidates.push({level:record.waterLevelM,hit,area});
      }
    }
    if(levels.size<=1){add(piece,levels.keys().next().value);continue;}
    // Keep distinct datums at dams. In an overlap, the more local outline
    // takes priority over a broader polygon from another provider or zoom.
    candidates.sort((a,b)=>a.area-b.area||a.level-b.level);
    const assigned=new Map();
    let remaining=piece;
    for(const {level,hit} of candidates){
      if(remaining.isEmpty())break;
      const covered=keep(remaining.intersect(hit));
      if(covered.isEmpty())continue;
      if(!assigned.has(level))assigned.set(level,[]);
      assigned.get(level).push(covered);
      remaining=keep(remaining.subtract(covered));
    }
    for(const [level,sections] of assigned){
      const region=sections.length===1?sections[0]:keep(C.union(sections));
      for(const body of region.decompose())add(keep(body),level);
    }
    for(const body of remaining.decompose())add(keep(body));
  }
  return {bodies,mask,levelMask,flowMask};
}

// Elevation samples average land and water across the shoreline. Blend the
// sampled bank back to the lake datum over a short strip before cutting the
// inlay. Doing this on the terrain grid also updates every layer that sits on it.
function gradeShoreline(grid,{rows,cols,stepX,stepY},bodies,frame,width,scale){
  const radiusSquared=width*width;
  const distances=new Float64Array(grid.length).fill(radiusSquared);
  const datums=new Float64Array(grid.length);
  for(const {polygons,relative} of bodies){
    for(const ring of polygons[0]){
      for(let i=0,j=ring.length-1;i<ring.length;j=i++){
        const [x,y]=ring[j], [u,v]=ring[i], dx=u-x,dy=v-y;
        const lengthSquared=dx*dx+dy*dy;
        if(!lengthSquared||onFrame((x+u)/2,(y+v)/2,frame))continue;
        const firstCol=Math.max(0,Math.ceil((Math.min(x,u)-width)/stepX));
        const lastCol=Math.min(cols-1,Math.floor((Math.max(x,u)+width)/stepX));
        const firstRow=Math.max(0,Math.ceil((Math.min(y,v)-width)/stepY));
        const lastRow=Math.min(rows-1,Math.floor((Math.max(y,v)+width)/stepY));
        for(let row=firstRow;row<=lastRow;row++){
          for(let col=firstCol;col<=lastCol;col++){
            const index=row*cols+col, px=col*stepX-x, py=row*stepY-y;
            const t=Math.max(0,Math.min(1,(px*dx+py*dy)/lengthSquared));
            const distance=(px-t*dx)**2+(py-t*dy)**2;
            if(distance>=distances[index])continue;
            distances[index]=distance;
            datums[index]=relative;
          }
        }
      }
    }
  }
  // Keep the ordinary triangulation, but avoid tiny height edits on flat maps
  // where the exact vertical shoreline already prints cleanly.
  const tolerance=.2/scale;
  for(let index=0;index<grid.length;index++){
    if(distances[index]>=radiusSquared)continue;
    const difference=datums[index]-grid[index];
    const correction=Math.max(0,Math.abs(difference)-tolerance)*Math.sign(difference);
    const t=Math.sqrt(distances[index])/width;
    grid[index]+=correction*(1-t*t*(3-2*t));
  }
}

// Boolean cuts retain the original face groups. Measuring just the surviving
// land surface excludes buried lakebeds, bottom caps and vertical frame walls.
function lowestLand(solid,topID,low){
  const {triVerts,vertProperties,numProp,runIndex,runOriginalID}=solid.getMesh();
  for(let run=0;run<runOriginalID.length;run++){
    if(runOriginalID[run]!==topID)continue;
    for(let i=runIndex[run];i<runIndex[run+1];i++)low=Math.min(low,vertProperties[triVerts[i]*numProp+2]);
  }
  return low;
}

// A surface DEM can contain the monument itself. Estimate the platform from
// the four sides outside the scan, then seat the scan on that platform once.
function gradeFoundations(grid,{rows,cols,stepX,stepY},foundations,state,geometry){
  for(const {minX,maxX,minY,maxY} of foundations){
    const span=Math.min(maxX-minX,maxY-minY);
    if(span<2*Math.max(stepX,stepY))continue;
    const inset=span*.08,samples=[];
    for(const t of [.125,.375,.625,.875]){
      const x=minX+t*(maxX-minX),y=minY+t*(maxY-minY);
      for(const [px,py] of [[x,minY-inset],[x,maxY+inset],[minX-inset,y],[maxX+inset,y]])
        samples.push(geometry.getZInterpolated(px/state.wMm,py/state.hMm));
    }
    samples.sort((a,b)=>a-b);
    const level=(samples[7]+samples[8])/2;
    const blend=Math.max(inset,stepX,stepY);
    for(let r=Math.max(0,Math.floor((minY-blend-stepY)/stepY));r<=Math.min(rows-1,Math.ceil((maxY+blend+stepY)/stepY));r++){
      for(let c=Math.max(0,Math.floor((minX-blend-stepX)/stepX));c<=Math.min(cols-1,Math.ceil((maxX+blend+stepX)/stepX));c++){
        const x=c*stepX,y=r*stepY;
        const distance=Math.max(0,minX-x-stepX,x-maxX-stepX,minY-y-stepY,y-maxY-stepY);
        const weight=Math.max(0,1-distance/blend);
        const i=r*cols+c;
        grid[i]+=(level-grid[i])*weight;
      }
    }
  }
}

// Replace complete vertical columns so high DEM samples cannot break through
// the water, and low DEM samples receive ground beneath the thin colored skin.
export function modelTerrain(engine,input,settings,options,keep){
  const s=input.state,geometry=createGeometry(s);
  const scale=settings.terrain&&!/^Flat base/i.test(s.terrainData.source??'')
    ?settings.relief/100/metresPerPrintMm(s.renderBbox,s.wMm):0;
  const {bodies,mask,levelMask,flowMask}=waterBodies(engine,input,geometry,scale,keep);
  const lowest=bodies.reduce((lo,b)=>Math.min(lo,b.relative),0);
  const base=settings.base-lowest*scale;
  const demStep=Math.max(s.wMm/Math.max(1,s.terrainData.cols-1),s.hMm/Math.max(1,s.terrainData.rows-1));
  const printStep=Math.max(s.wMm,s.hMm)/Math.min(settings.resolution,80);
  const bankWidth=Math.min(4,Math.max(.8,1.5*printStep,2*demStep));
  const foundations=[];
  for(const building of input.buildings)if(building.landmarkModel?.foundation)foundations.push(building.landmarkModel.foundation);
  const conditionGrid=(grid,spacing)=>{
    if(flowMask && scale){
      const polygons=flowMask.decompose().map(piece=>keep(piece).toPolygons());
      gradeRiverGrid(grid,spacing,polygons,input.flowLines??[],(x,y)=>geometry.getZInterpolated(x/s.wMm,y/s.hMm),scale);
    }
    if(foundations.length)gradeFoundations(grid,spacing,foundations,s,geometry);
    if(bodies.length&&options.targetHeight>.2)gradeShoreline(grid,spacing,bodies,geometry.getClipPolygon(),bankWidth,scale);
  };
  const mesh=buildTerrainMesh(s,{...options,base,conditionGrid});
  const groups=new Map();
  for(const body of bodies){
    body.level=Math.fround(settings.base+(body.relative-lowest)*scale);
    if(!groups.has(body.level))groups.set(body.level,[]);
    groups.get(body.level).push(body.section);
  }
  const levels=[...groups].map(([z,sections])=>({z,section:sections.length===1?sections[0]:keep(engine.CrossSection.union(sections))}));
  const top=levels.reduce((max,b)=>Math.max(max,b.z),base+options.targetHeight);
  const changed=!!levels.length && (options.targetHeight>0||levels.some(b=>b.z!==base));
  const flat=!options.targetHeight && !changed;
  const fromMesh=m=>keep(manifoldMesh(engine,m));
  // Reuse a single water cutter for all ordinary bands. A skyscraper socket
  // can require a taller column.
  const column=changed?keep(levelMask.extrude(top+10)):null;
  const stack=(upper,lower,clip)=>{
    const solids=[];
    for(const {section,z} of levels){
      const footprint=clip?keep(section.intersect(clip)):section;
      if(!footprint.isEmpty())solids.push(keep(keep(footprint.extrude(upper(z)-lower(z))).translate([0,0,lower(z)])));
    }
    return solids.length===1?solids[0]:keep(engine.Manifold.union(solids));
  };
  function replace(solid,upper,lower){
    if(!changed)return solid;
    const ceiling=solid.boundingBox().max[2];
    const cutter=ceiling<=top+10?column:keep(levelMask.extrude(ceiling+1));
    return keep(keep(solid.subtract(cutter)).add(stack(upper,lower)));
  }
  let ground;
  const band=(upper,lower)=>replace(fromMesh(terrainBand(mesh,upper,lower)),upper,lower);
  function waterSkin(section,lower){
    if(!flowMask)return stack(z=>z,lower,section);
    const reach=levelMask?keep(flowMask.intersect(section)):section;
    if(reach.isEmpty())return stack(z=>z,lower,section);
    // Keep the exact terrain triangulation on both sides of a river inlay.
    const rawBand=fromMesh(terrainBand(mesh,z=>z,lower));
    const river=keep(rawBand.intersect(keep(reach.extrude(top+1))));
    return levels.length?keep(river.add(stack(z=>z,lower,section))):river;
  }
  function surfaceSkin(lower){
    const bands=new Map();
    return (section,rise,layer)=>{
      if(layer==='water')return waterSkin(section,lower);
      // Parks and river lines have already been clipped against the water
      // mask. Roads can cross a level body and need both heights.
      const crossesWater=changed&&layer!=='green'&&layer!=='rivers';
      const land=crossesWater?keep(section.subtract(levelMask)):section;
      // Check each datum against only the submerged road network. A city
      // can have hundreds of water levels and thousands of dry streets.
      const wet=crossesWater?keep(section.intersect(levelMask)):null;
      const level=wet&&!wet.isEmpty()?stack(z=>z+rise,lower,wet):null;
      if(level&&land.isEmpty())return level;
      // Clip the footprint before intersecting it with the terrain band.
      // Intersecting after a 3D shoreline cut can tilt the socket walls.
      if(!bands.has(rise))bands.set(rise,fromMesh(terrainBand(mesh,z=>z+rise,lower)));
      const draped=keep(bands.get(rise).intersect(keep(land.extrude(top+rise+1))));
      return level&&!level.isEmpty()?keep(draped.add(level)):draped;
    };
  }
  let surface=mesh.surface;
  if(changed){
    const lookup=footprintIndex(bodies,s.wMm,s.hMm);
    surface={...mesh.surface,waterCeiling(bounds){
      let z=-Infinity;
      for(const body of lookup(bounds))z=Math.max(z,body.level);
      return z;
    },heightAt(x,y){
      for(const body of lookup({minX:x-1e-8,minY:y-1e-8,maxX:x+1e-8,maxY:y+1e-8})){
        if(onMappedFootprint(body.polygons,x,y))return body.level;
      }
      return mesh.surface.heightAt(x,y);
    }};
  }
  let low=Infinity,high=-Infinity;
  if(changed){
    const topID=engine.Manifold.reserveIDs(2);
    const raw=keep(manifoldMesh(engine,mesh,{runIndex:Uint32Array.of(0,3*mesh.topFaces,3*mesh.t.length),
      runOriginalID:Uint32Array.of(topID,topID+1)}));
    ground=replace(raw,z=>z,()=>0);
    for(const level of levels)low=Math.min(low,level.z);
    if(low>settings.base)low=lowestLand(ground,topID,low);
    high=ground.boundingBox().max[2];
  }else{
    for(let i=0;i<mesh.topVertices;i++){
      const z=mesh.v[i][2];
      low=Math.min(low,z);high=Math.max(high,z);
    }
  }
  if(!Number.isFinite(low)||!Number.isFinite(high))throw new Error('The printable terrain has no measurable surface.');
  const bottomZ=Math.max(0,low-settings.base);
  // Keep the construction datum for shoreline and socket operations. Raise
  // the underside alone, then place every finished part on the same print bed.
  const above=(solid,z)=>bottomZ && solid.boundingBox().min[2]<z
    ?keep(solid.trimByPlane([0,0,1],z)):solid;
  let backing;
  return {mesh,surface,mask,top,flat,band,surfaceSkin,bottomZ,reliefHeight:Math.max(0,high-low),above,
    get ground(){return backing??=above(ground??fromMesh(mesh),bottomZ);}};
}
