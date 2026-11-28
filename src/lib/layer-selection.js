import {selectionPolicy} from './selection-policy.js';
import {metresPerPrintMm} from './print-detail.js';

export const LAYER_CHOICES=[
  ['terrain','Terrain relief','Elevation, shading and contour lines'],
  ['water','Water areas','Lakes, reservoirs and coastlines'],
  ['green','Green areas','Forests, parks and grassland'],
  ['rivers','Rivers','Rivers, streams and canals'],
  ['roads','Roads','Major roads and connecting streets'],
  ['minorRoads','Smaller streets','Residential and service roads'],
  ['buildings','Buildings','Footprints, raised buildings and linked 3D landmarks'],
  ['labels','Place names','Cities, towns and peaks (2D only)']
];
export function selectedLayers(state){
  return {terrain:true,water:true,green:true,rivers:true,roads:true,labels:true,
    buildings:state.includeBuildings!==false,minorRoads:state.includeMinorRoads!==false,...state.loadLayers};
}
export function requestedStages(state){
  const layers=selectedLayers(state);
  return [...(layers.water||layers.green||layers.labels?['areas']:[]),
    ...(layers.rivers?['rivers']:[]),...(layers.roads?['roads']:[]),...(layers.buildings?['buildings']:[])];
}
export function filterSelectedLayers(data,state){
  const layers=selectedLayers(state),keys={waterAreas:'water',greenAreas:'green',waterLines:'rivers',roadLines:'roads',buildings:'buildings',labels:'labels'};
  return Object.fromEntries(Object.entries(keys).map(([key,layer])=>[key,layers[layer]?(data[key]||[]):[]]));
}
// A successful empty response is complete. Feature counts alone cannot tell
// us whether a lake is absent or whether its provider never answered.
export function incompleteMapLayers(status, selection){
  const completed=new Set(status.completed);
  if(completed.has('areas'))for(const key of ['water','green','labels'])completed.add(key);
  if(!status.completed && status.loaded && !status.error)return [];
  return LAYER_CHOICES.filter(([key])=>key!=='terrain' && key!=='minorRoads' &&
    selection[key] && !completed.has(key)).map(([key])=>key);
}
export function mapCoverageNotice(missing){
  if(!missing.length)return '';
  const names=LAYER_CHOICES.filter(([key])=>missing.includes(key)).map(([,name])=>name.toLowerCase());
  return 'Incomplete map coverage for '+names.join(', ')+'. You can download the available layers now or use Retry map layers for another attempt.';
}
export function layerWarning(bounds,mode,layers,width=200){
  const policy=selectionPolicy(bounds,mode);
  const metres=metresPerPrintMm(bounds,width);
  if(metres<18&&!policy.overviewRecommended)return '';
  const messages=[];
  if(layers.buildings)messages.push('Larger buildings are kept. Dense groups of small footprints may become single blocks.');
  if(mode==='3d'&&layers.roads)messages.push('Streets below 0.5 mm on the print are skipped.');
  return messages.length?`City-scale detail · 1 mm covers about ${Math.round(metres)} m. ${messages.join(' ')}`:'';
}
