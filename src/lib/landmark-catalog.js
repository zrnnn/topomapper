import catalog from './landmark-index.json' with {type:'json'};
import {cacheBytes,cachedBytes} from './data-cache.js';
import {readBounded} from './data-budget.js';
import {mapProjection} from './map-parser.js';
import {createGeometry} from './geometry.js';

// Pinned CC BY 4.0 manifests. Each index row holds id, title, latitude, longitude and height in metres.
const revision='e9619339dd3d74d81cb87302e4692082e0c3dbff';
const library='https://raw.githubusercontent.com/codriver-io/codriver-3d-assets/'+revision+'/public/models/buildings/';
const license='https://creativecommons.org/licenses/by/4.0/';
const catalogCredit=name=>name+' by Codriver / 9570-6198 Québec inc., CC BY 4.0 ('+license+'), https://3d-assets.codriver.io/ · placement © OpenStreetMap contributors · adapted for printing';
export function landmarkAsset(element){
  if(element.type==='codriver')return {id:'codriver/'+element.id,url:library+element.id+'-far.glb',source:'Codriver',credit:catalogCredit(element.tags.name)};
  const id=element.tags['3dmr'];
  return {id,url:'https://3dmr.eu/api/model/'+id,source:'3D Model Repository',credit:'3D Model Repository · '+(element.tags.name||'Landmark '+id)+' (https://3dmr.eu/model/'+id+', adapted for printing)'};
}

export async function nearbyLandmarks(state,{signal,budget,fetchImpl}){
  const {sw,ne}=state.renderBbox,lat=(sw.lat+ne.lat)/2,lon=(sw.lng+ne.lng)/2;
  const project=mapProjection(state),shape=createGeometry(state);
  const inside=(y,x)=>y>=sw.lat&&y<=ne.lat&&x>=sw.lng&&x<=ne.lng&&shape.isInShape(...project(y,x));
  const elements=[];
  for(const [id,name,y,x,height] of catalog){
    if(inside(y,x))elements.push({type:'codriver',id,lat:y,lon:x,tags:{name},height});
  }
  elements.sort((a,b)=>b.height-a.height||a.id.localeCompare(b.id));
  const range=Math.ceil(Math.hypot(ne.lat-sw.lat,(ne.lng-sw.lng)*Math.cos(lat*Math.PI/180))*55800);
  const body=JSON.stringify({lat,lon,range,format:['id','latitude','longitude','title'],page:1});
  const key='3dmr-nearby:'+body;
  try{
    let bytes=await cachedBytes(key);
    if(!bytes){
      const transfer=AbortSignal.any([signal,AbortSignal.timeout(9000)]);
      // The service accepts a JSON body but rejects OPTIONS. A text/plain
      // POST is a simple CORS request from static sites such as GitHub Pages.
      const response=await fetchImpl('https://3dmr.eu/api/search/full',{method:'POST',body,signal:transfer,credentials:'omit',redirect:'error'});
      if(!response.ok){void response.body?.cancel().catch(()=>{});throw new Error('HTTP '+response.status);}
      bytes=await readBounded(response,{maxBytes:128*1024,budget,signal:transfer});
    }
    const rows=JSON.parse(new TextDecoder().decode(bytes));
    if(!Array.isArray(rows))throw new Error('Invalid location search response');
    for(const row of rows){
      if(!Array.isArray(row))continue;
      const [id,y,x,title]=row;
      if(Number.isSafeInteger(id)&&id>0&&id<1e9&&Number.isFinite(y)&&Number.isFinite(x)&&inside(y,x))
        elements.push({type:'repository',id,lat:y,lon:x,tags:{'3dmr':String(id),name:String(title??'Landmark').slice(0,120)}});
    }
    void cacheBytes(key,bytes);
    return {elements};
  }catch(error){
    return {elements,warning:'3D Model Repository location search unavailable ('+error.message+')'};
  }
}
