import {singleSheet} from './print-layout.js';
export const MAX_PRINT_MM=singleSheet.bed;
export const MIN_PRINT_WIDTH_MM=.4;
export const MIN_DETAIL_MM=0.2;
export const PRINT_DETAIL_MM=0.5;
export const MAP_DETAIL_MULTIPLIER=1.5;
export const MAX_MODEL_LINE_POINTS=40000;

export function metresPerPrintMm(bounds,width){
  const latitude=(bounds.sw.lat+bounds.ne.lat)*Math.PI/360;
  return (bounds.ne.lng-bounds.sw.lng)*Math.PI/180*6371008.8*Math.cos(latitude)/width;
}

export function maxModelWidth(width,height,layout=singleSheet){
  return Math.floor(layout.bed*Math.min(layout.columns,layout.rows*width/height)*100+1e-8)/100;
}

// Grow bounded work allowances with the printed area. A larger grid at the
// same physical size needs no extra source data or modelling memory.
export function printCapacity({wMm,hMm}){
  return Math.max(1,Math.min(2,Math.sqrt((wMm||200)*(hMm||140))/MAX_PRINT_MM));
}

export function printPointBudget(width,height,maximum) {
  // Allow contouring and curved boundaries more than one vertex per feature.
  const cells=width*height/(PRINT_DETAIL_MM**2);
  return Math.min(maximum,Math.ceil(MAP_DETAIL_MULTIPLIER*Math.max(10000,1.5*cells)));
}

export function areaPlan(bounds) {
  const {sw,ne}=bounds;
  const km2=Math.abs((ne.lat-sw.lat)*111.32*(ne.lng-sw.lng)*111.32*Math.cos((ne.lat+sw.lat)*Math.PI/360));
  return {km2,large:km2>25,sections:km2>400?16:km2>25?4:1};
}
export function splitArea(bounds,sections) {
  return splitGrid(bounds,Math.sqrt(sections),Math.sqrt(sections));
}

export function splitGrid({sw,ne},rows,cols) {
  const edge=(low,high,i,count)=>i===count?high:low+(high-low)*i/count;
  const result=[];
  for(let y=0;y<rows;y++)for(let x=0;x<cols;x++){
    result.push({
      sw:{lat:edge(sw.lat,ne.lat,y,rows),lng:edge(sw.lng,ne.lng,x,cols)},
      ne:{lat:edge(sw.lat,ne.lat,y+1,rows),lng:edge(sw.lng,ne.lng,x+1,cols)}
    });
  }
  return result;
}

export function focusArea(bounds,maxKm2){
  const {sw,ne}=bounds;
  const scale=Math.min(1,Math.sqrt(maxKm2/areaPlan(bounds).km2));
  const latitude=(sw.lat+ne.lat)/2,longitude=(sw.lng+ne.lng)/2;
  const halfHeight=(ne.lat-sw.lat)*scale/2,halfWidth=(ne.lng-sw.lng)*scale/2;
  return {sw:{lat:latitude-halfHeight,lng:longitude-halfWidth},ne:{lat:latitude+halfHeight,lng:longitude+halfWidth}};
}

export function detailPlan(bounds,width=200,height=140,overview=false,mode='2d') {
  const {km2}=areaPlan(bounds);
  // Sparse source coverage and city budgets can warrant a coarser terrain
  // grid than the smallest vector feature. Size each axis independently.
  const pitch=km2>25?1:PRINT_DETAIL_MM;
  const samplesPerMm=Math.min(MAP_DETAIL_MULTIPLIER/pitch,1200/Math.max(width,height));
  const count=mm=>1+Math.ceil(mm*samplesPerMm);
  const rows=count(height),cols=count(width),samples=Math.max(rows,cols);
  const metresPerDetail=MIN_DETAIL_MM*Math.sqrt(km2*1e6/(width*height));
  const minArea=!overview&&km2<1?.04:mode==='3d'?.16:PRINT_DETAIL_MM**2;
  // A polygon with area A must have perimeter >= sqrt(4*pi*A).
  // This conservative server filter removes only certainly too-small ways;
  // exact footprint area (and relation holes) is still checked after projection.
  const minPerimeter=overview?Math.floor(Math.sqrt(4*Math.PI*minArea*km2*1e6/(width*height))):0;
  return {samples,rows,cols,minArea,minPerimeter,metresPerDetail};
}
