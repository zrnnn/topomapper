import catalog from './landmark-index.json' with {type:'json'};
import {cacheBytes,cachedBytes} from './data-cache.js';
import {readBounded} from './data-budget.js';
import {mapProjection} from './map-parser.js';
import {createGeometry} from './geometry.js';

// Pinned CC BY 4.0 manifests. Each index row holds id, title, latitude, longitude and height in metres.
const revision='e9619339dd3d74d81cb87302e4692082e0c3dbff';
const library='https://raw.githubusercontent.com/codriver-io/codriver-3d-assets/'+revision+'/public/models/buildings/';
const license='https://creativecommons.org/licenses/by/4.0/';
const searchLimit=128*1024;
// These local printable scans retain the present-day faces. Coordinates are
// the centres of their mapped OSM outlines, independent of the Giza preset.
const pyramidScans=[
  {id:'khufu',way:4420397,name:'Great Pyramid of Giza (Khufu)',lat:29.9791700,lon:31.1342122,author:'ianicolo',url:new URL('./landmarks/khufu.glb',import.meta.url).href},
  {id:'khafre',way:4420396,name:'Pyramid of Khafre',lat:29.97598955,lon:31.13073655,author:'pierre391',url:new URL('./landmarks/khafre.glb',import.meta.url).href},
  {id:'menkaure',way:4420398,name:'Pyramid of Menkaure',lat:29.97250955,lon:31.12826095,author:'PolarNick239',url:new URL('./landmarks/menkaure.glb',import.meta.url).href}
];
function locationRows(bytes){
  const data=JSON.parse(new TextDecoder().decode(bytes));
  if(!Array.isArray(data))throw new Error('Invalid location search response');
  const rows=data.filter(row=>Array.isArray(row)&&Number.isSafeInteger(row[0])&&row[0]>0&&row[0]<1e9&&
    Number.isFinite(row[1])&&Math.abs(row[1])<=90&&Number.isFinite(row[2])&&Math.abs(row[2])<=180);
  if(data.length&&!rows.length)throw new Error('The location search returned unusable coordinates');
  return rows;
}
const catalogCredit=name=>name+' by Codriver / 9570-6198 Québec inc., CC BY 4.0 ('+license+'), https://3d-assets.codriver.io/ · placement © OpenStreetMap contributors · adapted for printing';
export function landmarkAsset(element){
  if(element.type==='scan'){
    const scan=pyramidScans.find(row=>row.id===element.id);
    return {id:'scan/'+scan.id,url:scan.url,source:'Giza photogrammetry',
      credit:scan.name+' scan by '+scan.author+', CC BY 4.0 ('+license+'), aligned by George Philippou, adapted for printing by Topomapper · https://zrnnn.github.io/topomapper/landmark-credits.txt'};
  }
  if(element.type==='codriver')return {id:'codriver/'+element.id,url:library+element.id+'-far.glb',source:'Codriver',credit:catalogCredit(element.tags.name)};
  const id=element.tags['3dmr'];
  return {id,url:'https://3dmr.eu/api/model/'+id,source:'3D Model Repository',credit:'3D Model Repository · '+(element.tags.name||'Landmark '+id)+' (https://3dmr.eu/model/'+id+', adapted for printing)'};
}

export async function nearbyLandmarks(state,{signal,budget,fetchImpl,onCatalog}){
  const {sw,ne}=state.renderBbox,lat=(sw.lat+ne.lat)/2,lon=(sw.lng+ne.lng)/2;
  const project=mapProjection(state),shape=createGeometry(state);
  const inside=(y,x)=>y>=sw.lat&&y<=ne.lat&&x>=sw.lng&&x<=ne.lng&&shape.isInShape(...project(y,x));
  const elements=[];
  for(const [id,name,y,x,height] of catalog){
    if(inside(y,x))elements.push({type:'codriver',id,lat:y,lon:x,tags:{name},height});
  }
  elements.sort((a,b)=>b.height-a.height||a.id.localeCompare(b.id));
  const scans=pyramidScans.filter(row=>inside(row.lat,row.lon)).map(({id,way,name,lat,lon})=>
    ({type:'scan',id,osmId:'way/'+way,lat,lon,tags:{name}}));
  elements.unshift(...scans);
  onCatalog?.(elements.slice());
  const range=Math.ceil(Math.hypot(ne.lat-sw.lat,(ne.lng-sw.lng)*Math.cos(lat*Math.PI/180))*55800);
  const body=JSON.stringify({lat,lon,range,format:['id','latitude','longitude','title'],page:1});
  const key='3dmr-nearby:'+body;
  try{
    const cached=await cachedBytes(key,searchLimit);
    signal.throwIfAborted();
    let rows;
    if(cached){
      try{rows=locationRows(cached);}catch{ /* Replace the unusable entry. */ }
    }
    if(!rows){
      const transfer=AbortSignal.any([signal,AbortSignal.timeout(9000)]);
      // The service accepts a JSON body but rejects OPTIONS. A text/plain
      // POST is a simple CORS request from static sites such as GitHub Pages.
      const response=await fetchImpl('https://3dmr.eu/api/search/full',{method:'POST',body,signal:transfer,credentials:'omit',redirect:'error'});
      if(!response.ok){void response.body?.cancel().catch(()=>{});throw new Error('HTTP '+response.status);}
      const bytes=await readBounded(response,{maxBytes:searchLimit,budget,signal:transfer});
      rows=locationRows(bytes);
      void cacheBytes(key,bytes);
    }
    for(const row of rows){
      const [id,y,x,title]=row;
      if(inside(y,x))
        elements.push({type:'repository',id,lat:y,lon:x,tags:{'3dmr':String(id),name:String(title??'Landmark').slice(0,120)}});
    }
    return {elements};
  }catch(error){
    return {elements,warning:'3D Model Repository location search unavailable ('+error.message+')'};
  }
}
