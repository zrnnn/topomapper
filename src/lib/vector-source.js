import {cachedBytes,cacheBytes} from './data-cache.js';
import {readBounded,checkDownloadBudget,DataLimitError,downloadDetail,shareRequest} from './data-budget.js';
import {retryAfterMs} from './request-retry.js';

const cooldowns=new Map();

export function tileManifest(bytes,source){
  const meta=JSON.parse(new TextDecoder().decode(bytes));
  const templates=new Set();
  for(const path of Array.isArray(meta?.tiles)?meta.tiles:[]){
    if(typeof path!=='string' || path.length>4096 || !['{x}','{y}','{z}'].every(token=>path.includes(token)))continue;
    try{
      const url=new URL(path,source);
      if(url.protocol!=='https:' || url.username || url.password || url.hash)continue;
      const template=url.href.replace(/%7B([xyz])%7D/gi,'{$1}');
      if(!['{x}','{y}','{z}'].every(token=>template.includes(token)))continue;
      templates.add(template);
      if(templates.size===3)break;
    }catch{ /* Try the next advertised address. */ }
  }
  if(!templates.size)throw new Error('No usable tile address');
  if(!Number.isInteger(meta.maxzoom)||meta.maxzoom<0||meta.maxzoom>30)delete meta.maxzoom;
  if(!Array.isArray(meta.vector_layers))delete meta.vector_layers;
  else meta.vector_layers=meta.vector_layers.filter(layer=>typeof layer?.id==='string');
  return {meta,templates:[...templates],preferred:0};
}

async function download(url,{signal,progress,budget,fetchImpl,stallMs,maxBytes}){
  checkDownloadBudget(budget);
  const host=new URL(url).hostname,pause=cooldowns.get(host);
  if(pause?.until>Date.now()){
    // `paused`: no request was sent, so lane governors should not count it again.
    throw Object.assign(new Error(host+': HTTP '+pause.status+' · retry in '+Math.ceil((pause.until-Date.now())/1000)+' s'),{status:pause.status,paused:true});
  }
  if(pause)cooldowns.delete(host);
  const stall=new AbortController();
  const requestSignal=signal?AbortSignal.any([signal,stall.signal]):stall.signal;
  let timer;
  const arm=()=>{clearTimeout(timer);timer=setTimeout(()=>stall.abort(),stallMs);};
  progress('Connecting to '+host+'…');
  arm();
  try{
    let response;
    try{response=await fetchImpl(url,{signal:requestSignal,credentials:'omit',referrerPolicy:'no-referrer'});}
    catch{throw new Error(host+': connection failed');}
    if(!response.ok){
      const status=response.status,retry=retryAfterMs(response);
      let wait=0;
      if(status===429)wait=Math.max(30000,retry);
      if(status===503)wait=retry;
      if(wait)cooldowns.set(host,{until:Math.max(cooldowns.get(host)?.until??0,Date.now()+wait),status});
      void response.body?.cancel().catch(()=>{});
      throw Object.assign(new Error(host+': HTTP '+status+(status===429?' rate limit reached':'')+(wait?' · retry in '+Math.ceil(wait/1000)+' s':'')),{status});
    }
    return await readBounded(response,{signal:requestSignal,budget,maxBytes,onProgress:p=>{
      arm();progress(downloadDetail(url,p));
    }});
  }catch(error){
    signal?.throwIfAborted();
    if(stall.signal.aborted)throw new Error(host+': tile download stalled');
    if(error instanceof DataLimitError || error.status)throw error;
    throw new Error(host+': connection failed');
  }finally{clearTimeout(timer);}
}

// TileJSON addresses in one manifest serve the same tileset. A second
// provider has its own manifest, cache identity, and geometry decoder.
export async function readVectorSource(urls,{
  signal,budget,pending,fetchImpl=fetch,progress=()=>{},stallMs=6500,maxBytes=4*1024*1024,preference,cacheOnly=false
},decode){
  const key='vector-v2:'+urls[0];
  const hit=await cachedBytes(key,maxBytes);
  signal?.throwIfAborted();
  if(hit){
    try{
      const result=decode(hit);
      progress('Using cached data from '+new URL(urls[0]).hostname);
      return result;
    }catch(error){
      if(error instanceof DataLimitError)throw error;
    }
  }
  if(cacheOnly)return undefined;
  const first=preference?.preferred??0;
  const failures=[];
  for(let turn=0;turn<urls.length;turn++){
    signal?.throwIfAborted();
    const index=(first+turn)%urls.length,url=urls[index],host=new URL(url).hostname;
    if(turn)progress('Trying tile mirror '+host+'…');
    try{
      const load=()=>download(url,{signal,progress,budget,fetchImpl,stallMs,maxBytes});
      const shared=pending?.has(url);
      let data;
      try{
        data=pending?await shareRequest(pending,url,signal,load):await load();
      }catch(error){
        // The owner can be a short enrichment job while a core layer still
        // needs this tile. Rejoin any live replacement after the owner stops.
        if(!shared || signal?.aborted || !['AbortError','TimeoutError'].includes(error.name))throw error;
        data=await shareRequest(pending,url,signal,load);
      }
      signal?.throwIfAborted();
      let result;
      try{result=decode(data);}catch(error){
        if(error instanceof DataLimitError)throw error;
        throw new Error(host+': unreadable map data');
      }
      if(preference)preference.preferred=index;
      void cacheBytes(key,data);
      return result;
    }catch(error){
      signal?.throwIfAborted();
      // Changing addresses cannot fix an exhausted budget or a service quota.
      if(error instanceof DataLimitError || error.status===429)throw error;
      failures.push(error.message);
    }
  }
  throw new Error(failures.join(' · '));
}
