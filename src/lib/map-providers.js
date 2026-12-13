// These global services accept a personal key in one documented path segment.
export const keyedProviders=[
  ['NextGIS','https://overpass.nextgis.com/{key}/api/interpreter'],
  ['FairwayMapper','https://api.fairwaymapper.com/k/{key}/api/interpreter'],
  ['Geofabrik','https://overpass.geofabrik.de/{key}/api/interpreter'],
  ['Tracestrack','https://api.tracestrack.com/overpass/{key}/interpreter'],
  ['Overspan','https://api.overspan.dev/{key}/api/interpreter'],
  ['Mapsource','https://api.mapsource.io/{key}/interpreter'],
  ['Overpass.ch','https://api.overpass.ch/v1/{key}/interpreter']
];

export function personalEndpoint(provider,value) {
  const template=keyedProviders.find(([name])=>name===provider)?.[1];
  const key=value.trim();
  if(!template || !key || key==='.' || key==='..')return null;
  return template.replace('{key}',()=>encodeURIComponent(key));
}

// Extracts published at https://ovp.dresel.systems/. At edges use global data,
// since a successful empty regional query cannot indicate missing coverage.
const windows=[
  [43,-5,55,26,'api'],[37,7,47,18,'api'],[36,-9.5,44,4,'api'],[55,6,63,25,'api'],[50,-10,59,2,'api'],
  [27,-124,49,-66,'api-na'],[49,-130,60,-60,'api-na'],
  [9.5,-85.4,10.9,-83.2,'api-ca'],[13,-87,15,-84,'api-ca'],[14,-91.8,16,-89.4,'api-ca'],
  [-52,-73,9,-36,'api-sa'],
  [9,68,37,88,'api-as'],[8,88,40,121,'api-as'],[30,128,46,146,'api-as'],
  [-34,16,23,40,'api-af'],[23,16,31,32,'api-af'],[5,-16,30,16,'api-af'],
  [-44,113,-10,154,'api-oc'],[-48,166,-34,179,'api-oc']
];
export function regionalEndpoint({sw,ne}) {
  if(sw.lng>=ne.lng||sw.lat>=ne.lat)return null;
  const window=windows.find(([s,w,n,e])=>sw.lat>=s && sw.lng>=w && ne.lat<=n && ne.lng<=e);
  return window?'https://ovp.dresel.systems/'+window[4]+'/interpreter':null;
}

// Use independent local operators only inside these interior windows.
export function localMirror({sw,ne}){
  if(sw.lng>=ne.lng||sw.lat>=ne.lat)return null;
  const within=(s,w,n,e)=>sw.lat>=s&&sw.lng>=w&&ne.lat<=n&&ne.lng<=e;
  if(within(3,-77,8,-73)||within(4,-73,6,-72))return 'https://overpass.osm.lat/api/interpreter';
  if(within(37,-79,38.4,-77.05))return 'https://overpass.maprva.org/api/interpreter';
  return null;
}

export function isRegionalMirror(url){
  return ['ovp.dresel.systems','overpass.osm.lat','overpass.maprva.org'].includes(new URL(url).hostname);
}

// Equivalent hosts for the same elevation tiles. The S3 virtual-host name
// serves the same bucket; VersaTiles mirrors Mapterhorn byte for byte.
// The first entry is the canonical address used as the cache identity.
export const TERRAIN_MIRRORS={
  terrarium:['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png',
    'https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png'],
  mapterhorn:['https://tiles.mapterhorn.com/{z}/{x}/{y}.webp',
    'https://tiles.versatiles.org/tiles/elevation-raster/{z}/{x}/{y}']
};
// Small metadata documents that show whether a tile host answers. S3 has no
// small public document, so its aliases are ranked from real tile timings.
export const TERRAIN_PROBES={
  mapterhorn:['https://tiles.mapterhorn.com/tilejson.json','https://tiles.versatiles.org/tiles/elevation-raster/tiles.json']
};
export const tileAddress=(template,z,x,y)=>template.replaceAll('{z}',z).replaceAll('{x}',x).replaceAll('{y}',y);
