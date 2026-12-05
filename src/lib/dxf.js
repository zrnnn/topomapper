import {EXPORT_NOTICE} from './export-origin.js';
import {DxfWriter, Units, LWPolylineFlags, TextHorizontalAlignment, point2d, point3d} from '@tarikjabiri/dxf';

export function createMapDrawing(heightMm,originX=0,originY=0) {
  const drawing = new DxfWriter();
  drawing.setUnits(Units.Millimeters);
  drawing.setVariable('$ACADVER', {1: 'AC1021'});
  const layers = new Set();
  function layer(name, color) {
    if (!layers.has(name)) {
      const record = drawing.addLayer(name, 7, 'Continuous');
      record.trueColor = parseInt(color.slice(1), 16);
      layers.add(name);
    }
    return name;
  }
  function writePolyline(name, points, color, forceClosed) {
    if (points.length < 2) return;
    const first = points[0], last = points.at(-1);
    const repeated = first[0] === last[0] && first[1] === last[1];
    const closed = forceClosed ?? repeated;
    const vertices = closed && repeated ? points.slice(0, -1) : points;
    if (vertices.length < (closed ? 3 : 2)) return;
    drawing.addLWPolyline(vertices.map(([x,y]) => ({point: point2d(x-originX, heightMm+originY-y)})), {
      layerName: layer(name, color), flags: closed ? LWPolylineFlags.Closed : 0
    });
  }
  function writeText(name, text, x, y, height, color) {
    const value = String(text).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    if (!value) return;
    const at = point3d(x-originX, heightMm+originY-y, 0);
    drawing.addText(at, height, value, {layerName: layer(name, color),
      horizontalAlignment: TextHorizontalAlignment.Center, secondAlignmentPoint: at});
  }
  return {writePolyline, writeText, hasGeometry:()=>layers.size>0, serialize: () => drawing.stringify().replace('2\nHEADER\n', `2\nHEADER\n999\n${EXPORT_NOTICE}\n`)};
}
export function writeDrawingDxf(drawing,{height,frame,contours,styles,labels,tile}){
  const {writePolyline,writeText,serialize,hasGeometry}=createMapDrawing(tile?.height??height,tile?.x,tile?.y);
  const water=styles.waterAreas,waterVisible=water.enabled&&(water.opacity??100)>0;
  const contourLines=waterVisible?drawing.contoursOutsideWater??drawing.contours:drawing.contours;
  if(contours.enabled)for(const group of contourLines){
    for(const line of group)writePolyline('CONTOURS',line.points,contours.color);
  }
  for(const [key,style,layer] of [
    ['buildings',styles.buildings,'BUILDINGS'],['green',styles.greenAreas,'GREEN_AREAS'],['water',styles.waterAreas,'WATER_AREAS']
  ]){
    if(!style.enabled)continue;
    if(drawing.outlines){
      for(const line of drawing.outlines[key])writePolyline(layer,line.points,key==='buildings'?style.outline:style.color);
      continue;
    }
    for(const {polygons} of drawing[key])for(const polygon of polygons)for(const ring of polygon){
      writePolyline(layer,ring,key==='buildings'?style.outline:style.color,true);
    }
  }
  const rivers=waterVisible?drawing.riversOutsideWater??drawing.rivers:drawing.rivers;
  if(styles.rivers.enabled)for(const line of rivers)writePolyline('RIVERS',line.points,styles.rivers.color);
  if(styles.roads.enabled)for(const line of drawing.roads){
    writePolyline('ROADS_'+String(line.roadClass||'road').toUpperCase(),line.points,styles.roads.color);
  }
  for(const {name,x,y,size} of labels)writeText('LABELS',name,x,y,size,styles.labels.color);
  const frameOnly=!hasGeometry();
  if(frame){
    if(drawing.frameLines)for(const line of drawing.frameLines)writePolyline('FRAME',line.points,'#6B7280');
    else writePolyline('FRAME',drawing.frame,'#6B7280',true);
  }
  else if(frameOnly&&!tile)throw new Error('No visible features to export.');
  return {dxf:serialize(),frameOnly};
}
