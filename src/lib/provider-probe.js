// Cheap health checks for equivalent public mirrors. Each mirror receives at
// most one tiny request per PROBE_INTERVAL_MS (also across short-lived
// workers via the geography cache); outstanding checks stop after `enough`
// mirrors have answered. A round without any server answer (offline) is
// not recorded and keeps the configured order.
import {readBounded,shareRequest} from './data-budget.js';
import {retryAfterMs} from './request-retry.js';
import {cachedBytes,cacheBytes} from './data-cache.js';
import {MAP_PROVIDERS,HEALTH_TTL_MS,recordProviderHealth,rankProviders as rankMapProviders,isCompleteMapResponse} from './map-service.js';
import {isRegionalMirror,TERRAIN_MIRRORS,TERRAIN_PROBES} from './map-providers.js';

export const PROBE_INTERVAL_MS=HEALTH_TTL_MS;
// Retry an all-failed round sooner: it usually means the client was offline.
const OFFLINE_RETRY_MS=60000;
const categories=new Map(),pending=new Map();

function entriesFor(category){
  if(!categories.has(category))categories.set(category,{entries:new Map(),restored:null});
  return categories.get(category);
}
// A record from the future (clock moved back) would never expire.
const fresh=(entry,now,interval)=>entry && entry.at<=now && now-entry.at<interval;

async function probeOne(url,{probe,fetchImpl,signal,timeoutMs}){
  const timer=AbortSignal.timeout(timeoutMs),active=AbortSignal.any([signal,timer]);
  const started=performance.now();
  try{
    const [address,init]=probe.request(url);
    const response=await fetchImpl(address,{...init,signal:active,credentials:'omit'});
    if(!response.ok){
      void response.body?.cancel().catch(()=>{});
      return {url,state:'failed',responded:true,status:response.status,retryMs:retryAfterMs(response)};
    }
    try{await probe.check(response,active);}
    // An error page or a ban notice proves the client is online.
    catch(error){if(!active.aborted)return {url,state:'failed',responded:true};throw error;}
    return {url,state:'ok',latency:performance.now()-started};
  }catch{
    if(timer.aborted)return {url,state:'slow',latency:timeoutMs};
    if(signal.aborted)return {url,state:'unknown'};
    return {url,state:'failed'};
  }
}

/**
 * Returns `candidates` ordered by health: answered mirrors by latency, then
 * unchecked/slow ones, then failed ones, each group in the given order.
 */
export async function probeProviders(category,candidates,{probe,signal,fetchImpl=fetch,timeoutMs=2500,enough=2,
  interval=PROBE_INTERVAL_MS,persist=true,onResults=()=>{}}={}){
  const state=entriesFor(category);
  if(persist && !state.restored)state.restored=restore(category,state,interval,onResults);
  if(state.restored)await state.restored;
  signal?.throwIfAborted();
  const run=async()=>{
    const now=Date.now();
    const known=candidates.filter(url=>fresh(state.entries.get(url),now,interval));
    const stale=candidates.filter(url=>!known.includes(url));
    if(!stale.length || known.filter(url=>state.entries.get(url).state==='ok').length>=enough)return;
    const controller=new AbortController();
    let answered=known.filter(url=>state.entries.get(url).state==='ok').length;
    const results=await Promise.all(stale.map(url=>probeOne(url,{probe,fetchImpl,signal:controller.signal,timeoutMs}).then(result=>{
      if(result.state==='ok' && ++answered>=enough)controller.abort();
      return result;
    })));
    // Only answers prove connectivity; without one, a round of network
    // errors says more about the client than about the mirrors.
    const at=Date.now(),reached=answered>0||results.some(result=>result.responded);
    for(const result of results){
      state.entries.set(result.url,{...result,at:reached?at:at-interval+OFFLINE_RETRY_MS});
    }
    if(!reached)return;
    // Judged over every candidate, also those known from an earlier round:
    // a single new mirror failing next to a healthy one may be paused.
    const available=candidates.some(url=>fresh(state.entries.get(url),at,interval)&&state.entries.get(url).state!=='failed');
    onResults(results.map(result=>({...result,at})),{available});
    if(persist)void cacheBytes('provider-probe-v1:'+category,new TextEncoder().encode(JSON.stringify([...state.entries.values()])));
  };
  // Concurrent jobs with the same mirrors share one round; a cancelled caller
  // does not stop it.
  try{await shareRequest(pending,category+'\n'+candidates.join('\n'),signal,run);}
  catch(error){if(signal?.aborted)throw error;}
  return orderByHealth(candidates,state.entries,interval);
}

async function restore(category,state,interval,onResults){
  try{
    const bytes=await cachedBytes('provider-probe-v1:'+category,64*1024);
    if(!bytes)return;
    const now=Date.now();
    const saved=JSON.parse(new TextDecoder().decode(bytes)).filter(entry=>
      typeof entry?.url==='string' && ['ok','slow','failed','unknown'].includes(entry.state) && Number.isFinite(entry.at) && fresh(entry,now,interval));
    for(const entry of saved)if(!state.entries.has(entry.url))state.entries.set(entry.url,entry);
    if(saved.length)onResults(saved,{available:saved.some(entry=>entry.state!=='failed')});
  }catch{ /* A damaged record only costs one new round. */ }
}

export function orderByHealth(candidates,entries,interval=PROBE_INTERVAL_MS){
  const now=Date.now();
  const entry=url=>fresh(entries.get(url),now,interval)?entries.get(url):null;
  const group=url=>({ok:0,unknown:1,slow:2,failed:3})[entry(url)?.state??'unknown'];
  return candidates.map((url,index)=>({url,index})).sort((a,b)=>group(a.url)-group(b.url)||
    (group(a.url)===0?entry(a.url).latency-entry(b.url).latency:0)||a.index-b.index).map(item=>item.url);
}

// node(1) is a constant one-element lookup; ids only keep the reply < 1 KB.
export const overpassProbe={
  request:url=>[url,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:'data='+encodeURIComponent('[out:json][timeout:2];node(1);out ids;')}],
  async check(response,signal){
    // A mirror with a broken database or an IP ban still answers HTTP 200.
    const data=JSON.parse(new TextDecoder().decode(await readBounded(response,{maxBytes:16*1024,signal})));
    if(!isCompleteMapResponse(data) || typeof data.osm3s?.timestamp_osm_base!=='string')throw new Error('Invalid reply');
  }
};
export const metadataProbe={
  request:url=>[url,{}],
  async check(response,signal){JSON.parse(new TextDecoder().decode(await readBounded(response,{maxBytes:64*1024,signal})));}
};

/**
 * Orders the mirrors of one provider category for the current job.
 * 'overpass': the given endpoints (default MAP_PROVIDERS); custom endpoints are
 * never probed and keep their place. 'mapterhorn' | 'terrarium': tile URL
 * templates from TERRAIN_MIRRORS. Never rejects unless `signal` aborts.
 */
export async function rankProviders(category,{signal,endpoints,fetchImpl=fetch,timeoutMs,enough,persist=true}={}){
  if(category==='overpass'){
    const list=endpoints??MAP_PROVIDERS;
    const custom=url=>!MAP_PROVIDERS.includes(url)&&!isRegionalMirror(url);
    // A personal endpoint always goes first, so probing its public fallbacks
    // only delays the job. The .ru last resort keeps its place regardless.
    const probed=list.some(custom)?[]:list.filter(url=>!new URL(url).hostname.endsWith('.ru'));
    if(probed.length>1)await probeProviders('overpass',probed,{probe:overpassProbe,signal,fetchImpl,timeoutMs,enough,persist,
      onResults:(results,{available})=>{
        // Pausing every mirror would fail the job without one real attempt;
        // when no mirror is usable, only demote them.
        const pause=available||list.some(url=>!probed.includes(url));
        for(const result of results)if(result.state!=='unknown')recordProviderHealth(result.url,{...result,pause});
      }});
    return rankMapProviders(list);
  }
  const mirrors=TERRAIN_MIRRORS[category];
  if(!mirrors)throw new Error('Unknown provider category '+category);
  const probes=TERRAIN_PROBES[category];
  if(!probes)return [...mirrors];
  const order=await probeProviders(category,probes,{probe:metadataProbe,signal,fetchImpl,timeoutMs,enough,persist});
  return order.map(url=>mirrors[probes.indexOf(url)]);
}
