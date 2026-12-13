import {clipBuildings,buildingPath} from './buildings.js';
import {createGeometry} from './geometry.js';

// Keep coordinates in the assembled drawing until writing a local DXF.
// Intersect vector paths physically so cutters that ignore SVG viewports
// never receive the geometry from adjacent sheets.
const tileBox=({x,y,right,bottom})=>[[x,y],[right,y],[right,bottom],[x,bottom]];

// Reject geometry entirely beside a sheet before clipping. Area records that
// only touch a sheet edge clip to nothing. Polylines clip inclusively, so a
// line lying on the edge is kept for the clipper.
function bounds(points,box={minX:Infinity,minY:Infinity,maxX:-Infinity,maxY:-Infinity}){
  for(const [u,v] of points){
    if(u<box.minX)box.minX=u;if(u>box.maxX)box.maxX=u;
    if(v<box.minY)box.minY=v;if(v>box.maxY)box.maxY=v;
  }
  return box;
}
export function areaOutside(record,{x,y,right,bottom}){
  let box;
  for(const polygon of record.polygons)for(const ring of polygon)box=bounds(ring,box);
  return !!box&&(box.maxX<=x||box.minX>=right||box.maxY<=y||box.minY>=bottom);
}
export function lineOutside(points,{x,y,right,bottom}){
  const box=bounds(points);
  return box.maxX<x||box.minX>right||box.maxY<y||box.minY>bottom;
}

export function sheetFrame(drawing,tile){
  return clipBuildings([{polygons:[[drawing.frame]]}],tileBox(tile))[0];
}

export function sheetDrawing(drawing,tile){
  const {x,y,right,bottom}=tile,box=tileBox(tile);
  const {clipPolylineToPolygon}=createGeometry({});
  // Skip the polygon sweep for records entirely beside this sheet.
  const areas=records=>clipBuildings(records.filter(record=>!areaOutside(record,tile)),box)
    .map(record=>({...record,path:buildingPath(record)}));
  const frame=sheetFrame(drawing,tile);
  if(!frame)return null;
  const lines=records=>records.flatMap(record=>lineOutside(record.points,tile)?[]:clipPolylineToPolygon(record.points,box).map(points=>({
    ...record,points,path:points.map(([a,b],i)=>(i?'L':'M')+a.toFixed(3)+' '+b.toFixed(3)).join(' ')
  })));
  const boundary=ring=>{
    const first=ring[0],last=ring.at(-1);
    const points=first[0]===last[0]&&first[1]===last[1]?ring:[...ring,first];
    return lines([{points}]).filter(line=>line.points.some(([u,v])=>Math.hypot(u-line.points[0][0],v-line.points[0][1])>1e-8));
  };
  const sheet={...drawing,sheetOutline:buildingPath(frame),frame:frame.polygons[0][0],frameLines:boundary(drawing.frame),outlines:{}};
  for(const key of ['green','water','buildings']){
    sheet[key]=areas(drawing[key]);
    // The fill closes along the cut. Only source edges may be stroked.
    sheet.outlines[key]=drawing[key].flatMap(record=>record.polygons.flatMap(polygon=>polygon.flatMap(boundary)));
  }
  for(const key of ['roads','rivers','riversOutsideWater'])sheet[key]=lines(drawing[key]);
  for(const key of ['contours','contoursOutsideWater'])sheet[key]=drawing[key].map(lines);
  // Assign editable labels to the sheet containing their anchor.
  sheet.labels=drawing.labels.filter(p=>p.x>=x&&p.x<right&&p.y>=y&&p.y<bottom);
  return sheet;
}
