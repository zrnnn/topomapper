import {splitArea,splitGrid} from './area-plan.js';
import {mapFailure} from './data-budget.js';

// Sequential requests respect public service capacity. Keep a resumable checkpoint
// for the current selection, rather than redownloading completed tiles on retry.
const integerDigits=n=>{let d=1;for(n=Math.abs(n);n>=10;n/=10)d++;return d;};

// Approximate JSON text length without serializing. Map coordinates carry at
// most seven decimals, so fractions count as eight characters. The result stays
// within a few percent above JSON.stringify(value).length.
export function jsonLength(value){
  switch(typeof value){
    case 'string':{
      // Quotes, backslashes and control characters grow when escaped.
      let n=value.length+2;
      if(n<200)for(let i=0;i<value.length;i++){const c=value.charCodeAt(i);if(c===34||c===92)n++;else if(c<32)n+=5;}
      return n;
    }
    case 'number':return Number.isFinite(value)?(value<0)+integerDigits(Math.trunc(value))+(Number.isInteger(value)?0:8):4;
    case 'boolean':return value?4:5;
    case 'object':{
      if(value===null)return 4;
      let size=1;
      if(Array.isArray(value)){
        for(let i=0;i<value.length;i++)size+=(value[i]===undefined||typeof value[i]==='function'?4:jsonLength(value[i]))+1;
        return size+!value.length;
      }
      let empty=true;
      for(const key in value){
        if(!Object.hasOwn(value,key))continue;
        const item=value[key];
        if(item===undefined||typeof item==='function')continue;
        size+=key.length+4+jsonLength(item);empty=false;
      }
      return size+empty;
    }
    default:return 0;
  }
}

export function createMapTileSession(bounds,{tileAreaKm2=9,minSide=1}={}) {
  const {sw,ne}=bounds;
  // Size for the widest latitude in the selection so edge tiles also fit.
  const latitude=Math.max(sw.lat,Math.min(0,ne.lat));
  const width=(ne.lng-sw.lng)*111.32*Math.cos(latitude*Math.PI/180);
  const height=(ne.lat-sw.lat)*111.32;
  const needed=Math.max(minSide*minSide,Math.ceil(width*height/tileAreaKm2));
  if(needed>256)throw new Error('This area needs more than 256 map tiles. Select a smaller region for browser loading.');
  let best;
  for(let rows=minSide;rows<=Math.ceil(needed/minSide);rows++){
    const cols=Math.max(minSide,Math.ceil(needed/rows));
    if(rows*cols>256)continue;
    // Favor fewer requests, breaking near ties in favor of compact tiles.
    const score=rows*cols/needed+.12*Math.abs(Math.log(width*rows/(height*cols)));
    if(!best||score<best.score)best={rows,cols,score};
  }
  const tiles=splitGrid(bounds,best.rows,best.cols);
  return {pending:tiles.map(bounds=>({bounds,depth:0,weight:1/tiles.length})),ready:[],elements:new Map(),done:0,covered:0,total:tiles.length,bytes:0};
}

export async function loadMapTiles(session,{request,signal,progress=()=>{},concurrency=1,maxTiles=16}={}) {
  const check=()=>{if(signal?.aborted)throw new DOMException('Cancelled','AbortError');};
  let fatal=null;
  const worker=async lane=>{while(session.pending.length&&!fatal){
    if(signal?.aborted){fatal=signal.reason;break;}
    const tile=session.pending.shift();
    const report=detail=>progress({done:session.done,total:session.total,covered:session.covered,detail});
    report('Requesting next tile');
    let data;
    try{
      data=await request(tile.bounds,report,lane);
      check();
      if(data.remark||!Array.isArray(data.elements))throw new Error('Incomplete map tile');
    }catch(error){
      if(signal?.aborted){session.pending.unshift(tile);fatal=error;break;}
      if(error.splitRecommended===false||!['size','timeout'].includes(mapFailure(error))||tile.depth>=2||session.total+3>maxTiles){session.pending.unshift(tile);fatal=error;break;}
      const children=splitArea(tile.bounds,4).map(bounds=>({bounds,depth:tile.depth+1,weight:tile.weight/4}));
      session.pending.unshift(...children);session.total+=3;
      report('Tile unavailable · splitting only this tile into four smaller requests');
      continue;
    }
    // Account for retained payload size and deduplicate complete OSM objects by
    // type/id. Keep full relation geometry so polygons crossing tiles stay valid.
    const fresh=new Map();let bytes=0;
    for(const element of data.elements){
      const key=`${element.type}/${element.id}`;
      if(!session.elements.has(key)&&!fresh.has(key)){fresh.set(key,element);bytes+=jsonLength(element)*2;}
    }
    if(session.bytes+bytes>64*1024*1024){
      session.pending.unshift(tile);
      fatal=new Error('Map data exceeds the 64 MB browser budget. Use city overview or select a smaller region.');
      break;
    }
    for(const [key,element] of fresh)session.elements.set(key,element);
    session.ready.push(tile);
    session.bytes+=bytes;session.done++;session.covered+=tile.weight;
    report('Tile loaded and retained');
  }};
  await Promise.all(Array.from({length:Math.max(1,Math.min(3,concurrency,session.pending.length))},(_,lane)=>worker(lane)));
  if(fatal)throw fatal;
  return Array.from(session.elements.values());
}
