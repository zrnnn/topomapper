import {retryAfterMs} from './request-retry.js';
import {PMTiles,SharedPromiseCache} from 'pmtiles';
import {readVectorSource} from './vector-source.js';
import {cachedBytes,cacheBytes} from './data-cache.js';
import {checkDownloadBudget,DataLimitError,MiB,readBounded} from './data-budget.js';

const catalog='https://stac.overturemaps.org/catalog.json';
const validRelease=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}\.\d{1,3}$/.test(value);
export const overtureSource={name:'Overture Maps Foundation',buildings:'building',layers:{building:'buildings',building_part:'buildings'}};

export async function openBuildingArchive({release,signal,budget,fetchImpl=fetch,progress,stallMs=6500,pending}){
  if(!validRelease(release)){
    release=await readVectorSource([catalog],{signal,budget,fetchImpl,progress,stallMs,pending,maxBytes:128*1024},bytes=>{
      const value=JSON.parse(new TextDecoder().decode(bytes)).latest;
      if(!validRelease(value))throw new Error('Invalid Overture release');
      return value;
    });
  }
  const url='https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/'+release+'/buildings.pmtiles';
  let headerRange,cooldown;
  const samples=new WeakMap();
  const source={
    getKey:()=>url,
    async getBytes(offset,length,rangeSignal){
      if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<1||length>4*MiB)
        throw new DataLimitError('Overture tile exceeds the download limit');
      const key=url+'#'+offset+'-'+length;
      const cached=await cachedBytes(key,length);
      signal?.throwIfAborted();rangeSignal?.throwIfAborted();
      if(cached?.byteLength===length)return {data:cached.buffer};
      if(cooldown?.until>Date.now())throw cooldown;
      checkDownloadBudget(budget);
      // Abort a stalled range, not a slow one: large leaf directories need
      // longer than stallMs on a modest connection while bytes keep arriving.
      const stall=new AbortController();let timer;
      const arm=()=>{clearTimeout(timer);timer=setTimeout(()=>stall.abort(new DOMException('Overture range stalled','TimeoutError')),stallMs);};
      arm();
      const active=AbortSignal.any([signal,rangeSignal,stall.signal].filter(Boolean));
      try{
      const end=offset+length-1;
      const response=await fetchImpl(url,{headers:{Range:'bytes='+offset+'-'+end},signal:active,credentials:'omit',referrerPolicy:'no-referrer'});
      const range=response.headers.get('Content-Range')??'';
      if(response.status!==206||!range.startsWith('bytes '+offset+'-'+end+'/')){
        void response.body?.cancel().catch(()=>{});
        const {status}=response,wait=Math.max(status===429?30000:0,status===429||status===503?retryAfterMs(response):0);
        const reason=status===206||status===200?'range unavailable':'HTTP '+status+(status===429?' rate limit reached':'');
        const error=Object.assign(new Error('Overture '+reason+(wait?' · retry in '+Math.ceil(wait/1000)+' s':'')),{status,until:Date.now()+wait});
        if(wait)cooldown=error;
        throw error;
      }
      const bytes=await readBounded(response,{maxBytes:length,budget,signal:active,onProgress:arm});
      if(bytes.length!==length)throw new Error('Incomplete Overture range');
      const record={key,bytes};
      if(offset===0)headerRange=record;
      else samples.set(bytes.buffer,record);
      return {data:bytes.buffer};
      }finally{clearTimeout(timer);}
    }
  };
  async function decompress(data,compression){
    let result=data;
    if(compression!==1){
      if(compression!==2)throw new Error('Unsupported Overture compression');
      const stream=new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
      result=(await readBounded(new Response(stream),{maxBytes:8*MiB,signal})).buffer;
    }
    const record=samples.get(data);
    if(record)samples.set(result,record);
    return result;
  }
  // Only persist byte ranges after their consumer has accepted the contents.
  const accept=data=>{
    const record=samples.get(data);
    if(record){void cacheBytes(record.key,record.bytes);samples.delete(data);}
  };
  const directories=new SharedPromiseCache(32,true,async(data,compression)=>{
    const result=await decompress(data,compression);
    // Each directory entry requires at least four one-byte varints.
    const bytes=new Uint8Array(result);
    let entries=0;
    for(let i=0;i<5;i++){
      if(i>=bytes.length)throw new Error('Incomplete Overture directory');
      entries+=(bytes[i]&127)*2**(7*i);
      if(bytes[i]<128)break;
    }
    if(entries<1||entries>(bytes.length-1)/4)throw new Error('Invalid Overture directory');
    accept(result);
    return result;
  });
  const archive=new PMTiles(source,directories,decompress);
  const header=await archive.getHeader();
  if(header.tileType!==1||header.maxZoom<12)throw new Error('Unsupported Overture buildings archive');
  if(headerRange)void cacheBytes(headerRange.key,headerRange.bytes);
  return {release,archive,accept,meta:{maxzoom:Math.min(header.maxZoom,14),vector_layers:[{id:'building',minzoom:12}]}};
}
