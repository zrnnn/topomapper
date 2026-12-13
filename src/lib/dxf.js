import {EXPORT_NOTICE} from './export-origin.js';
import {DxfWriter, Units, LWPolylineFlags, TextHorizontalAlignment, point2d, point3d} from '@tarikjabiri/dxf';

// Layer colors may arrive as #rgb, #rrggbb or rgb() strings from the editor.
// DXF group 420 needs a 24-bit integer; omit it rather than write NaN.
export function dxfTrueColor(color) {
  const value = String(color ?? '').trim();
  let match = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (match) {
    const hex = match[1].length === 3 ? [...match[1]].map(c => c + c).join('') : match[1];
    return parseInt(hex, 16);
  }
  match = value.match(/^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)/i);
  if (!match) return null;
  const [r, g, b] = match.slice(1, 4).map(n => Math.max(0, Math.min(255, Math.round(Number(n)))));
  return (r << 16) | (g << 8) | b;
}

export function createMapDrawing(heightMm,originX=0,originY=0) {
  const drawing = new DxfWriter();
  drawing.setUnits(Units.Millimeters);
  drawing.setVariable('$ACADVER', {1: 'AC1021'});
  const layers = new Set();
  function layer(name, color) {
    if (!layers.has(name)) {
      const record = drawing.addLayer(name, 7, 'Continuous');
      const value = dxfTrueColor(color);
      if (value !== null) record.trueColor = value;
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
export function writeDrawingDxf(drawing,{height,frame,contours,styles,labels,tile,route}){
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
  if(route?.lines)for(const line of route.lines)writePolyline('ROUTE',line,route.color);
  for(const {name,x,y,size} of labels)writeText('LABELS',name,x,y,size,styles.labels.color);
  const frameOnly=!hasGeometry();
  if(frame){
    if(drawing.frameLines)for(const line of drawing.frameLines)writePolyline('FRAME',line.points,'#6B7280');
    else writePolyline('FRAME',drawing.frame,'#6B7280',true);
  }
  else if(frameOnly&&!tile)throw new Error('No visible features to export.');
  return {dxf:serialize(),frameOnly};
}
