import polygonClipping from 'polygon-clipping';
import earcut, {flatten, deviation} from 'earcut';
import {createTerrainSurface} from './mesh.js';
import {printDetail} from './print-detail.js';
import {buildingRiseMm,hasHeightEvidence} from './estimated-height.js';

class TriangulationError extends Error {}

const samePoint=(a,b)=>a[0]===b[0]&&a[1]===b[1];

function openRing(ring){
  const points=[];
  for(const [rawX,rawY] of ring){
    if(!Number.isFinite(rawX)||!Number.isFinite(rawY))throw new TriangulationError('Non-finite footprint coordinate.');
    // Round at the precision used to create printable solids.
    const point=[Math.fround(rawX),Math.fround(rawY)];
    if(!points.length||!samePoint(point,points.at(-1)))points.push(point);
  }
  if(points.length>1&&samePoint(points[0],points.at(-1)))points.pop();
  return points;
}

export function extrudeBuilding(polygon, bottom, top) {
  if(!Number.isFinite(top)||!Number.isFinite(bottom)||top<=bottom) throw new Error('Invalid building height.');
  const rings=polygon.map(openRing);
  if(!rings.length||rings.some(ring=>ring.length<3))throw new TriangulationError('Footprint ring collapsed.');
  const data=flatten(rings), indices=earcut(data.vertices,data.holes,2);
  const areaError=deviation(data.vertices,data.holes,2,indices);
  if(!indices.length||!Number.isFinite(areaError)||areaError>1e-6)throw new TriangulationError('Footprint triangulation produced an incomplete surface.');
  const points=rings.flat(), n=points.length;
  const mesh={v:points.map(p=>[...p,bottom]).concat(points.map(p=>[...p,top])),t:[]};
  const edges=new Map();
  for(let i=0;i<indices.length;i+=3) {
    let [a,b,c]=indices.slice(i,i+3);
    const [p,q,r]=[points[a],points[b],points[c]];
    const signedArea=(q[0]-p[0])*(r[1]-p[1])-(q[1]-p[1])*(r[0]-p[0]);
    if(!signedArea)throw new TriangulationError('Footprint triangulation produced a flat triangle.');
    if(signedArea<0) [b,c]=[c,b];
    mesh.t.push([a+n,b+n,c+n],[a,c,b]);
    for(const [u,v] of [[a,b],[b,c],[c,a]]) {
      const key=[Math.min(u,v),Math.max(u,v)].join(',');
      const edge=edges.get(key);
      if(!edge)edges.set(key,{a:u,b:v,interior:false});
      else if(edge.interior||edge.a===u)throw new TriangulationError('Footprint triangulation produced an overlapping edge.');
      else edge.interior=true;
    }
  }
  const boundary=new Set();
  for(const {a,b,interior} of edges.values())if(!interior){
    const position=points[a].join(',');
    if(boundary.has(position))throw new TriangulationError('Footprint boundary touches itself.');
    boundary.add(position);
    mesh.t.push([a+n,a,b],[a+n,b,b+n]);
  }
  return mesh;
}

function repairFootprint(polygon,roof,engine){
  let rings,repaired=[];
  try{
    rings=polygon.map(openRing);
    if(rings[0]?.length<3)return [];
    rings=rings.filter(ring=>ring.length>=3);
    if(rings.length)repaired=polygonClipping.union(rings.map(ring=>ring.concat([ring[0]])));
  }catch{ /* A second polygon engine can still recover the boundary. */ }
  const pieces=[];
  for(const polygon of repaired){
    const top=roof(polygon);
    try{pieces.push({mesh:extrudeBuilding(polygon,0,top),roof:top});}
    catch(error){if(!(error instanceof TriangulationError))throw error;}
  }
  if((pieces.length&&pieces.length===repaired.length)||!engine||!rings?.length)return pieces;

  // A touching ring can be valid after a different polygon fill and
  // triangulation. Use the solid engine only for the failing footprints.
  let section,simplified,solid;
  try{
    section=new engine.CrossSection(rings,'EvenOdd');
    simplified=section.simplify(.001);
    if(simplified.isEmpty())return pieces;
    const top=roof(simplified.toPolygons().map(ring=>ring.concat([ring[0]])));
    solid=simplified.extrude(top);
    if(solid.status()!=='NoError'||solid.isEmpty())return pieces;
    const {numProp,vertProperties,triVerts}=solid.getMesh();
    const v=Array.from({length:vertProperties.length/numProp},(_,i)=>Array.from(vertProperties.subarray(i*numProp,i*numProp+3)));
    const t=Array.from({length:triVerts.length/3},(_,i)=>Array.from(triVerts.subarray(i*3,i*3+3)));
    return [{mesh:{v,t},roof:top}];
  }catch(error){
    if(/memory|allocation|abort/i.test(String(error)))throw error;
    return pieces;
  }finally{
    solid?.delete();simplified?.delete();section?.delete();
  }
}

export function* buildingMeshes(state, buildings, options = {}) {
  const scale=Number(options.buildingScale ?? 1), fallback=Number(options.fallbackHeight ?? 9);
  if(!Number.isFinite(scale)||scale<0.1||scale>10||!Number.isFinite(fallback)||fallback<1||fallback>100) throw new Error('Check the building height settings.');
  const surface=options.surface??createTerrainSurface(state,options);
  if(!state.renderBbox)throw new Error('Generate the map again to establish building scale.');
  const {metresPerMm,generalized}=printDetail(state);
  if(!Number.isFinite(metresPerMm)||metresPerMm<=0)throw new Error('Generate the map again to establish building scale.');
  const issues=options.issues??{repaired:0,skipped:0};
  const minimum=Math.max(options.minimumHeight??0,generalized ? .2 : 0);
  const heights={cityScale:generalized,variation:options.variation,nearby:options.nearby};
  for(const building of buildings){
    if(building.landmarkModel){
      const {mesh,credit}=building.landmarkModel;
      let ground=Infinity;
      for(const [x,y,z] of mesh.v){if(z<=1e-5)ground=Math.min(ground,surface.heightAt(x,y));}
      const base=Math.max(.2,ground-.25);
      yield {record:building,mesh:{v:mesh.v.map(([x,y,z])=>[x,y,base+z*scale]),t:mesh.t},landmark:building,credit};
      continue;
    }
    // Vector providers pack disconnected buildings with the same attributes
    // into one feature. Keep the rings of each roof (including its courtyard)
    // together, and give each unknown roof its own size, location and seed.
    const perRoof=building.detailSource==='vector'&&!building.osmRef&&!building.members&&building.polygons.length>1&&!hasHeightEvidence(building.height);
    const sharedRise=perRoof?0:buildingRiseMm(building,metresPerMm,fallback,minimum,heights);
    for(const polygon of building.polygons){
      const height=scale*(perRoof?buildingRiseMm(building,metresPerMm,fallback,minimum,{...heights,polygon}):sharedRise);
      const roof=(piece)=>{
        // A mapped height is measured from the lowest contact with the terrain.
        // Sample the actual smoothed mesh along the walls, including courtyards.
        let ground=Infinity;
        for(const ring of piece)for(let i=1;i<ring.length;i++){
          const a=ring[i-1],b=ring[i],dx=b[0]-a[0],dy=b[1]-a[1];
          const steps=Math.max(1,Math.ceil(2*Math.max(Math.abs(dx)/surface.stepX,Math.abs(dy)/surface.stepY)));
          for(let j=0;j<steps;j++){
            ground=Math.min(ground,surface.heightAt(a[0]+dx*j/steps,a[1]+dy*j/steps));
          }
        }
        if(!Number.isFinite(ground))throw new TriangulationError('Footprint has no valid terrain contact.');
        return ground+height;
      };
      try{
        const top=roof(polygon);
        yield {record:building,mesh:extrudeBuilding(polygon,0,top),roof:top};
      }catch(error){
        if(!(error instanceof TriangulationError))throw error;
        const pieces=repairFootprint(polygon,roof,options.engine);
        if(pieces.length){
          issues.repaired++;
          for(const piece of pieces)yield {record:building,...piece};
        }else issues.skipped++;
      }
    }
  }
}

export function buildBuildingMeshes(state,buildings,options){
  return [...buildingMeshes(state,buildings,options)];
}
