import {boxRing,facadeFrame} from './building-shapes.js';
import {ringBounds} from './geometry.js';
import {isMinorRoad,roadClassScale} from './road-style.js';
import {MAP_DETAIL_MULTIPLIER} from './area-plan.js';
import {hasHeightEvidence} from './estimated-height.js';

export const MIN_PRINT_WIDTH_MM=.4;

export function metresPerPrintMm(bounds, width) {
  const latitude=(bounds.sw.lat+bounds.ne.lat)*Math.PI/360;
  return (bounds.ne.lng-bounds.sw.lng)*Math.PI/180*6371008.8*Math.cos(latitude)/width;
}

export function printDetail(state, width=state.wMm) {
  const metresPerMm=metresPerPrintMm(state.renderBbox,width);
  // Local prints need individual footprints. At city scale, curves below a
  // nozzle width and gaps between tiny footprints add work without much detail.
  const generalized=metresPerMm>=18;
  return {
    metresPerMm,generalized,
    minDimension:MIN_PRINT_WIDTH_MM,
    tolerance:(generalized?Math.min(.32,.08+metresPerMm/500):.06)/MAP_DETAIL_MULTIPLIER,
    blockSize:generalized?Math.min(3.5,1.4+metresPerMm/65):0
  };
}

const roadMetres={motorway:24,trunk:16,primary:12,secondary:9,tertiary:7,residential:6,unclassified:5,service:3.5};
const riverMetres={river:8,canal:5,stream:2};

export function printedLineWidth(record, layer, detail, percent) {
  const street=layer==='roads';
  const metres=record.widthMetres || (street?roadMetres[record.roadClass]||5:riverMetres[record.waterway]||8);
  const scale=percent/100;
  const width=metres/detail.metresPerMm*scale;
  const minor=street && isMinorRoad(record.roadClass);
  if(minor && detail.generalized && width<MIN_PRINT_WIDTH_MM)return 0;
  // Keep the main routes distinguishable even on a city print where the
  // mapped widths of every road fall below one printable line.
  const emphasis=street?MIN_PRINT_WIDTH_MM*roadClassScale(record.roadClass)*scale:0;
  return Math.max(MIN_PRINT_WIDTH_MM,width,emphasis);
}

export function aggregateBuildingBlocks(buildings,{blockSize,minDimension,minArea=0,originals=false,offsetX=0,offsetY=0,canPlace}) {
  if(!blockSize)return buildings;
  const buckets=new Map(), kept=[];
  const column=x=>Math.floor((x+offsetX)/blockSize),row=y=>Math.floor((y+offsetY)/blockSize);
  for(const building of buildings){
    const polygon=building.polygons[0];
    if(building.members || building.landmarkModel || (!originals && building.detailSource==='osm') || building.hide3d || building.landmark || building.part || building.height?.metres>=45 || building.polygons.length!==1 || polygon.length!==1){
      kept.push(building);continue;
    }
    const {minX,minY,maxX,maxY}=ringBounds(polygon[0]);
    const width=maxX-minX,height=maxY-minY;
    const local=ringBounds(polygon[0].map(facadeFrame(polygon[0]).local));
    const printable=Math.min(local.maxX-local.minX,local.maxY-local.minY)+1e-8>=minDimension && building.footprint+1e-8>=minArea;
    if(printable || Math.max(width,height)>blockSize*(originals?1:.66) || column(minX)!==column(maxX) || row(minY)!==row(maxY)){
      kept.push(building);continue;
    }
    const key=column(minX)+':'+row(minY);
    if(!buckets.has(key))buckets.set(key,[]);
    buckets.get(key).push({building,minX,minY,maxX,maxY});
  }
  for(const group of buckets.values()){
    if(group.length<(originals?2:3)){kept.push(...group.map(b=>b.building));continue;}
    const reference=group.reduce((a,b)=>a.building.footprint>=b.building.footprint?a:b).building;
    const frame=facadeFrame(reference.polygons[0][0]);
    const boxes=group.map(({building})=>ringBounds(building.polygons[0][0].map(frame.local)));
    const left=Math.min(...boxes.map(b=>b.minX)),right=Math.max(...boxes.map(b=>b.maxX));
    const top=Math.min(...boxes.map(b=>b.minY)),bottom=Math.max(...boxes.map(b=>b.maxY));
    const width=right-left,height=bottom-top;
    // A row of sheds can be long enough for a printable wall even when its
    // depth falls below one extrusion. Widen only across its short axis.
    const padX=originals?Math.max(0,minDimension-width)/2:0;
    const padY=originals?Math.max(0,minDimension-height)/2:0;
    const area=(width+2*padX)*(height+2*padY);
    const built=group.reduce((sum,b)=>sum+b.building.footprint,0);
    const hasGap=(min,max)=>{
      let edge=-Infinity;
      for(const box of [...boxes].sort((a,b)=>a[min]-b[min])){
        if(Number.isFinite(edge)&&box[min]-edge>=minDimension*.75)return true;
        edge=Math.max(edge,box[max]);
      }
      return false;
    };
    if(area<=0 || area+1e-8<minArea || built<area*(originals ? .45 : .65) ||
        Math.max(width,height)<minDimension || Math.min(width+2*padX,height+2*padY)+1e-8<minDimension ||
        hasGap('minX','maxX') || hasGap('minY','maxY')){
      kept.push(...group.map(b=>b.building));continue;
    }
    const heights=group.map(b=>b.building.height).filter(hasHeightEvidence).map(h=>h.metres).sort((a,b)=>a-b);
    const memberId=group.map(b=>String(b.building.id)).sort()[0];
    const ring=boxRing(left-padX,top-padY,right+padX,bottom+padY).map(frame.world);
    const cell=group[0];
    const x0=column(cell.minX)*blockSize-offsetX,y0=row(cell.minY)*blockSize-offsetY;
    if(canPlace && (ring.some(([x,y])=>x<x0-1e-8||x>x0+blockSize+1e-8||y<y0-1e-8||y>y0+blockSize+1e-8)||!canPlace({polygons:[[ring]]}))){
      kept.push(...group.map(b=>b.building));continue;
    }
    kept.push({
      id:'block/'+memberId,name:'Generalized building block',detailSource:originals?'print-block':'vector',vectorRectangle:true,members:group.length,
      polygons:[[ring]],
      footprint:area,height:heights.length?{metres:heights[Math.floor(heights.length/2)],estimated:true,source:'block'}:{metres:9,estimated:true,source:'fallback'}
    });
  }
  return kept;
}
