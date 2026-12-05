import {readBounded,mapFailure,downloadDetail,checkDownloadBudget} from './data-budget.js';
import {isRegionalMirror} from './map-providers.js';
import {retryAfterMs,waitForRetry} from './request-retry.js';
export const MAP_REQUEST_TIMEOUT_MS=45000;
export const MAP_TOTAL_TIMEOUT_MS=285000;
export const INITIAL_CITY_LOAD_MS=120000;
export const PREVIEW_RESERVE_MS=20000;
export const mapLoadAllowance=(mode,layers,{dense=false,continuation=false}={})=>
  dense&&!continuation?INITIAL_CITY_LOAD_MS:mode==='3d'&&layers.buildings?480000:MAP_TOTAL_TIMEOUT_MS;
export const MAP_QUERY_TIMEOUT_SECONDS=30;
export const MAP_PROVIDERS=['https://overpass.private.coffee/api/interpreter','https://overpass-api.de/api/interpreter','https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
const cooldown=new Map(),providerQueue=new Set(),waitingForProvider=new Set();
const speeds=new Map();
const FIRST_RESPONSE_MS=12000;
// Rank actual completed requests, not extra probes that consume public quotas.
// A user-supplied endpoint stays first; the .ru service is always a last resort.
export function rankProviders(endpoints){
  return [...endpoints].sort((a,b)=>{
    const tier=url=>{
      const host=new URL(url).hostname;
      if(!MAP_PROVIDERS.includes(url) && !isRegionalMirror(url))return 0;
      return host.endsWith('.ru')?2:1;
    };
    return tier(a)-tier(b)||Number(providerQueue.has(a))-Number(providerQueue.has(b))||(speeds.get(a)??Infinity)-(speeds.get(b)??Infinity);
  });
}
function pausedReason(endpoint) {
  const pause=cooldown.get(endpoint);
  return pause && pause.until>Date.now()?pause.reason+' · retry in '+Math.ceil((pause.until-Date.now())/1000)+' s':null;
}
function pauseProvider(endpoint,reason,delay=30000) {
  cooldown.set(endpoint,{until:Date.now()+delay,reason});
}
function waitForProvider(endpoints,signal){
  signal?.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const cleanup=()=>{
      waitingForProvider.delete(wake);
      signal?.removeEventListener('abort',abort);
    };
    const wake=endpoint=>{if(endpoints.includes(endpoint)){cleanup();resolve();}};
    const abort=()=>{cleanup();reject(signal.reason);};
    waitingForProvider.add(wake);
    signal?.addEventListener('abort',abort,{once:true});
  });
}
async function withProviderSlot(endpoint,task){
  providerQueue.add(endpoint);
  try{
    return await task();
  }finally{
    providerQueue.delete(endpoint);
    for(const wake of waitingForProvider)wake(endpoint);
  }
}
export function isCompleteMapResponse(data){
  return !data?.remark && Array.isArray(data?.elements) &&
    data.elements.every(el=>Number.isSafeInteger(el?.id) && ['node','way','relation'].includes(el.type));
}
export async function requestMapData(query,options={}){
  const {retryTransient,retryDeadline,progress,budget}=options;
  let signal=options.signal;
  if(Number.isFinite(retryDeadline)){
    const remaining=retryDeadline-Date.now();
    if(remaining<=0)throw new DOMException('OpenStreetMap request time allowance reached','TimeoutError');
    const timer=AbortSignal.timeout(Math.ceil(remaining));
    signal=signal?AbortSignal.any([signal,timer]):timer;
  }
  let endpoints=options.endpoints,round=0;
  for(;;){
    try{return await requestMapAttempt(query,{...options,endpoints,signal});}
    catch(error){
      if(!retryTransient||!error.retryEndpoints?.length||error.splitRecommended===true||signal?.aborted||
        (budget && budget.bytes>=budget.maxBytes))throw error;
      // Ordinary requests get one recovery pass. Priority details can use
      // the rest of their allocated time if a mirror can serve them in it.
      if(!Number.isFinite(retryDeadline)&&round>=1)throw error;
      const now=Date.now(),until=Number.isFinite(retryDeadline)?retryDeadline:now+31000;
      const backoff=Math.min(30000,1500*2**Math.min(round,5));
      endpoints=error.retryEndpoints.filter(url=>Math.max(now+backoff,cooldown.get(url)?.until??0)+500<until);
      if(!endpoints.length){
        error.retryAt=Math.min(...error.retryEndpoints.map(url=>Math.max(now+backoff,cooldown.get(url)?.until??0)));
        throw error;
      }
      const delay=Math.max(backoff,Math.min(...endpoints.map(url=>(cooldown.get(url)?.until??now)-now+20)));
      progress?.(`Waiting ${Math.ceil(delay/1000)} s for an OpenStreetMap mirror · retry ${++round}`);
      await waitForRetry(delay,signal);
      if(Number.isFinite(retryDeadline)&&Date.now()>=retryDeadline)throw error;
    }
  }
}

async function requestMapAttempt(query,{signal,progress=()=>{},fetchImpl=fetch,timeoutMs=MAP_REQUEST_TIMEOUT_MS,endpoints=MAP_PROVIDERS,preferLastSuccessful=true,budget,onBytes,onSuccess,onAccessDenied,firstResponseMs=FIRST_RESPONSE_MS,maxBytes,decodeBytes}={}){
  const remaining=[...endpoints],errors=[],retryEndpoints=[];
  while(remaining.length){
    signal?.throwIfAborted();
    // A district survey may keep one service busy for a long time. Queue
    // for the whole eligible pool so a core layer can use the next free slot.
    const order=preferLastSuccessful?rankProviders(remaining):remaining;
    const endpoint=order.find(url=>!providerQueue.has(url)||pausedReason(url));
    if(!endpoint){await waitForProvider(remaining,signal);continue;}
    const i=endpoints.length-remaining.length;
    remaining.splice(remaining.indexOf(endpoint),1);
    const host=new URL(endpoint).hostname,paused=pausedReason(endpoint);
    if(paused){errors.push(new Error(`${host}: ${paused}`));retryEndpoints.push(endpoint);continue;}
    try{
      const data=await withProviderSlot(endpoint,async()=>{
        checkDownloadBudget(budget);
        // A queued request may acquire its slot after a preceding HTTP 429.
        const reason=pausedReason(endpoint);
        if (reason) throw Object.assign(new Error(host+': '+reason),{transient:true});
        const controller=new AbortController(),abort=()=>controller.abort();
        signal?.addEventListener('abort',abort,{once:true});
        const timer=setTimeout(abort,timeoutMs),started=performance.now();
        const hasAlternate=remaining.some(url=>!providerQueue.has(url)&&!pausedReason(url));
        // Only shorten the wait for headers. A responding server keeps its transfer budget.
        const headerTimer=hasAlternate?setTimeout(()=>{
          pauseProvider(endpoint,'no response from provider');
          abort();
        },Math.min(firstResponseMs,timeoutMs)):null;
        progress(`${i?'Trying mirror':'Connecting to'} ${host} · provider ${i+1} of ${endpoints.length}`);
        try{
          let response;
          try{
            response=await fetchImpl(endpoint,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:`data=${encodeURIComponent(query)}`,signal:controller.signal});
          }catch(error){
            // Some transports include the entire signed URL in a plain Error.
            // Only a provider hostname belongs in diagnostics and retry notices.
            if(controller.signal.aborted || error?.name==='AbortError')throw new DOMException('Request aborted','AbortError');
            if(error?.name==='TimeoutError')throw Object.assign(new Error(host+': request timed out'),{code:'timeout'});
            throw Object.assign(new Error(host+': connection failed'),{transient:true});
          }
          clearTimeout(headerTimer);
          if(!response.ok){
            if([429,406].includes(response.status)){
              pauseProvider(endpoint,`HTTP ${response.status} rate limit cooldown`,Math.max(30000,retryAfterMs(response)));
            }
            if([408,500,502,503,504].includes(response.status))pauseProvider(endpoint,`HTTP ${response.status}`,Math.max(10000,retryAfterMs(response)));
            if([401,403].includes(response.status)&&!MAP_PROVIDERS.includes(endpoint)&&!isRegionalMirror(endpoint))onAccessDenied?.(host);
            void response.body?.cancel().catch(()=>{});
            throw Object.assign(new Error(`${host}: HTTP ${response.status}${response.status===429?' rate limit exceeded':''}`),
              {transient:[406,408,429,500,502,503,504].includes(response.status)});
          }
          let bytes;
          if (response.body || response.arrayBuffer) {
            bytes = await readBounded(response,{maxBytes,budget,signal:controller.signal,
              onProgress:p=>progress(downloadDetail(endpoint,p))});
          }
          const data = decodeBytes ? decodeBytes(bytes) : bytes ? JSON.parse(new TextDecoder().decode(bytes)) : await response.json();
          progress(`Checking map data from ${host}`);
          if (!decodeBytes && !isCompleteMapResponse(data)) {
            const reason = mapFailure(data?.remark);
            if(reason==='quota')pauseProvider(endpoint,'API rate limit exceeded',Math.max(30000,retryAfterMs(response)));
            const messages = {quota:'API rate limit exceeded', timeout:'query timed out', size:'response exceeds size limit'};
            throw Object.assign(new Error(host + ': ' +
              (messages[reason] || 'incomplete map response')), {code:reason,queryTimedOut:reason==='timeout'});
          }
          if (bytes) onBytes?.(bytes);
          onSuccess?.(endpoint);
          const elapsed=performance.now()-started;
          speeds.set(endpoint,speeds.has(endpoint)?speeds.get(endpoint)*.7+elapsed*.3:elapsed);
          return data;
        }catch(error){
          if(error.name==='AbortError'&&!signal?.aborted)throw Object.assign(new Error(host+': request timed out'),{code:'timeout'});
          // Fetch exceptions can contain the custom endpoint, including its query token.
          if (error instanceof SyntaxError) throw new Error(host+': invalid JSON response');
          if (error instanceof TypeError) throw Object.assign(new Error(host+': connection failed'),{transient:true});
          throw error;
        }finally{clearTimeout(headerTimer);clearTimeout(timer);signal?.removeEventListener('abort',abort);}
      });
      return data;
    }catch(error){
      signal?.throwIfAborted();
      if(mapFailure(error)==='size')throw error;
      errors.push(error);
      if(error.transient||['quota','timeout'].includes(mapFailure(error)))retryEndpoints.push(endpoint);
      if(remaining.length)progress(`${error.message} · Looking for an available mirror…`);
    }
  }
  const error=new Error(errors.map(e=>e.message).join(' · ')||'Map service unavailable');
  error.code=errors.some(e=>mapFailure(e)==='quota')?'quota':errors.some(e=>mapFailure(e)==='timeout')?'timeout':'unavailable';
  // Dividing a geographic query only helps when providers actually ran it.
  // Header stalls, gateway outages and cooldowns affect every child as well.
  if(error.code==='timeout')error.splitRecommended=errors.every(e=>e.queryTimedOut);
  error.retryEndpoints=retryEndpoints;
  throw error;
}
