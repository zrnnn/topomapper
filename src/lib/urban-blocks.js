import {rectangleProbe,onMappedFootprint} from './footprint-mask.js';
import polygonClipping from 'polygon-clipping';
import {footprintIndex,footprintBounds} from './footprint-index.js';
import {boxRing,facadeFrame} from './building-shapes.js';
import {footprintArea} from './buildings.js';
import {mapProjection} from './map-parser.js';
import {createGeometry} from './geometry.js';
import {roadPoints} from './road-style.js';
import {printDetail,printedLineWidth} from './print-detail.js';
import {latitudeY} from './terrain.js';

function lineSegments(roads,detail,layer,scale=100){
  const segments=[];
  for(const road of roads){
    if(road.underground)continue;
    const points=roadPoints(road),margin=Math.max(.4,printedLineWidth(road,layer,detail,scale))/2+.12;
    for(let i=1;i<points.length;i++){
      const a=points[i-1],b=points[i],length=Math.hypot(b[0]-a[0],b[1]-a[1]);
      if(length<.001)continue;
      const frame=facadeFrame([a,b]);
      segments.push({frame,length,margin,frontage:!['motorway','trunk'].includes(road.roadClass),polygons:[[boxRing(-margin,-margin,length+margin,margin).map(frame.world)]]});
    }
  }
  return segments;
}

// Limit land-use estimates to unvisited or failed footprint tiles. A complete
// empty footprint tile describes open space just as a populated tile does.
function gapBounds(state,tiles){
  const {sw,ne}=state.renderBbox,north=latitudeY(ne.lat),south=latitudeY(sw.lat);
  const px=x=>(x*360-180-sw.lng)/(ne.lng-sw.lng)*state.wMm;
  const py=y=>(y-north)/(south-north)*state.hMm;
  return tiles.map(({x,y,z})=>{
    const n=2**z;
    return {polygons:[[boxRing(px(x/n),py(y/n),px((x+1)/n),py((y+1)/n))]]};
  });
}

function obstacles(state,buildings,exclusions){
  const detail=printDetail(state);
  // Protect the courtyard as well as the roof of an identified building.
  return footprintIndex([...buildings.map(b=>({owner:b,polygons:b.polygons.map(p=>[p[0]])})),
    ...exclusions.waterAreas,...exclusions.greenAreas,...lineSegments(exclusions.roadLines,detail,'roads',exclusions.roadScale),
    ...lineSegments(exclusions.waterLines,detail,'rivers',exclusions.riverScale)],state.wMm,state.hMm);
}

export function coverageClearance(state,buildings,exclusions){
  const hard=obstacles(state,buildings,{...exclusions,greenAreas:[]});
  const vegetation=footprintIndex(exclusions.greenAreas,state.wMm,state.hMm);
  const shore=footprintIndex(exclusions.waterAreas,state.wMm,state.hMm);
  return (patch,observedInOSM=false,host=null,addition=false,neighbor=null)=>{
    const bounds=footprintBounds(patch);
    const meets=rectangleProbe(patch.polygons[0][0]);
    const intersects=record=>record.owner!==host&&record.owner!==neighbor&&meets(record.polygons);
    try{
      if([...hard(bounds)].some(intersects))return false;
      // The printed water layer closes sub-nozzle shoreline gaps with a
      // 0.2 mm radius. Keep additions beyond its maximum possible reach.
      if(addition){
        const ring=patch.polygons[0][0],frame=facadeFrame(ring);
        const b=footprintBounds({polygons:[[ring.map(frame.local)]]}),pad=.201;
        const enlarged=boxRing(b.minX-pad,b.minY-pad,b.maxX+pad,b.maxY+pad).map(frame.world);
        const near=shore(footprintBounds({polygons:[[enlarged]]}));
        if(near.size){
          const touchesShore=rectangleProbe(enlarged);
          if([...near].some(r=>touchesShore(r.polygons)))return false;
        }
      }
      // A mapped building centre can identify a pavilion inside a park.
      // Generalized vector and land-use guesses still need clear ground.
      return observedInOSM || ![...vegetation(bounds)].some(intersects);
    }catch{return false;}
  };
}

// A street enlarged to a printable width can cover mapped houses beside
// it. Move a symbol a fraction of a millimetre outward on that same side.
// Shorelines, river corridors, courtyards and road centrelines are barriers
// along the entire move, including for houses beside a junction.
export function roadsidePlacement(state,buildings,exclusions){
  const segments=lineSegments(exclusions.roadLines,printDetail(state),'roads');
  const nearRoad=footprintIndex(segments,state.wMm,state.hMm);
  const core=.035;
  const barriers=obstacles(state,buildings,{...exclusions,greenAreas:[],roadLines:[]});
  const cores=footprintIndex(segments.map(s=>({polygons:[[boxRing(-core,-core,s.length+core,core).map(s.frame.world)]]})),state.wMm,state.hMm);
  return (x,y,minWidth)=>{
    const maxShift=Math.min(.8,1.5*minWidth),choices=[];
    for(const road of nearRoad({minX:x-minWidth,minY:y-minWidth,maxX:x+minWidth,maxY:y+minWidth})){
      const [u,v]=road.frame.local([x,y]),along=Math.max(0,Math.min(u,road.length));
      const distance=Math.hypot(u-along,v);
      if(distance<=core||distance>road.margin+minWidth*.5)continue;
      const [qx,qy]=road.frame.world([along,0]),dx=(x-qx)/distance,dy=(y-qy)/distance;
      const radius=(Math.abs(dx)+Math.abs(dy))*minWidth/2;
      const shift=road.margin+radius+.015-distance;
      if(shift<=0||shift>maxShift)continue;
      const px=x+dx*shift,py=y+dy*shift,w=.005;
      const ring=[[x-dy*w,y+dx*w],[px-dy*w,py+dx*w],[px+dy*w,py-dx*w],[x+dy*w,y-dx*w],[x-dy*w,y+dx*w]];
      const box=footprintBounds({polygons:[[ring]]}),meets=rectangleProbe(ring);
      if([...cores(box),...barriers(box)].some(b=>meets(b.polygons)))continue;
      if(!choices.some(c=>Math.hypot(c.x-px,c.y-py)<.01))choices.push({x:px,y:py,shift});
    }
    return choices.sort((a,b)=>a.shift-b.shift).slice(0,3);
  };
}

export function mappedRoofAt(state,buildings){
  const roofs=footprintIndex(buildings.filter(b=>!b.hide3d&&b.detailSource!=='urban'),state.wMm,state.hMm);
  return (x,y)=>{
    for(const b of roofs({minX:x-.001,minY:y-.001,maxX:x+.001,maxY:y+.001}))
      if(onMappedFootprint(b.polygons,x,y))return true;
    return false;
  };
}

export function surveyedPrintBoxes(state,done){
  const project=mapProjection(state);
  return done.map(({sw,ne})=>{
    const [x0,y1]=project(sw.lat,sw.lng),[x1,y0]=project(ne.lat,ne.lng);
    return {minX:x0,minY:y0,maxX:x1,maxY:y1};
  });
}

export function withoutSurveyedEstimates(state,buildings,done){
  const sections=surveyedPrintBoxes(state,done);
  return buildings.filter(b=>{
    if(b.detailSource!=='urban')return true;
    const box=footprintBounds(b);
    return !sections.some(s=>box.minX<s.maxX&&box.minY<s.maxY&&box.maxX>s.minX&&box.maxY>s.minY);
  });
}

export function clearBlockedGroups(state,buildings,exclusions){
  if(!buildings.some(b=>b.members))return buildings;
  const nearby=obstacles(state,buildings.filter(b=>!b.members&&b.detailSource!=='urban'),exclusions);
  return buildings.flatMap(b=>{
    if(!b.members)return [b];
    const hits=[...nearby(footprintBounds(b))];
    if(!hits.length)return [b];
    try{
      const free=polygonClipping.difference(b.polygons,...hits.map(h=>h.polygons));
      const polygons=free.filter(p=>{
        const bounds=footprintBounds({polygons:[p]});
        return footprintArea(p)>=state.mapFeatures.buildings.minArea &&
          Math.min(bounds.maxX-bounds.minX,bounds.maxY-bounds.minY)>=.4;
      });
      return polygons.length?[{...b,polygons,footprint:polygons.reduce((a,p)=>a+footprintArea(p),0)}]:[];
    }catch{return [];}
  });
}

export function removeSurveyedEstimates(state,buildings,tiles){
  if(!tiles.length||!buildings.some(b=>b.detailSource==='urban'))return buildings;
  const surveyed=footprintIndex(gapBounds(state,tiles),state.wMm,state.hMm);
  return buildings.filter(b=>b.detailSource!=='urban'||!surveyed(footprintBounds(b)).size);
}

export function buildUrbanBlocks(state,urbanAreas,buildings,exclusions,{maxPoints,maxCount,gaps,surveyedTiles=[],generalized=false}){
  const limit=Math.min(Math.floor(maxPoints/5),maxCount);
  if(!urbanAreas.length||limit<1)return [];
  const {wMm:width,hMm:height}=state,detail=printDetail(state);
  const pitch=Math.max(3,Math.max(width,height)/50);
  const index=records=>footprintIndex(records,width,height);
  const urbanAt=index(urbanAreas),buildingsAt=index(buildings.filter(b=>!b.hide3d));
  const surveyedAt=index(gapBounds(state,surveyedTiles));
  const gapAt=gaps?index(gapBounds(state,gaps)):null;
  const roads=lineSegments(exclusions.roadLines||[],detail,'roads'),roadsAt=index(roads);
  const rivers=lineSegments(exclusions.waterLines||[],detail,'rivers');
  const exclusionsAt=index([...(exclusions.waterAreas||[]),...(exclusions.greenAreas||[]),...roads,...rivers]);
  const geometry=createGeometry(state),blocks=[];
  const frames=new Map();
  for(let row=0;row*pitch<height;row++)for(let col=0;col*pitch<width;col++){
    // Stagger the samples. Their axes come from nearby streets or the mapped
    // parcel itself. The estimates leave setbacks and never fill a whole cell.
    const x=(col+(row%2?.7:.3))*pitch,y=(row+.5)*pitch;
    const reach=pitch*1.5,near={minX:x-reach,minY:y-reach,maxX:x+reach,maxY:y+reach};
    const parcels=urbanAt({minX:x-.001,minY:y-.001,maxX:x+.001,maxY:y+.001});
    if(!parcels.size)continue;
    let closest=null,distance=reach;
    for(const road of roadsAt(near)){
      if(!road.frontage)continue;
      const [along,across]=road.frame.local([x,y]);
      const d=Math.hypot(Math.max(-along,along-road.length,0),across);
      if(d<distance){closest=road;distance=d;}
    }
    // At overview zoom the provider intentionally omits ordinary buildings.
    // Infer a block only where both built-up land and a nearby street support it.
    if(generalized && !closest)continue;
    for(const parcel of parcels){
      if(!frames.has(parcel))frames.set(parcel,facadeFrame(parcel.polygons[0][0]));
      const frame=closest?.frame??frames.get(parcel),[u,v]=frame.local([x,y]);
      const commercial=['industrial','commercial','retail'].includes(parcel.landUse);
      const halfLength=Math.min(pitch*.34,Math.max(.67,(commercial?60:30)/detail.metresPerMm/2));
      const halfWidth=Math.min(pitch*.2,Math.max(.42,(commercial?30:15)/detail.metresPerMm/2));
      const ring=boxRing(u-halfLength,v-halfWidth,u+halfLength,v+halfWidth).map(frame.world);
      const polygons=[[ring]],box=footprintBounds({polygons});
      if(box.minX<0||box.minY<0||box.maxX>width||box.maxY>height||ring.some(([x,y])=>!geometry.isInShape(x,y)))continue;
      if(gapAt && ![...gapAt(box)].some(gap=>{
        const b=footprintBounds(gap);
        return box.minX>=b.minX&&box.maxX<=b.maxX&&box.minY>=b.minY&&box.maxY<=b.maxY;
      }))continue;
      if(surveyedAt(box).size||buildingsAt(box).size)continue;
      try{
        if(polygonClipping.difference(polygons,parcel.polygons).length)continue;
        if([...exclusionsAt(box)].some(area=>polygonClipping.intersection(polygons,area.polygons).length))continue;
      }catch{continue;}
      blocks.push({id:`urban/${row}/${col}`,name:'Estimated building block',detailSource:'urban',buildingUse:parcel.landUse,
        height:{metres:9,estimated:true,source:'urban'},footprint:4*halfWidth*halfLength,polygons});
      break;
    }
  }
  // Spend limited slots across the frame rather than filling only the first rows.
  if(blocks.length<=limit)return blocks;
  return Array.from({length:limit},(_,i)=>blocks[Math.floor((i+.5)*blocks.length/limit)]);
}
