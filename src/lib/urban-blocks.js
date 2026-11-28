import polygonClipping from 'polygon-clipping';
import {footprintArea,prepareBuildingLod,limitCityFootprints} from './buildings.js';
import {footprintIndex} from './footprint-index.js';
import {createGeometry} from './geometry.js';
import {lineRings,roadPoints,isMinorRoad} from './road-style.js';
import {printDetail,printedLineWidth} from './print-detail.js';

export function buildUrbanBlocks(state,urbanAreas,buildings,exclusions,{maxPoints,maxCount}) {
  if(!urbanAreas.length||maxPoints<5||maxCount<1)return [];
  const {wMm:width,hMm:height}=state;
  const detail=printDetail(state);
  const cellSize=Math.max(4,Math.max(width,height)/32,detail.blockSize*1.6);
  const footprintAt=footprintIndex(buildings.filter(b=>!b.hide3d),width,height);
  const urbanAt=footprintIndex(urbanAreas,width,height);
  const roads=(exclusions.roadLines||[]).filter(road=>!road.underground&&!isMinorRoad(road.roadClass)).map(road=>({
    points:roadPoints(road),widthMm:printedLineWidth(road,'roads',detail,100)+.24
  }));
  const corridors=lineRings(roads,{joinSegments:4}).map(ring=>({polygons:[[ring.concat([ring[0]])]]}));
  const protectedAt=footprintIndex([...(exclusions.waterAreas||[]),...(exclusions.greenAreas||[]),...corridors],width,height);
  const frame=createGeometry(state).getClipPolygon();
  const outline=[frame.concat([frame[0]])];
  const blocks=[];
  for(let y=0;y<height;y+=cellSize)for(let x=0;x<width;x+=cellSize){
    const box={minX:x,minY:y,maxX:Math.min(x+cellSize,width),maxY:Math.min(y+cellSize,height)};
    const mapped=[...urbanAt(box)];
    // A cell with a mapped building already has coverage. Leave its exact
    // footprint and any courtyard or setback visible.
    if(!mapped.length||footprintAt(box).size)continue;
    const left=x+.12,top=y+.12,right=box.maxX-.12,bottom=box.maxY-.12;
    if(right-left<.4||bottom-top<.4)continue;
    const cell=[[[left,top],[right,top],[right,bottom],[left,bottom],[left,top]]];
    try{
      const clipped=mapped.flatMap(area=>polygonClipping.intersection(area.polygons,cell));
      if(!clipped.length)continue;
      const builtUp=polygonClipping.intersection(polygonClipping.union(clipped),outline);
      if(!builtUp.length)continue;
      const cuts=[...protectedAt(box)].map(area=>area.polygons);
      const polygons=cuts.length?polygonClipping.difference(builtUp,...cuts):builtUp;
      polygons.forEach((polygon,index)=>{
        if(footprintArea(polygon)<Math.max(.8,cellSize*cellSize*.12))return;
        blocks.push({id:`urban/${x}/${y}/${index}`,name:'Estimated building block',detailSource:'urban',
          height:{metres:9,estimated:true,source:'urban'},polygons:[polygon]});
      });
    }catch{ /* Keep other cells if a source polygon cannot be clipped. */ }
  }
  // Keep the clipped boundaries intact so water and park exclusions survive.
  const {buildings:printable}=prepareBuildingLod(blocks,{minArea:.8,minDimension:.4,tolerance:0,maxBuildings:maxCount});
  return limitCityFootprints(printable,maxPoints,maxCount);
}
